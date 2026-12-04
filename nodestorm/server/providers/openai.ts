import OpenAI from "openai";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import { readNode } from "../../src/shared/context.ts";
import {
  emptyUsage,
  parseJson,
  ProviderError,
  READ_NODE_DESCRIPTION,
  type GenerateRequest,
  type Provider,
} from "./types.ts";

/** OpenAI Responses API with an API key. */
export function openaiProvider(
  makeClient: () => OpenAI = () => new OpenAI(),
): Provider {
  let client: OpenAI | null = null;
  return {
    id: "openai",
    label: "OpenAI",
    models: [
      { id: "gpt-6.2-sol", label: "GPT-6.2 Sol" },
      { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" },
      { id: "gpt-6-luna", label: "GPT-6 Luna" },
    ],
    defaultModel: "gpt-6.2-sol",
    async unavailableReason() {
      return process.env.OPENAI_API_KEY
        ? null
        : "Set OPENAI_API_KEY in .env.local";
    },
    async generate(req: GenerateRequest) {
      client ??= makeClient();
      // Stable prefix first so OpenAI's automatic prefix caching can reuse it across siblings.
      const input: ResponseInputItem[] = [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: `${req.stablePrefix}\n\n${req.prompt}`,
            },
          ],
        },
      ];
      const nodesRead: string[] = [];
      const usage = emptyUsage();

      for (let round = 0; round <= req.maxToolRounds; round++) {
        const lastRound = round === req.maxToolRounds;
        const res = await client.responses.create({
          model: req.model,
          instructions: req.system,
          input,
          reasoning: { effort: "medium" },
          text: {
            format: {
              type: "json_schema",
              name: req.schemaName,
              schema: req.schema,
              strict: true,
            },
          },
          ...(lastRound
            ? {}
            : {
                tools: [
                  {
                    type: "function" as const,
                    name: "read_node",
                    description: READ_NODE_DESCRIPTION,
                    strict: true,
                    parameters: {
                      type: "object",
                      properties: { id: { type: "string" } },
                      required: ["id"],
                      additionalProperties: false,
                    },
                  },
                ],
              }),
          store: false,
        });
        usage.inputTokens +=
          (res.usage?.input_tokens ?? 0) -
          (res.usage?.input_tokens_details?.cached_tokens ?? 0);
        usage.cacheReadTokens +=
          res.usage?.input_tokens_details?.cached_tokens ?? 0;
        usage.outputTokens += res.usage?.output_tokens ?? 0;

        if (res.status === "incomplete")
          throw new ProviderError(
            `The answer was cut off (${res.incomplete_details?.reason ?? "unknown"}).`,
          );

        const calls = res.output.filter((o) => o.type === "function_call");
        if (calls.length > 0) {
          input.push(...(res.output as ResponseInputItem[]));
          for (const call of calls) {
            let id: unknown;
            try {
              id = (JSON.parse(call.arguments) as { id?: unknown }).id;
            } catch {
              id = undefined;
            }
            const text =
              typeof id === "string" ? readNode(req.graph, id) : null;
            if (text && typeof id === "string") nodesRead.push(id);
            input.push({
              type: "function_call_output",
              call_id: call.call_id,
              output: text ?? `No node with id ${String(id)}.`,
            });
          }
          continue;
        }

        const refusal = res.output
          .flatMap((o) => (o.type === "message" ? o.content : []))
          .find((c) => c.type === "refusal");
        if (refusal)
          throw new ProviderError("The model declined this request.", 422);
        return { output: parseJson(res.output_text), nodesRead, usage };
      }
      throw new ProviderError(
        "The model kept reading nodes without answering.",
      );
    },
  };
}
