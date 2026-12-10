import OpenAI from "openai";
import type { ResponseInputItem } from "openai/resources/responses/responses";
import {
  emptyUsage,
  parseJson,
  ProviderError,
  TRANSCRIBE_PROMPT,
  uniquePages,
  WEB_SEARCH_PROMPT,
  type WebPage,
  type GenerateRequest,
  type Provider,
} from "./types.ts";
import { parseArgs, runTool, toolsFor } from "./tools.ts";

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
                tools: toolsFor(req).map((t) => ({
                  type: "function" as const,
                  name: t.name,
                  description: t.description,
                  strict: true,
                  parameters: t.parameters,
                })),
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
            const out = await runTool(
              req,
              call.name,
              parseArgs(call.arguments),
            );
            nodesRead.push(...out.read);
            input.push({
              type: "function_call_output",
              call_id: call.call_id,
              output: out.text,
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
    async transcribe(req) {
      client ??= makeClient();
      const res = await client.responses.create({
        model: req.model,
        input: [
          {
            role: "user",
            content: [
              { type: "input_text", text: TRANSCRIBE_PROMPT },
              {
                type: "input_image",
                image_url: `data:image/png;base64,${req.pngBase64}`,
                detail: "high",
              },
            ],
          },
        ],
        reasoning: { effort: "low" },
        store: false,
      });
      const usage = emptyUsage();
      usage.inputTokens = res.usage?.input_tokens ?? 0;
      usage.outputTokens = res.usage?.output_tokens ?? 0;
      return { text: res.output_text.trim(), usage };
    },
    async webSearch(req) {
      client ??= makeClient();
      const res = await client.responses.create({
        model: req.model,
        input: WEB_SEARCH_PROMPT(req.question),
        tools: [{ type: "web_search" }],
        reasoning: { effort: "low" },
        store: false,
      });
      const usage = emptyUsage();
      usage.inputTokens = res.usage?.input_tokens ?? 0;
      usage.outputTokens = res.usage?.output_tokens ?? 0;
      const pages: WebPage[] = [];
      for (const item of res.output) {
        if (item.type !== "message") continue;
        for (const part of item.content)
          if (part.type === "output_text")
            for (const a of part.annotations)
              if (a.type === "url_citation")
                pages.push({ url: a.url, title: a.title || a.url });
      }
      return { text: res.output_text.trim(), pages: uniquePages(pages), usage };
    },
  };
}
