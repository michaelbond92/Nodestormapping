/**
 * Core graph types shared by the web app, the API server and the eval.
 * Kept free of React Flow types so the context builder stays pure and testable.
 */

/** What a node represents. Pinned kinds carry facts the model must always see. */
export type NodeKind =
  | "idea"
  | "question"
  | "goal"
  | "constraint"
  | "decision"
  | "note";

export const PINNABLE_KINDS: readonly NodeKind[] = [
  "goal",
  "constraint",
  "decision",
];

export interface MapNode {
  id: string;
  title: string;
  /** Full text, markdown. Can be long. */
  body: string;
  /**
   * One or two sentence summary written when the node is created (by the model for
   * AI nodes, or derived for user nodes). Used for ancestors far from the target.
   */
  summary: string;
  kind: NodeKind;
  /** Pinned nodes are passed verbatim whenever they are an ancestor of the target. */
  pinned: boolean;
  createdAt: number;
  /** Sources attached here. They apply to this node and everything below it. */
  sourceIds?: string[];
  /** Passages this node's text relies on, checked against the source when it was created. */
  citations?: Citation[];
}

/** A document the person added: a PDF, Word, text, Markdown or CSV file, an image, or a web page. */
export interface Source {
  id: string;
  title: string;
  /** File name or URL it came from. */
  origin: string;
  kind: "pdf" | "text" | "markdown" | "url" | "docx" | "csv" | "image";
  addedAt: number;
  /** The text split into short passages, in reading order. */
  passages: Passage[];
  /** Vector space of the passages' vectors, e.g. "openai:text-embedding-3-small@512". Absent when not embedded. */
  embeddingModel?: string;
}

export interface Passage {
  /** Stable id, `<source id>-p<number>`. Citations and read_node use it. */
  id: string;
  /** 1-based position in the source. */
  index: number;
  text: string;
  /** Embedding for meaning-based search, in the source's embeddingModel space. */
  vector?: number[];
}

export interface Citation {
  passageId: string;
  /** Short exact quote from the passage that supports the claim. */
  quote: string;
  /** Pinned quotes ride along verbatim to everything below their node. */
  pinned?: boolean;
}

export interface MapEdge {
  id: string;
  source: string;
  target: string;
}

export interface MapGraph {
  nodes: MapNode[];
  edges: MapEdge[];
}

export type ExpandMode = "breakdown" | "generative";

export type ProviderId = "claude-code" | "anthropic" | "openai" | "gemini";

export interface ExpandRequest {
  graph: MapGraph;
  provider: ProviderId;
  model: string;
  targetId: string;
  mode: ExpandMode;
  /** Optional extra steer from the user, e.g. "focus on costs". */
  instruction?: string;
  /** Sources attached on this branch. The client sends only these, not the whole library. */
  sources?: Source[];
  /** Answer only from the sources, citing every child. */
  sourceOnly?: boolean;
}

export interface GeneratedChild {
  title: string;
  body: string;
  summary: string;
  kind: NodeKind;
  /** Only citations that passed the check against the source text. */
  citations: Citation[];
}

export interface ExpandResponse {
  children: GeneratedChild[];
  /** Ancestor ids the model chose to read in full with the read_node tool. */
  nodesRead: string[];
  /** Source passages the model fetched with read_node. */
  passagesRead: string[];
  /** Citations removed because the passage id was unknown or the quote was not in it. */
  citationsDropped: number;
  /** How sources reached the model: all of them, or the best keyword matches. */
  sourceMode: SourceMode;
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /** Client-side estimate, where the provider reports one. */
    costUsd?: number;
  };
}

export type SourceMode = "none" | "whole" | "retrieved";

/** Embedding status the server reports, so the web app knows whether to embed new sources. */
export interface EmbeddingInfo {
  model: string | null;
}
