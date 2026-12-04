import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";
import { buildTieredContext, readNode, type ContextOptions } from "../src/shared/context.ts";
import type { ExpandRequest, ExpandResponse } from "../src/shared/types.ts";

export const MODEL = process.env.NODESTORM_MODEL ?? "claude-opus-5-5";

/** Cap on read_node round trips per expansion, so a confused model can't loop forever. */
const MAX_TOOL_ROUNDS = 4;

// Frozen system prompt. Keep it byte-stable: any change here invalidates the prompt cache.
const SYSTEM_PROMPT = `You help a person think on a node-based canvas. Each node is one step of their reasoning. You will see the branch that leads to the selected node, then you add child nodes under it.

How the branch context is laid out:
- The root topic, in full.
- Earlier steps as one-line summaries, with ids in brackets.
- Pinned facts (goals, constraints, decisions), in full. They are binding: never contradict them.
- The most recent steps, in full.
- The selected node, in full.

If a summary is not enough to answer well, call read_node with that step's id to get its full text. Only do this when a specific detail matters.

Write each child so it stands on its own: a short title, a body of a few sentences in markdown, and a one-sentence summary that keeps the most important specific detail (numbers, names, choices). Use kind "question" for open questions, "decision" for a choice, "constraint" for a hard limit, "goal" for an outcome, otherwise "idea".`;

const MODE_INSTRUCTIONS: Record<ExpandRequest["mode"], string> = {
  breakdown:
    "Break the selected node into 3 to 6 child nodes that together cover its parts: components, dependencies, risks and gaps. Avoid overlap between children.",
  generative:
    "Generate 3 to 5 distinct new ideas that build on the selected node. Make them meaningfully different from each other and from earlier steps.",
};

const ChildrenSchema = z.object({
  children: z
    .array(
      z.object({
        title: z.string(),
        body: z.string(),
        summary: z.string(),
        kind: z.enum(["idea", "question", "goal", "constraint", "decision", "note"]),
      }),
    )
    .min(1),
});

const READ_NODE_TOOL: Anthropic.Tool = {
  name: "read_node",
  description:
    "Fetch the full text of an earlier step on this branch when its summary leaves out a detail you need. Pass the id shown in brackets.",
  strict: true,
  input_schema: {
    type: "object",
    properties: { id: { type: "string", description: "Node id, e.g. n_12" } },
    required: ["id"],
    additionalProperties: false,
  },
};

export async function expandNode(
  client: Anthropic,
  req: ExpandRequest,
  contextOptions: Partial<ContextOptions> = {},
): Promise<ExpandResponse> {
  const ctx = buildTieredContext(req.graph, req.targetId, contextOptions);

  const task = [MODE_INSTRUCTIONS[req.mode], req.instruction ? `The person adds: ${req.instruction}` : ""]
    .filter(Boolean)
    .join("\n\n");

  // Stable prefix first and marked for caching; the per-request focus comes after it.
  const firstTurn: Anthropic.ContentBlockParam[] = [];
  if (ctx.stablePrefix) {
    firstTurn.push({ type: "text", text: ctx.stablePrefix, cache_control: { type: "ephemeral" } });
  }
  firstTurn.push({ type: "text", text: `${ctx.focus}\n\n## Task\n${task}` });

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: firstTurn }];
  const nodesRead: string[] = [];
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const lastRound = round === MAX_TOOL_ROUNDS;
    const response = await client.messages.parse({
      model: MODEL,
      max_tokens: 16000,
      system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
      output_config: { effort: "medium", format: zodOutputFormat(ChildrenSchema) },
      // On the last round, offer no tools so the model has to answer.
      ...(lastRound ? {} : { tools: [READ_NODE_TOOL] }),
      messages,
    });

    usage.inputTokens += response.usage.input_tokens;
    usage.outputTokens += response.usage.output_tokens;
    usage.cacheReadTokens += response.usage.cache_read_input_tokens ?? 0;
    usage.cacheWriteTokens += response.usage.cache_creation_input_tokens ?? 0;

    if (response.stop_reason === "refusal") {
      throw new ExpandError("The model declined this request.", 422);
    }
    if (response.stop_reason === "max_tokens") {
      throw new ExpandError("The answer was cut off. Try a narrower node.", 502);
    }

    if (response.stop_reason === "tool_use") {
      messages.push({ role: "assistant", content: response.content });
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type !== "tool_use") continue;
        const id = (block.input as { id?: unknown }).id;
        const text = typeof id === "string" ? readNode(req.graph, id) : null;
        if (typeof id === "string" && text) nodesRead.push(id);
        results.push(
          text
            ? { type: "tool_result", tool_use_id: block.id, content: text }
            : { type: "tool_result", tool_use_id: block.id, content: `No node with id ${String(id)}.`, is_error: true },
        );
      }
      messages.push({ role: "user", content: results });
      continue;
    }

    const parsed = response.parsed_output;
    if (!parsed) throw new ExpandError("The model returned an answer that could not be read.", 502);
    return { children: parsed.children, nodesRead, usage };
  }

  throw new ExpandError("The model kept reading nodes without answering.", 502);
}

export class ExpandError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}
