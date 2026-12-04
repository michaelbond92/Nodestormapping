import { z } from "zod";
import {
  buildTieredContext,
  type ContextOptions,
} from "../src/shared/context.ts";
import type { ExpandRequest, ExpandResponse } from "../src/shared/types.ts";
import { ProviderError, type Provider } from "./providers/types.ts";

/** Cap on read_node round trips per expansion, so a confused model can't loop forever. */
const MAX_TOOL_ROUNDS = 4;

// Frozen system prompt. Keep it byte-stable: any change here invalidates prompt caches.
export const SYSTEM_PROMPT = `You help a person think on a node-based canvas. Each node is one step of their reasoning. You will see the branch that leads to the selected node, then you add child nodes under it.

How the branch context is laid out:
- The root topic, in full.
- Earlier steps as one-line summaries, with ids in brackets.
- Pinned facts (goals, constraints, decisions), in full. They are binding: never contradict them.
- The most recent steps, in full.
- The selected node, in full.

If a summary is not enough to answer well, read that step in full with the read_node tool. Only do this when a specific detail matters.

Write each child so it stands on its own: a short title, a body of a few sentences in markdown, and a one-sentence summary that keeps the most important specific detail (numbers, names, choices). Use kind "question" for open questions, "decision" for a choice, "constraint" for a hard limit, "goal" for an outcome, otherwise "idea".`;

const MODE_INSTRUCTIONS: Record<ExpandRequest["mode"], string> = {
  breakdown:
    "Break the selected node into 3 to 6 child nodes that together cover its parts: components, dependencies, risks and gaps. Avoid overlap between children.",
  generative:
    "Generate 3 to 5 distinct new ideas that build on the selected node. Make them meaningfully different from each other and from earlier steps.",
};

const KINDS = [
  "idea",
  "question",
  "goal",
  "constraint",
  "decision",
  "note",
] as const;

const ChildrenSchema = z.object({
  children: z
    .array(
      z.object({
        title: z.string(),
        body: z.string(),
        summary: z.string(),
        kind: z.enum(KINDS),
      }),
    )
    .min(1),
});

/** Same shape as ChildrenSchema, written out so every provider's strict mode accepts it. */
export const CHILDREN_JSON_SCHEMA = {
  type: "object",
  properties: {
    children: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          body: { type: "string" },
          summary: { type: "string" },
          kind: { type: "string", enum: [...KINDS] },
        },
        required: ["title", "body", "summary", "kind"],
        additionalProperties: false,
      },
    },
  },
  required: ["children"],
  additionalProperties: false,
};

export async function expandNode(
  provider: Provider,
  req: ExpandRequest,
  contextOptions: Partial<ContextOptions> = {},
): Promise<ExpandResponse> {
  const ctx = buildTieredContext(req.graph, req.targetId, contextOptions);
  const task = [
    MODE_INSTRUCTIONS[req.mode],
    req.instruction ? `The person adds: ${req.instruction}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const result = await provider.generate({
    model: req.model,
    system: SYSTEM_PROMPT,
    stablePrefix: ctx.stablePrefix,
    prompt: `${ctx.focus}\n\n## Task\n${task}`,
    schema: CHILDREN_JSON_SCHEMA,
    schemaName: "children",
    graph: req.graph,
    maxToolRounds: MAX_TOOL_ROUNDS,
  });

  const parsed = ChildrenSchema.safeParse(result.output);
  if (!parsed.success)
    throw new ProviderError(
      "The model's answer did not have the expected shape.",
    );
  return {
    children: parsed.data.children,
    nodesRead: result.nodesRead,
    usage: result.usage,
  };
}
