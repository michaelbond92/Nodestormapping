import { GoogleGenAI } from "@google/genai";
import OpenAI from "openai";
import { ProviderError, withRetry } from "./providers/types.ts";

/**
 * Embeddings for meaning-based search. Optional: keyword search works without
 * them. Uses whichever API key is set (OpenAI first), or the one named by
 * BRANCHMAP_EMBEDDINGS (openai, gemini or off).
 */

export type EmbedKind = "document" | "query";

export interface Embedder {
  /** Identifies the vector space, e.g. "openai:text-embedding-3-small@512". Vectors from different ids never mix. */
  model: string;
  embed(texts: string[], kind: EmbedKind): Promise<number[][]>;
}

const BATCH = 96;

async function inBatches(
  texts: string[],
  run: (batch: string[]) => Promise<number[][]>,
): Promise<number[][]> {
  const out: number[][] = [];
  for (let i = 0; i < texts.length; i += BATCH)
    out.push(...(await run(texts.slice(i, i + BATCH))));
  return out;
}

export function openaiEmbedder(
  client: Pick<OpenAI, "embeddings"> = new OpenAI(),
): Embedder {
  const model = "text-embedding-3-small";
  const dimensions = 512;
  return {
    model: `openai:${model}@${dimensions}`,
    embed: (texts) =>
      inBatches(texts, async (input) => {
        const res = await client.embeddings.create({
          model,
          input,
          dimensions,
        });
        return [...res.data]
          .sort((a, b) => a.index - b.index)
          .map((d) => d.embedding);
      }),
  };
}

export function geminiEmbedder(
  client: Pick<GoogleGenAI, "models"> = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
  }),
): Embedder {
  const model = "gemini-embedding-2";
  const dimensions = 768;
  return {
    model: `gemini:${model}@${dimensions}`,
    // gemini-embedding-2 takes the task in the text rather than a taskType.
    embed: (texts, kind) =>
      inBatches(texts, async (batch) => {
        const res = await withRetry(() =>
          client.models.embedContent({
            model,
            contents: batch.map((t) =>
              kind === "query"
                ? `task: search result | query: ${t}`
                : `title: none | text: ${t}`,
            ),
            config: { outputDimensionality: dimensions },
          }),
        );
        const vectors = (res.embeddings ?? []).map((e) => e.values ?? []);
        if (vectors.length !== batch.length)
          throw new ProviderError(
            "Gemini returned the wrong number of embeddings.",
          );
        return vectors;
      }),
  };
}

export function defaultEmbedder(): Embedder | null {
  const choice = process.env.BRANCHMAP_EMBEDDINGS?.toLowerCase();
  if (choice === "off") return null;
  if (choice !== "gemini" && process.env.OPENAI_API_KEY)
    return openaiEmbedder();
  if (choice !== "openai" && process.env.GEMINI_API_KEY)
    return geminiEmbedder();
  return null;
}

/** Cosine similarity ranking of passages that have vectors. Best first. */
export function cosineRank(
  passages: Array<{ id: string; vector?: number[] }>,
  query: number[],
  limit = 50,
): string[] {
  const norm = (v: number[]) =>
    Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  const qn = norm(query);
  return passages
    .filter((p) => p.vector && p.vector.length === query.length)
    .map((p) => {
      let dot = 0;
      for (let i = 0; i < query.length; i++) dot += p.vector![i]! * query[i]!;
      return { id: p.id, score: dot / (norm(p.vector!) * qn) };
    })
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
    .slice(0, limit)
    .map((p) => p.id);
}
