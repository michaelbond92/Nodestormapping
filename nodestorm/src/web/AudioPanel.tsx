import { useEffect, useState } from "react";
import {
  joinToWav,
  type AudioFormat,
  type AudioLength,
  type AudioScript,
  type VoiceProviderId,
} from "../shared/audio.ts";
import { scopedSources } from "../shared/sources.ts";
import { getVoices, requestScript, speakTurn } from "./api.ts";
import type { ModelChoice } from "./providers.ts";
import { toGraph, useMap } from "./store.ts";

interface Made {
  script: AudioScript;
  url: string;
}

// Kept for the page's lifetime so switching nodes doesn't lose a finished overview.
const made = new Map<string, Made>();

/** Several voice requests at once, results kept in script order. */
async function mapLimited<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, i: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!, i);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}

/** Turn the selected node and everything below it into a short spoken overview. */
export function AudioPanel({
  nodeId,
  choice,
}: {
  nodeId: string;
  choice: ModelChoice | null;
}) {
  const [voices, setVoices] = useState<Array<{
    id: VoiceProviderId;
    label: string;
  }> | null>(null);
  const [voice, setVoice] = useState<VoiceProviderId | null>(null);
  const [format, setFormat] = useState<AudioFormat>("deep-dive");
  const [length, setLength] = useState<AudioLength>("short");
  const [focus, setFocus] = useState("");
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<Made | null>(made.get(nodeId) ?? null);

  useEffect(() => {
    void getVoices().then((list) => {
      setVoices(list);
      setVoice(list[0]?.id ?? null);
    });
  }, []);
  useEffect(() => setResult(made.get(nodeId) ?? null), [nodeId]);

  const busy = status !== null;

  const make = async () => {
    if (!choice || !voice) return;
    setError(null);
    try {
      setStatus("Writing the script…");
      const { nodes, edges, sources } = useMap.getState();
      const graph = toGraph(nodes, edges);
      const scoped = scopedSources(graph, nodeId, sources);
      const script = await requestScript({
        graph,
        nodeId,
        provider: choice.provider,
        model: choice.model,
        format,
        length,
        ...(focus.trim() ? { focus: focus.trim() } : {}),
        ...(scoped.length ? { sources: scoped } : {}),
      });
      let done = 0;
      setStatus(`Voicing line 1 of ${script.turns.length}…`);
      const clips = await mapLimited(script.turns, 3, async (turn) => {
        const pcm = await speakTurn({
          voiceProvider: voice,
          speaker: turn.speaker,
          format,
          text: turn.text,
        });
        done++;
        setStatus(
          `Voicing line ${Math.min(done + 1, script.turns.length)} of ${script.turns.length}…`,
        );
        return pcm;
      });
      const wav = joinToWav(clips);
      const url = URL.createObjectURL(
        new Blob([wav as BlobPart], { type: "audio/wav" }),
      );
      const previous = made.get(nodeId);
      if (previous) URL.revokeObjectURL(previous.url);
      const next = { script, url };
      made.set(nodeId, next);
      setResult(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setStatus(null);
    }
  };

  if (voices && voices.length === 0)
    return (
      <>
        <h3>Audio overview</h3>
        <p className="muted">
          Add OPENAI_API_KEY or GEMINI_API_KEY to nodestorm/.env.local to make
          audio overviews.
        </p>
      </>
    );

  return (
    <>
      <h3>Audio overview</h3>
      <p className="muted">
        A spoken summary of this node and everything below it, using its
        sources.
      </p>
      <div className="row">
        <select
          aria-label="Format"
          value={format}
          onChange={(e) => setFormat(e.target.value as AudioFormat)}
        >
          <option value="deep-dive">Two hosts</option>
          <option value="brief">Brief, one host</option>
          <option value="debate">Debate</option>
        </select>
        <select
          aria-label="Length"
          value={length}
          onChange={(e) => setLength(e.target.value as AudioLength)}
        >
          <option value="short">About 3 min</option>
          <option value="default">About 6 min</option>
          <option value="long">About 10 min</option>
        </select>
      </div>
      <div className="row">
        <select
          aria-label="Voices"
          value={voice ?? ""}
          onChange={(e) => setVoice(e.target.value as VoiceProviderId)}
        >
          {voices?.map((v) => (
            <option key={v.id} value={v.id}>
              {v.label}
            </option>
          ))}
        </select>
        <button
          className="primary"
          disabled={busy || !choice || !voice}
          onClick={make}
        >
          {busy ? "Working…" : "Make audio"}
        </button>
      </div>
      <input
        placeholder="Optional focus, e.g. the open questions"
        value={focus}
        onChange={(e) => setFocus(e.target.value)}
      />
      {status && <p className="muted">{status}</p>}
      {error && <p className="error">{error}</p>}
      {result && (
        <div className="audio-result">
          <strong>{result.script.title}</strong>
          <audio controls src={result.url} />
          <p className="muted">
            AI-generated voices. Script by {choice?.model ?? "your model"}.{" "}
            <a
              href={result.url}
              download={`${result.script.title || "overview"}.wav`}
            >
              Download
            </a>
          </p>
          <details>
            <summary>Transcript</summary>
            {result.script.turns.map((t, i) => (
              <p key={i}>
                <strong>{t.speaker === "A" ? "Host" : "Guest"}:</strong>{" "}
                {t.text}
              </p>
            ))}
          </details>
        </div>
      )}
    </>
  );
}
