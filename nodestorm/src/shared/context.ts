import type { MapGraph, MapNode } from "./types.ts";

/**
 * Tiered branch context.
 *
 * Sending every ancestor's full text grows linearly with depth and buries the
 * details that matter. Instead, each expansion gets:
 *
 *   1. Stable prefix (cache-friendly): the root in full, plus a one-line summary
 *      of every far ancestor, root side first. Siblings share this prefix, so it
 *      caches well.
 *   2. Pinned facts: goals, constraints and decisions on the branch, verbatim,
 *      at any depth. These are never trimmed.
 *   3. Near ancestors: full text for the parent and the next few ancestors.
 *   4. The target node in full, plus the user's instruction.
 *
 * Anything trimmed stays listed by id, so the model can fetch it with the
 * read_node tool when it needs the full text.
 */

export interface ContextOptions {
  /** Ancestors within this many hops of the target get full text. Parent is 1. */
  nearDepth: number;
  /** Soft cap on the context size, in estimated tokens. */
  maxTokens: number;
}

export const DEFAULT_CONTEXT_OPTIONS: ContextOptions = {
  nearDepth: 3,
  maxTokens: 12_000,
};

export interface Ancestor {
  node: MapNode;
  /** Hops from the target along the shortest path. Parent is 1. */
  depth: number;
}

export type Tier =
  | "root"
  | "pinned"
  | "near"
  | "summary"
  | "outline"
  | "omitted";

export interface BuiltContext {
  /** Root plus far-ancestor summaries. Identical for siblings, so mark it cacheable. */
  stablePrefix: string;
  /** Pinned facts, near ancestors and the target. Changes per request. */
  focus: string;
  /** Which tier each ancestor landed in, by node id. */
  tiers: Record<string, Tier>;
  estimatedTokens: number;
  /** True when even the untrimmable parts exceed maxTokens. */
  overBudget: boolean;
}

/** Rough token estimate: about 4 characters per token for English text. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * All ancestors of the target with their shortest distance, following edges
 * backwards. Handles merges (several parents) and ignores cycles.
 */
export function collectAncestors(
  graph: MapGraph,
  targetId: string,
): Ancestor[] {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const parentsOf = new Map<string, string[]>();
  for (const e of graph.edges) {
    const list = parentsOf.get(e.target) ?? [];
    list.push(e.source);
    parentsOf.set(e.target, list);
  }

  const depthOf = new Map<string, number>([[targetId, 0]]);
  const queue = [targetId];
  while (queue.length > 0) {
    const id = queue.shift()!;
    const d = depthOf.get(id)!;
    for (const parentId of parentsOf.get(id) ?? []) {
      if (depthOf.has(parentId) || !byId.has(parentId)) continue;
      depthOf.set(parentId, d + 1);
      queue.push(parentId);
    }
  }

  depthOf.delete(targetId);
  return [...depthOf.entries()]
    .map(([id, depth]) => ({ node: byId.get(id)!, depth }))
    .sort(byRootFirst);
}

/** Root side first, then oldest first, so output order is stable. */
function byRootFirst(a: Ancestor, b: Ancestor): number {
  return (
    b.depth - a.depth ||
    a.node.createdAt - b.node.createdAt ||
    a.node.id.localeCompare(b.node.id)
  );
}

function isRoot(graph: MapGraph, id: string): boolean {
  return !graph.edges.some((e) => e.target === id);
}

const fullBlock = (n: MapNode, label: string) =>
  `<node id="${n.id}" role="${label}" kind="${n.kind}">\n# ${n.title}\n${n.body.trim()}\n</node>`;

const summaryLine = (n: MapNode) => `- [${n.id}] ${n.title}: ${n.summary}`;
const outlineLine = (n: MapNode) => `- [${n.id}] ${n.title}`;

/** Build the tiered context for expanding `targetId`. */
export function buildTieredContext(
  graph: MapGraph,
  targetId: string,
  options: Partial<ContextOptions> = {},
): BuiltContext {
  const opts = { ...DEFAULT_CONTEXT_OPTIONS, ...options };
  const target = graph.nodes.find((n) => n.id === targetId);
  if (!target) throw new Error(`Unknown node ${targetId}`);

  const ancestors = collectAncestors(graph, targetId);
  const tiers: Record<string, Tier> = {};

  for (const a of ancestors) {
    if (a.node.pinned) tiers[a.node.id] = "pinned";
    else if (a.depth <= opts.nearDepth) tiers[a.node.id] = "near";
    else if (isRoot(graph, a.node.id)) tiers[a.node.id] = "root";
    else tiers[a.node.id] = "summary";
  }

  const render = () => {
    const roots = ancestors.filter((a) => tiers[a.node.id] === "root");
    const far = ancestors.filter((a) =>
      ["summary", "outline"].includes(tiers[a.node.id]!),
    );
    const omitted = ancestors.filter((a) => tiers[a.node.id] === "omitted");
    const pinned = ancestors.filter((a) => tiers[a.node.id] === "pinned");
    const near = ancestors.filter((a) => tiers[a.node.id] === "near");

    const stable: string[] = [];
    if (roots.length > 0) {
      stable.push(
        "## Root topic",
        ...roots.map((a) => fullBlock(a.node, "root")),
      );
    }
    if (far.length > 0 || omitted.length > 0) {
      stable.push(
        "## Earlier steps on this branch (summaries; call read_node for full text)",
        ...far.map((a) =>
          tiers[a.node.id] === "summary"
            ? summaryLine(a.node)
            : outlineLine(a.node),
        ),
      );
      if (omitted.length > 0) {
        stable.push(
          `- (${omitted.length} earlier step(s) omitted for length; ids: ${omitted.map((a) => a.node.id).join(", ")})`,
        );
      }
    }

    const focus: string[] = [];
    if (pinned.length > 0) {
      focus.push(
        "## Pinned facts (goals, constraints, decisions). Treat these as binding.",
        ...pinned.map((a) => fullBlock(a.node, "pinned")),
      );
    }
    if (near.length > 0) {
      focus.push(
        "## Recent path to the selected node (full text, oldest first)",
        ...near.map((a) => fullBlock(a.node, `ancestor-${a.depth}`)),
      );
    }
    focus.push("## Selected node", fullBlock(target, "target"));

    return { stablePrefix: stable.join("\n\n"), focus: focus.join("\n\n") };
  };

  let out = render();
  const size = () =>
    estimateTokens(out.stablePrefix) + estimateTokens(out.focus);

  // Trim in order: oldest summaries to outline lines, then oldest outline lines
  // to omitted, then far-side near ancestors to summaries. The parent, the
  // root, pinned facts and the target are never trimmed.
  const steps: Array<{ from: Tier; to: Tier; order: Ancestor[] }> = [
    { from: "summary", to: "outline", order: ancestors },
    { from: "outline", to: "omitted", order: ancestors },
    {
      from: "near",
      to: "summary",
      order: ancestors.filter((a) => a.depth > 1),
    },
  ];
  for (const step of steps) {
    for (const a of step.order) {
      if (size() <= opts.maxTokens) break;
      if (tiers[a.node.id] !== step.from) continue;
      tiers[a.node.id] = step.to;
      out = render();
    }
  }

  const estimatedTokens = size();
  return {
    ...out,
    tiers,
    estimatedTokens,
    overBudget: estimatedTokens > opts.maxTokens,
  };
}

/**
 * Baseline for the eval: every ancestor in full, root first. This is the
 * "send the whole chain" approach that tiered context replaces.
 */
export function buildFullChainContext(
  graph: MapGraph,
  targetId: string,
): BuiltContext {
  const target = graph.nodes.find((n) => n.id === targetId);
  if (!target) throw new Error(`Unknown node ${targetId}`);
  const ancestors = collectAncestors(graph, targetId);
  const stablePrefix = [
    "## Full branch, root first",
    ...ancestors.map((a) => fullBlock(a.node, `ancestor-${a.depth}`)),
  ].join("\n\n");
  const focus = ["## Selected node", fullBlock(target, "target")].join("\n\n");
  const tiers = Object.fromEntries(
    ancestors.map((a) => [a.node.id, "near" as Tier]),
  );
  const estimatedTokens = estimateTokens(stablePrefix) + estimateTokens(focus);
  return { stablePrefix, focus, tiers, estimatedTokens, overBudget: false };
}

/** Full text of one node, for the read_node tool. */
export function readNode(graph: MapGraph, id: string): string | null {
  const n = graph.nodes.find((x) => x.id === id);
  return n ? fullBlock(n, "requested") : null;
}
