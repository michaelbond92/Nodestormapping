import Anthropic from "@anthropic-ai/sdk";
import { readNode } from "../../src/shared/context.ts";
import {
  emptyUsage,
  parseJson,
  ProviderError,
  READ_NODE_DESCRIPTION,
  type GenerateRequest,
  type Provider,
} from "./types.ts";

const READ_NODE_TOOL: Anthropic.Tool = {
  name: "read_node",
  description: READ_NODE_DESCRIPTION,
  strict: true,
  input_schema: {
    type: "object",
    properties: { id: { type: "string", description: "Node id, e.g. n_12" } },
    required: ["id"],
    additionalProperties: false,
  },
};

/** Anthropic API with an API key (pay per token). */
export function anthropicProvider(
  makeClient: () => Anthropic = () => new Anthropic(),
): Provider {
  let client: Anthropic | null = null;
  return {
    id: "anthropic",
    label: "Claude API key",
    models: [
      { id: "claude-opus-5-5", label: "Claude Opus 5.5" },
      { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
    ],
    defaultModel: "claude-opus-5-5",
    async unavailableReason() {
      return process.env.ANTHROPIC_API_KEY
        ? null
        : "Set ANTHROPIC_API_KEY in .env.local";
    },
    async generate(req: GenerateRequest) {
      client ??= makeClient();
      const messages: Anthropic.MessageParam[] = [
        {
          role: "user",
          content: [
            ...(req.stablePrefix
              ? [
                  {
                    type: "text" as const,
                    text: req.stablePrefix,
                    cache_control: { type: "ephemeral" as const },
                  },
                ]
              : []),
            { type: "text" as const, text: req.prompt },
          ],
        },
      ];
      const nodesRead: string[] = [];
      const usage = emptyUsage();

      for (let round = 0; round <= req.maxToolRounds; round++) {
        const lastRound = round === req.maxToolRounds;
        const res = await client.messages.create({
          model: req.model,
          max_tokens: 16000,
          system: [
            {
              type: "text",
              text: req.system,
              cache_control: { type: "ephemeral" },
            },
          ],
          output_config: {
            effort: "medium",
            format: { type: "json_schema", schema: req.schema },
          },
          ...(lastRound ? {} : { tools: [READ_NODE_TOOL] }),
          messages,
        });
        usage.inputTokens += res.usage.input_tokens;
        usage.outputTokens += res.usage.output_tokens;
        usage.cacheReadTokens += res.usage.cache_read_input_tokens ?? 0;
        usage.cacheWriteTokens += res.usage.cache_creation_input_tokens ?? 0;

        if (res.stop_reason === "refusal")
          throw new ProviderError("The model declined this request.", 422);
        if (res.stop_reason === "max_tokens")
          throw new ProviderError(
            "The answer was cut off. Try a narrower node.",
          );

        if (res.stop_reason === "tool_use") {
          messages.push({ role: "assistant", content: res.content });
          const results: Anthropic.ToolResultBlockParam[] = [];
          for (const block of res.content) {
            if (block.type !== "tool_use") continue;
            const id = (block.input as { id?: unknown }).id;
            const text =
              typeof id === "string" ? readNode(req.graph, id) : null;
            if (text && typeof id === "string") nodesRead.push(id);
            results.push(
              text
                ? { type: "tool_result", tool_use_id: block.id, content: text }
                : {
                    type: "tool_result",
                    tool_use_id: block.id,
                    content: `No node with id ${String(id)}.`,
                    is_error: true,
                  },
            );
          }
          messages.push({ role: "user", content: results });
          continue;
        }

        const text = res.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("");
        return { output: parseJson(text), nodesRead, usage };
      }
      throw new ProviderError(
        "The model kept reading nodes without answering.",
      );
    },
  };
}
