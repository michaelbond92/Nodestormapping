import { z } from "zod";
import {
  buildTieredContext,
  type ContextOptions,
} from "../src/shared/context.ts";
import {
  buildSourceContext,
  fitsWhole,
  retrievalQueries,
  searchPassages,
  validateCitations,
  type SourceOptions,
} from "../src/shared/sources.ts";
import type { Source } from "../src/shared/types.ts";
import { cosineRank, type Embedder } from "./embeddings.ts";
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

Write each child so it stands on its own: a short title, a body of a few sentences in markdown, and a one-sentence summary that keeps the most important specific detail (numbers, names, choices). Use kind "question" for open questions, "decision" for a choice, "constraint" for a hard limit, "goal" for an outcome, otherwise "idea".

The person may attach sources: documents split into passages, each shown as <passage id="..."> with an id like src_ab12-p3. When a child relies on a passage, add a citation with that passage id and a short quote (under 25 words) copied exactly from it. Cite only ids you have seen; you can read other passages by id with read_node. A child that does not rely on a source gets an empty citations list. With no sources, every citations list is empty.`;

const SOURCE_ONLY_INSTRUCTION =
  'Use only the sources for facts. Every child must cite at least one passage. If the sources do not cover something the task needs, add one child of kind "question" that says what is missing, with an empty citations list.';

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
        // Default for models that leave the field out despite the schema.
        citations: z
          .array(z.object({ passageId: z.string(), quote: z.string() }))
          .default([]),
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
          citations: {
            type: "array",
            items: {
              type: "object",
              properties: {
                passageId: { type: "string" },
                quote: { type: "string" },
              },
              required: ["passageId", "quote"],
              additionalProperties: false,
            },
          },
        },
        required: ["title", "body", "summary", "kind", "citations"],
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
  contextOptions: Partial<ContextOptions & SourceOptions> = {},
  embedder: Embedder | null = null,
): Promise<ExpandResponse> {
  const ctx = buildTieredContext(req.graph, req.targetId, contextOptions);
  const sources = req.sources ?? [];
  const embedded = embedder ? embeddedPassages(sources, embedder) : [];
  // Embed the queries only when search will actually run.
  const semanticRankings =
    embedder && embedded.length && !fitsWhole(sources, contextOptions)
      ? (
          await embedder.embed(
            retrievalQueries(req.graph, req.targetId, req.instruction).map(
              (q) => q || "(empty)",
            ),
            "query",
          )
        ).map((v) => cosineRank(embedded, v))
      : undefined;
  const src = buildSourceContext(
    req.graph,
    req.targetId,
    sources,
    req.instruction,
    { ...contextOptions, ...(semanticRankings ? { semanticRankings } : {}) },
  );
  const task = [
    MODE_INSTRUCTIONS[req.mode],
    req.sourceOnly && src.mode !== "none" ? SOURCE_ONLY_INSTRUCTION : "",
    req.instruction ? `The person adds: ${req.instruction}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");

  const result = await provider.generate({
    model: req.model,
    system: SYSTEM_PROMPT,
    // Whole sources sit in the cacheable prefix; retrieved passages depend on the target, so they go in the prompt.
    stablePrefix: [ctx.stablePrefix, src.stable].filter(Boolean).join("\n\n"),
    prompt: [src.focus, src.pinned, ctx.focus, `## Task\n${task}`]
      .filter(Boolean)
      .join("\n\n"),
    schema: CHILDREN_JSON_SCHEMA,
    schemaName: "children",
    graph: req.graph,
    sources,
    ...(sources.length
      ? {
          searchSources: async (query: string) => {
            const ranking =
              embedder && embedded.length
                ? cosineRank(
                    embedded,
                    (await embedder.embed([query], "query"))[0] ?? [],
                  )
                : [];
            return searchPassages(sources, query, ranking);
          },
        }
      : {}),
    maxToolRounds: MAX_TOOL_ROUNDS,
  });

  const parsed = ChildrenSchema.safeParse(result.output);
  if (!parsed.success)
    throw new ProviderError(
      "The model's answer did not have the expected shape.",
    );
  let citationsDropped = 0;
  const children = parsed.data.children.map((c) => {
    const { kept, dropped } = validateCitations(c.citations, sources);
    citationsDropped += dropped;
    return { ...c, citations: kept };
  });
  const nodeIds = new Set(req.graph.nodes.map((n) => n.id));
  return {
    children,
    nodesRead: result.nodesRead.filter((id) => nodeIds.has(id)),
    passagesRead: result.nodesRead.filter((id) => !nodeIds.has(id)),
    citationsDropped,
    sourceMode: src.mode,
    usage: result.usage,
  };
}

/** Passages embedded in the embedder's own vector space. Vectors from another model are ignored. */
function embeddedPassages(sources: Source[], embedder: Embedder) {
  return sources
    .filter((s) => s.embeddingModel === embedder.model)
    .flatMap((s) => s.passages);
}
