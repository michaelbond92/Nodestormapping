import type { ExpandMode, MapGraph, NodeKind, ProviderId } from "./types.ts";

/** Types for the features built on top of expand: decision mode, the canvas assistant, storms and web research. */

export interface ModelRef {
  provider: ProviderId;
  model: string;
}

// Decision mode: ask a few multiple-choice questions before expanding.

export interface ClarifyRequest extends ModelRef {
  graph: MapGraph;
  targetId: string;
  mode: ExpandMode;
  instruction?: string;
}

export interface ClarifyQuestion {
  question: string;
  /** Why the answer changes what gets generated. */
  why: string;
  options: string[];
}

export interface ClarifyResponse {
  questions: ClarifyQuestion[];
}

// Canvas assistant (Ctrl+K).

export interface ChatTurn {
  role: "user" | "assistant";
  text: string;
}

export interface AssistantRequest extends ModelRef {
  graph: MapGraph;
  selectedId?: string;
  messages: ChatTurn[];
}

export interface ProposedNode {
  /** Existing node to add it under. */
  parentId: string;
  title: string;
  body: string;
  kind: NodeKind;
}

export interface AssistantResponse {
  reply: string;
  proposals: ProposedNode[];
}

// Storm: a multi-model debate on one node.

export interface StormRequest {
  graph: MapGraph;
  targetId: string;
  participants: ModelRef[];
  /** Model that checks for consensus and writes the report. */
  moderator: ModelRef;
  rounds: number;
  instruction?: string;
}

export interface StormTurn {
  round: number;
  participant: number;
  label: string;
  position: string;
  points: string[];
}

export interface StormCheck {
  round: number;
  consensus: boolean;
  agreements: string[];
  disagreements: string[];
}

export interface StormReport {
  title: string;
  body: string;
  summary: string;
  consensus: boolean;
}

/** One line of the NDJSON stream /api/storm sends while the debate runs. */
export type StormEvent =
  | { type: "turn"; turn: StormTurn }
  | { type: "check"; check: StormCheck }
  | { type: "report"; report: StormReport }
  | { type: "error"; message: string };

// Web research.

export interface ResearchRequest extends ModelRef {
  graph: MapGraph;
  targetId: string;
  instruction?: string;
}

export interface ResearchSource {
  url: string;
  title: string;
  /** 0-100: how much to trust this source for the question. */
  score: number;
  reason: string;
  kept: boolean;
}

export interface ResearchResponse {
  title: string;
  body: string;
  summary: string;
  /** 0-100 overall confidence in the report. */
  quality: number;
  qualityReason: string;
  questions: string[];
  sources: ResearchSource[];
}

/** One line of the NDJSON stream /api/research sends. */
export type ResearchEvent =
  | { type: "plan"; questions: string[] }
  | { type: "searched"; question: string; pages: number }
  | { type: "done"; result: ResearchResponse }
  | { type: "error"; message: string };
