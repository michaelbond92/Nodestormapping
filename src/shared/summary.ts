import type { MapNode } from "./types.ts";

const MAX_SUMMARY_CHARS = 240;

/**
 * Fallback summary for nodes the user typed in by hand. AI-created nodes get a
 * model-written summary at creation time instead, so this only covers user nodes.
 * Takes the first sentence of the body, else the title.
 */
export function deriveSummary(node: Pick<MapNode, "title" | "body">): string {
  const body = node.body.trim().replace(/\s+/g, " ");
  if (!body) return node.title.trim();
  const firstSentence = body.match(/^.+?[.!?](\s|$)/)?.[0]?.trim() ?? body;
  return firstSentence.length > MAX_SUMMARY_CHARS
    ? `${firstSentence.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`
    : firstSentence;
}
