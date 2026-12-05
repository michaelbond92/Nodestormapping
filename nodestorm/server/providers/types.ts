import { readNode } from "../../src/shared/context.ts";
import { readPassage } from "../../src/shared/sources.ts";
import type { MapGraph, ProviderId, Source } from "../../src/shared/types.ts";

export type { ProviderId };

/** One structured-output generation with an optional read_node tool. Every provider implements this. */
export interface GenerateRequest {
  model: string;
  system: string;
  /** Root plus far-ancestor summaries. Same for siblings; providers that cache should cache it. */
  stablePrefix: string;
  /** Pinned facts, near ancestors, target and the task. */
  prompt: string;
  /** JSON Schema for the answer: an object with additionalProperties false and every property required. */
  schema: Record<string, unknown>;
  schemaName: string;
  /** Graph that read_node serves from. */
  graph: MapGraph;
  /** Sources in scope. read_node also serves their passages by id. */
  sources?: Source[];
  /** Backs the search_sources tool. Set whenever sources are. */
  searchSources?: (query: string) => Promise<{ text: string; ids: string[] }>;
  /** Cap on read_node round trips. */
  maxToolRounds: number;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** Client-side estimate where the provider reports one (Claude Code). */
  costUsd?: number;
}

export interface GenerateResult {
  /** Parsed JSON, not yet validated. */
  output: unknown;
  nodesRead: string[];
  usage: Usage;
}

export interface ModelOption {
  id: string;
  label: string;
}

export interface Provider {
  id: ProviderId;
  label: string;
  models: ModelOption[];
  defaultModel: string;
  /** Null when usable, else a short reason shown in the UI. */
  unavailableReason(): Promise<string | null>;
  generate(req: GenerateRequest): Promise<GenerateResult>;
  /** Read the text in one page image (OCR for scanned PDFs). */
  transcribe(req: TranscribeRequest): Promise<TranscribeResult>;
}

export interface TranscribeRequest {
  model: string;
  /** PNG, base64 without a data: prefix. */
  pngBase64: string;
}

export interface TranscribeResult {
  text: string;
  usage: Usage;
}

export const TRANSCRIBE_PROMPT =
  "Transcribe all the text in this scanned page, in reading order. Keep paragraph breaks as blank lines. Write tables as plain rows. Don't add commentary, a summary, or anything that is not on the page. If the page has no text, answer with nothing.";

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
  }
}

export const emptyUsage = (): Usage => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
});

export const READ_NODE_DESCRIPTION =
  "Fetch the full text of an earlier step on this branch when its summary leaves out a detail you need, or of a source passage. Pass the id shown in brackets, or a passage id.";

/** What read_node returns for an id: a node, else a source passage, else null. */
export function readItem(
  req: Pick<GenerateRequest, "graph" | "sources">,
  id: string,
): string | null {
  return readNode(req.graph, id) ?? readPassage(req.sources ?? [], id);
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ProviderError(
      "The model returned an answer that was not valid JSON.",
    );
  }
}
