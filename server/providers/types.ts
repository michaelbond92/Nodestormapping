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
  /** Client-side estimate where the provider reports one (for example, a local CLI). */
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
  /** Answer one question with the provider's own web search, returning the pages it used. */
  webSearch(req: WebSearchRequest): Promise<WebSearchResult>;
}

export interface WebSearchRequest {
  model: string;
  question: string;
}

export interface WebPage {
  url: string;
  title: string;
}

export interface WebSearchResult {
  /** Findings in plain prose. */
  text: string;
  /** Pages the provider says it used. */
  pages: WebPage[];
  usage: Usage;
}

export const WEB_SEARCH_PROMPT = (question: string) =>
  `Search the web to answer this research question: ${question}\n\nWrite what you found as plain prose in under 400 words. Prefer primary and peer-reviewed sources, official data and reputable outlets. Say where sources disagree, and give dates for anything that changes over time. Name the source for each claim.`;

/** Keep only http(s) pages, once each. */
export function uniquePages(pages: WebPage[]): WebPage[] {
  const seen = new Set<string>();
  return pages.filter((p) => {
    if (!/^https?:\/\//i.test(p.url) || seen.has(p.url)) return false;
    seen.add(p.url);
    return true;
  });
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

/** Statuses worth another try: rate limits and an overloaded or briefly failing service. */
const RETRYABLE = new Set([429, 500, 502, 503, 504]);

function statusOf(err: unknown): number | undefined {
  const direct = (err as { status?: unknown; code?: unknown }).status;
  if (typeof direct === "number") return direct;
  // @google/genai puts the status in a JSON message.
  const match = String((err as Error)?.message ?? "").match(
    /"code":\s*(\d{3})/,
  );
  return match ? Number(match[1]) : undefined;
}

/**
 * Run a provider call, retrying on rate limits and overload with backoff
 * (about 1, 3 and 7 seconds). Other errors, and ProviderErrors, pass through.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  delaysMs: number[] = [1_000, 3_000, 7_000],
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = statusOf(err);
      const delay = delaysMs[attempt];
      if (
        err instanceof ProviderError ||
        delay === undefined ||
        status === undefined ||
        !RETRYABLE.has(status)
      )
        throw err;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}
