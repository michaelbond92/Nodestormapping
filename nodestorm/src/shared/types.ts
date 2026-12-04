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
}

export interface GeneratedChild {
  title: string;
  body: string;
  summary: string;
  kind: NodeKind;
}

export interface ExpandResponse {
  children: GeneratedChild[];
  /** Ancestor ids the model chose to read in full with the read_node tool. */
  nodesRead: string[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /** Client-side estimate, where the provider reports one. */
    costUsd?: number;
  };
}
