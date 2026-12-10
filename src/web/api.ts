import type {
  AudioScript,
  AudioScriptRequest,
  SpeakRequest,
  VoiceProviderId,
} from "../shared/audio.ts";
import type {
  AssistantRequest,
  AssistantResponse,
  ClarifyRequest,
  ClarifyResponse,
  ResearchEvent,
  ResearchRequest,
  StormEvent,
  StormRequest,
} from "../shared/features.ts";
import type { ExpandRequest, ExpandResponse } from "../shared/types.ts";

export async function requestExpand(
  req: ExpandRequest,
): Promise<ExpandResponse> {
  const res = await fetch("/api/expand", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(req),
  });
  const body = (await res
    .json()
    .catch(() => ({}))) as Partial<ExpandResponse> & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body as ExpandResponse;
}

export async function fetchUrl(
  url: string,
): Promise<{ title: string; text: string }> {
  const res = await fetch("/api/fetch-url", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    title?: string;
    text?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return { title: body.title ?? url, text: body.text ?? "" };
}

let embeddingModel: Promise<string | null> | null = null;

/** The server's embedding model, or null when meaning search is off. Asked once per page load. */
export function getEmbeddingModel(): Promise<string | null> {
  embeddingModel ??= fetch("/api/embeddings")
    .then((r) => (r.ok ? r.json() : { model: null }))
    .then((b: { model?: string | null }) => b.model ?? null)
    .catch(() => null);
  return embeddingModel;
}

export async function embedTexts(
  texts: string[],
): Promise<{ model: string; vectors: number[][] }> {
  const res = await fetch("/api/embed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ texts, kind: "document" }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    model?: string;
    vectors?: number[][];
    error?: string;
  };
  if (!res.ok || !body.model || !body.vectors)
    throw new Error(body.error ?? `Request failed (${res.status})`);
  return { model: body.model, vectors: body.vectors };
}

export async function ocrPage(
  provider: string,
  model: string,
  pngBase64: string,
): Promise<string> {
  const res = await fetch("/api/ocr", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider, model, pngBase64 }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    text?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body.text ?? "";
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data;
}

export async function getVoices(): Promise<
  Array<{ id: VoiceProviderId; label: string }>
> {
  const res = await fetch("/api/audio/voices");
  return res.ok ? res.json() : [];
}

export const requestScript = (req: AudioScriptRequest) =>
  postJson<AudioScript>("/api/audio/script", req);

export async function speakTurn(req: SpeakRequest): Promise<Uint8Array> {
  const { pcmBase64 } = await postJson<{ pcmBase64: string }>(
    "/api/audio/speak",
    req,
  );
  const bin = atob(pcmBase64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export const requestClarify = (req: ClarifyRequest) =>
  postJson<ClarifyResponse>("/api/clarify", req);

export const requestAssistant = (req: AssistantRequest) =>
  postJson<AssistantResponse>("/api/assistant", req);

/** POST and hand each NDJSON line to onEvent as it arrives. */
async function streamJson<E>(
  url: string,
  body: unknown,
  onEvent: (event: E) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (!res.ok || !res.body) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(data.error ?? `Request failed (${res.status})`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += value;
    const lines = buffer.split("\n");
    buffer = done ? "" : lines.pop()!;
    for (const line of lines) if (line.trim()) onEvent(JSON.parse(line) as E);
    if (done) return;
  }
}

export const streamStorm = (
  req: StormRequest,
  onEvent: (e: StormEvent) => void,
  signal?: AbortSignal,
) => streamJson("/api/storm", req, onEvent, signal);

export const streamResearch = (
  req: ResearchRequest,
  onEvent: (e: ResearchEvent) => void,
  signal?: AbortSignal,
) => streamJson("/api/research", req, onEvent, signal);
