import Anthropic from "@anthropic-ai/sdk";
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
import { runTool, toolsFor } from "./tools.ts";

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
          ...(lastRound
            ? {}
            : {
                tools: toolsFor(req).map((t): Anthropic.Tool => ({
                  name: t.name,
                  description: t.description,
                  strict: true,
                  input_schema: t.parameters,
                })),
              }),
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
            const out = await runTool(req, block.name, block.input);
            nodesRead.push(...out.read);
            results.push({
              type: "tool_result",
              tool_use_id: block.id,
              content: out.text,
              ...(out.ok ? {} : { is_error: true }),
            });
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
    async transcribe(req) {
      client ??= makeClient();
      const res = await client.messages.create({
        model: req.model,
        max_tokens: 8000,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: req.pngBase64,
                },
              },
              { type: "text", text: TRANSCRIBE_PROMPT },
            ],
          },
        ],
      });
      const usage = emptyUsage();
      usage.inputTokens = res.usage.input_tokens;
      usage.outputTokens = res.usage.output_tokens;
      const text = res.content
        .flatMap((b) => (b.type === "text" ? [b.text] : []))
        .join("")
        .trim();
      return { text, usage };
    },
    async webSearch(req) {
      client ??= makeClient();
      const res = await client.messages.create({
        model: req.model,
        max_tokens: 8000,
        tools: [
          {
            type: "web_search_20260209",
            name: "web_search",
            max_uses: 5,
            allowed_callers: ["direct"],
          },
        ],
        messages: [{ role: "user", content: WEB_SEARCH_PROMPT(req.question) }],
      });
      const usage = emptyUsage();
      usage.inputTokens = res.usage.input_tokens;
      usage.outputTokens = res.usage.output_tokens;
      const pages: WebPage[] = [];
      let text = "";
      for (const block of res.content) {
        if (block.type !== "text") continue;
        text += block.text;
        for (const c of block.citations ?? [])
          if (c.type === "web_search_result_location")
            pages.push({ url: c.url, title: c.title ?? c.url });
      }
      return { text: text.trim(), pages: uniquePages(pages), usage };
    },
  };
}
