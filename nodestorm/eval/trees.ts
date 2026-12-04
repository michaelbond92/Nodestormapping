import type { MapGraph, MapNode } from "../src/shared/types.ts";

/**
 * Synthetic deep branches with planted details, for comparing context strategies.
 *
 * Each branch is a chain from a root topic down to a target node, with a sibling
 * distractor at every level. One "planted" detail (a specific number) sits in the
 * second sentence of an ancestor's body, so it is NOT in that node's summary.
 * That is the hard case for tiered context: unless the node is pinned or near,
 * the model has to notice it needs the detail and fetch it with read_node.
 * Distractor siblings carry a different number, so guessing from them fails.
 */

export interface EvalCase {
  name: string;
  graph: MapGraph;
  targetId: string;
  /** Question whose answer is the planted detail. */
  question: string;
  answer: string;
  plantedNodeId: string;
  plantedDepth: number;
  plantedPinned: boolean;
}

// Small deterministic PRNG so the eval is reproducible.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const TOPICS = [
  [
    "venue",
    "catering",
    "speakers",
    "budget",
    "travel",
    "schedule",
    "marketing",
    "sponsors",
    "registration",
    "accessibility",
  ],
  [
    "onboarding",
    "pricing page",
    "trial length",
    "email drip",
    "support macros",
    "churn survey",
    "billing",
    "referrals",
    "analytics",
    "localization",
  ],
];

const FILLER = [
  "This step narrows the options we considered above.",
  "The team discussed trade-offs between speed and quality here.",
  "Several stakeholders raised concerns that we noted for later.",
  "We compared two vendors and kept notes on each.",
  "This depends on the outcome of the previous step.",
  "There is some risk if the timeline slips by more than a week.",
  "We agreed to revisit this after the next review.",
  "The working assumption is that demand stays roughly flat.",
];

const PLANTS = [
  {
    fact: (n: number) =>
      `The signed contract caps attendance at exactly ${n} people.`,
    question:
      "What exact attendance cap did the signed contract on our chosen path set?",
  },
  {
    fact: (n: number) =>
      `Finance approved a hard ceiling of $${n} for this line item.`,
    question:
      "What hard dollar ceiling did finance approve for the line item on our chosen path?",
  },
  {
    fact: (n: number) =>
      `The vendor quoted a lead time of ${n} hours, which is binding.`,
    question:
      "What binding lead time, in hours, did the vendor on our chosen path quote?",
  },
];

function paragraph(r: () => number, sentences: number): string {
  return Array.from(
    { length: sentences },
    () => FILLER[Math.floor(r() * FILLER.length)],
  ).join(" ");
}

export function makeCase(opts: {
  depth: number;
  plantedDepth: number;
  pinned: boolean;
  seed: number;
}): EvalCase {
  const r = rng(opts.seed);
  const topics = TOPICS[opts.seed % TOPICS.length]!;
  const plant = PLANTS[opts.seed % PLANTS.length]!;
  const number = 100 + Math.floor(r() * 9000);
  const nodes: MapNode[] = [];
  const edges: MapGraph["edges"] = [];
  let t = 1_700_000_000_000;

  const add = (
    title: string,
    body: string,
    summary: string,
    parent?: string,
    extra: Partial<MapNode> = {},
  ): MapNode => {
    const node: MapNode = {
      id: `n${nodes.length}`,
      title,
      body,
      summary,
      kind: "idea",
      pinned: false,
      createdAt: t++,
      ...extra,
    };
    nodes.push(node);
    if (parent)
      edges.push({ id: `e${edges.length}`, source: parent, target: node.id });
    return node;
  };

  const root = add(
    "Plan the project",
    `We want to plan this end to end. ${paragraph(r, 3)}`,
    "Plan the project end to end.",
  );
  let parent = root;
  let plantedNodeId = "";
  // Ancestors from distance `depth` (just below the root) down to distance 1 (the target's parent).
  for (let d = opts.depth; d >= 1; d--) {
    const topic = topics[d % topics.length]!;
    const step = opts.depth - d + 1;
    const isPlant = d === opts.plantedDepth;
    const firstSentence = `Decide the approach for ${topic} at step ${step}.`;
    const body = isPlant
      ? `${firstSentence} ${plant.fact(number)} ${paragraph(r, 6)}`
      : `${firstSentence} ${paragraph(r, 7)}`;
    const node = add(
      `${topic[0]!.toUpperCase()}${topic.slice(1)} (step ${step})`,
      body,
      firstSentence,
      parent.id,
      isPlant && opts.pinned ? { pinned: true, kind: "constraint" } : {},
    );
    if (isPlant) plantedNodeId = node.id;
    add(
      `${topic} alternative (dropped)`,
      `An alternative we dropped. ${plant.fact(number + 37)} ${paragraph(r, 4)}`,
      "An alternative we dropped.",
      parent.id,
    );
    parent = node;
  }
  const target = add(
    "Final checklist",
    "Pull together the final checklist for launch.",
    "Final checklist for launch.",
    parent.id,
  );

  return {
    name: `depth${opts.depth}-at${opts.plantedDepth}${opts.pinned ? "-pinned" : ""}`,
    graph: { nodes, edges },
    targetId: target.id,
    question: plant.question,
    answer: String(number),
    plantedNodeId,
    plantedDepth: opts.plantedDepth,
    plantedPinned: opts.pinned,
  };
}

/** Default suite: shallow to very deep branches, detail near and far, pinned and not. */
export function defaultSuite(): EvalCase[] {
  const cases: EvalCase[] = [];
  let seed = 1;
  for (const depth of [5, 15, 40, 80]) {
    for (const plantedDepth of [...new Set([2, Math.ceil(depth / 2), depth])]) {
      for (const pinned of [false, true])
        cases.push(makeCase({ depth, plantedDepth, pinned, seed: seed++ }));
    }
  }
  return cases;
}
