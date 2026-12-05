import type { MapGraph, MapNode, Source } from "./types.ts";

/**
 * Audio overviews: a model writes a script about a node and everything below
 * it, then a speech model voices it one turn at a time. These helpers are
 * shared by the server (script prompt) and the web app (joining the audio).
 */

export type AudioFormat = "deep-dive" | "brief" | "debate";
export type AudioLength = "short" | "default" | "long";
export type VoiceProviderId = "openai" | "gemini";

export interface ScriptTurn {
  /** "A" or "B". A brief has only "A". */
  speaker: "A" | "B";
  text: string;
}

export interface AudioScript {
  title: string;
  turns: ScriptTurn[];
}

export interface AudioScriptRequest {
  graph: MapGraph;
  nodeId: string;
  provider: "claude-code" | "anthropic" | "openai" | "gemini";
  model: string;
  format: AudioFormat;
  length: AudioLength;
  /** Optional focus from the person. */
  focus?: string;
  sources?: Source[];
}

export interface SpeakRequest {
  voiceProvider: VoiceProviderId;
  speaker: "A" | "B";
  format: AudioFormat;
  text: string;
}

/** About 150 spoken words a minute. */
export const TARGET_WORDS: Record<AudioFormat, Record<AudioLength, number>> = {
  "deep-dive": { short: 450, default: 900, long: 1600 },
  debate: { short: 450, default: 900, long: 1600 },
  brief: { short: 200, default: 300, long: 450 },
};

/** Spoken audio is 24 kHz, 16-bit, mono PCM end to end. */
export const SAMPLE_RATE = 24_000;

const MAX_NODES = 80;
const MAX_BODY_CHARS = 800;

/**
 * The node and its descendants as an indented outline, breadth first, capped
 * at MAX_NODES. Citations are listed under the node that made them.
 */
export function subtreeOutline(graph: MapGraph, nodeId: string): string {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const children = new Map<string, string[]>();
  for (const e of graph.edges)
    children.set(e.source, [...(children.get(e.source) ?? []), e.target]);

  const order: Array<{ node: MapNode; depth: number }> = [];
  const seen = new Set<string>();
  const queue: Array<{ id: string; depth: number }> = [
    { id: nodeId, depth: 0 },
  ];
  while (queue.length && order.length < MAX_NODES) {
    const { id, depth } = queue.shift()!;
    const node = byId.get(id);
    if (!node || seen.has(id)) continue;
    seen.add(id);
    order.push({ node, depth });
    for (const c of children.get(id) ?? [])
      queue.push({ id: c, depth: depth + 1 });
  }
  // Print as a tree: walk again depth first over the visited set.
  const lines: string[] = [];
  const printed = new Set<string>();
  const visit = (id: string, depth: number) => {
    const node = byId.get(id);
    if (!node || !seen.has(id) || printed.has(id)) return;
    printed.add(id);
    const pad = "  ".repeat(depth);
    lines.push(`${pad}- [${node.kind}] ${node.title}`);
    const body = node.body.trim().replace(/\s+/g, " ");
    if (body)
      lines.push(
        `${pad}  ${body.length > MAX_BODY_CHARS ? `${body.slice(0, MAX_BODY_CHARS)}…` : body}`,
      );
    for (const c of node.citations ?? [])
      lines.push(`${pad}  (cites ${c.passageId}: "${c.quote}")`);
    for (const c of children.get(id) ?? []) visit(c, depth + 1);
  };
  visit(nodeId, 0);
  const left = graph.nodes.length && order.length === MAX_NODES;
  return (
    lines.join("\n") + (left ? `\n(Outline stops at ${MAX_NODES} nodes.)` : "")
  );
}

// ---------------------------------------------------------------------------
// PCM and WAV

/** Raw 16-bit PCM from a speech API answer: strips a WAV header if there is one. */
export function toPcm(bytes: Uint8Array): {
  pcm: Uint8Array;
  sampleRate: number | null;
} {
  const { pcm, sampleRate } = findPcm(bytes);
  // Whole samples only.
  return {
    pcm: pcm.subarray(0, pcm.byteLength - (pcm.byteLength % 2)),
    sampleRate,
  };
}

function findPcm(bytes: Uint8Array): {
  pcm: Uint8Array;
  sampleRate: number | null;
} {
  const text = (at: number) =>
    String.fromCharCode(...bytes.subarray(at, at + 4));
  if (bytes.length < 12 || text(0) !== "RIFF" || text(8) !== "WAVE")
    return { pcm: bytes, sampleRate: null };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let sampleRate: number | null = null;
  let at = 12;
  while (at + 8 <= bytes.length) {
    const id = text(at);
    const size = view.getUint32(at + 4, true);
    if (id === "fmt ") sampleRate = view.getUint32(at + 12, true);
    if (id === "data")
      return {
        pcm: bytes.subarray(at + 8, Math.min(at + 8 + size, bytes.length)),
        sampleRate,
      };
    at += 8 + size + (size % 2);
  }
  return { pcm: new Uint8Array(), sampleRate };
}

/** Linear resampling of 16-bit mono PCM. Used only if a voice comes back at another rate. */
export function resamplePcm(
  pcm: Uint8Array,
  from: number,
  to: number,
): Uint8Array {
  if (from === to) return pcm;
  const src = new Int16Array(
    pcm.buffer,
    pcm.byteOffset,
    Math.floor(pcm.byteLength / 2),
  );
  const outLen = Math.floor((src.length * to) / from);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = (i * from) / to;
    const j = Math.floor(pos);
    const a = src[j] ?? 0;
    const b = src[j + 1] ?? a;
    out[i] = Math.round(a + (b - a) * (pos - j));
  }
  return new Uint8Array(out.buffer);
}

/** Join PCM clips with a short pause between them and wrap them in a WAV file. */
export function joinToWav(clips: Uint8Array[], pauseMs = 250): Uint8Array {
  const pause = new Uint8Array(Math.round((SAMPLE_RATE * pauseMs) / 1000) * 2);
  const parts = clips.flatMap((c, i) => (i ? [pause, c] : [c]));
  const dataLen = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(44 + dataLen);
  const view = new DataView(out.buffer);
  const write = (at: number, s: string) =>
    [...s].forEach((ch, i) => (out[at + i] = ch.charCodeAt(0)));
  write(0, "RIFF");
  view.setUint32(4, 36 + dataLen, true);
  write(8, "WAVE");
  write(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, SAMPLE_RATE, true);
  view.setUint32(28, SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  write(36, "data");
  view.setUint32(40, dataLen, true);
  let at = 44;
  for (const p of parts) {
    out.set(p, at);
    at += p.byteLength;
  }
  return out;
}
