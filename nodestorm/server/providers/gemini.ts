import { GoogleGenAI, type Content } from "@google/genai";
import {
  emptyUsage,
  parseJson,
  ProviderError,
  TRANSCRIBE_PROMPT,
  uniquePages,
  WEB_SEARCH_PROMPT,
  type WebPage,
  withRetry,
  type GenerateRequest,
  type Provider,
} from "./types.ts";
import { runTool, toolsFor } from "./tools.ts";

/** Gemini API with an API key. */
export function geminiProvider(
  makeClient: () => GoogleGenAI = () =>
    new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }),
): Provider {
  let client: GoogleGenAI | null = null;
  return {
    id: "gemini",
    label: "Gemini",
    models: [
      { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
      { id: "gemini-4-argon", label: "Gemini 4 Argon" },
    ],
    defaultModel: "gemini-3.8-flash",
    async unavailableReason() {
      return process.env.GEMINI_API_KEY
        ? null
        : "Set GEMINI_API_KEY in .env.local";
    },
    async generate(req: GenerateRequest) {
      client ??= makeClient();
      const contents: Content[] = [
        {
          role: "user",
          parts: [{ text: `${req.stablePrefix}\n\n${req.prompt}` }],
        },
      ];
      const nodesRead: string[] = [];
      const usage = emptyUsage();

      for (let round = 0; round <= req.maxToolRounds; round++) {
        const lastRound = round === req.maxToolRounds;
        const res = await withRetry(() =>
          client!.models.generateContent({
            model: req.model,
            contents,
            config: {
              systemInstruction: req.system,
              responseMimeType: "application/json",
              responseJsonSchema: req.schema,
              ...(lastRound
                ? {}
                : {
                    tools: [
                      {
                        functionDeclarations: toolsFor(req).map((t) => ({
                          name: t.name,
                          description: t.description,
                          parametersJsonSchema: t.parameters,
                        })),
                      },
                    ],
                  }),
            },
          }),
        );
        const meta = res.usageMetadata;
        usage.cacheReadTokens += meta?.cachedContentTokenCount ?? 0;
        usage.inputTokens +=
          (meta?.promptTokenCount ?? 0) - (meta?.cachedContentTokenCount ?? 0);
        usage.outputTokens +=
          (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0);

        const calls = res.functionCalls ?? [];
        if (calls.length > 0) {
          // Send the model's turn back unchanged: it carries thought signatures Gemini needs.
          const modelTurn = res.candidates?.[0]?.content;
          if (modelTurn) contents.push(modelTurn);
          contents.push({
            role: "user",
            parts: await Promise.all(
              calls.map(async (call) => {
                const out = await runTool(req, call.name ?? "", call.args);
                nodesRead.push(...out.read);
                return {
                  functionResponse: {
                    id: call.id,
                    name: call.name ?? "read_node",
                    response: out.ok
                      ? { output: out.text }
                      : { error: out.text },
                  },
                };
              }),
            ),
          });
          continue;
        }

        const finish = res.candidates?.[0]?.finishReason;
        if (finish === "MAX_TOKENS")
          throw new ProviderError(
            "The answer was cut off. Try a narrower node.",
          );
        if (!res.text)
          throw new ProviderError(
            `Gemini returned no answer${finish ? ` (${finish})` : ""}.`,
            422,
          );
        return { output: parseJson(res.text), nodesRead, usage };
      }
      throw new ProviderError(
        "The model kept reading nodes without answering.",
      );
    },
    async transcribe(req) {
      client ??= makeClient();
      const res = await withRetry(() =>
        client!.models.generateContent({
          model: req.model,
          contents: [
            {
              role: "user",
              parts: [
                { inlineData: { mimeType: "image/png", data: req.pngBase64 } },
                { text: TRANSCRIBE_PROMPT },
              ],
            },
          ],
        }),
      );
      const meta = res.usageMetadata;
      const usage = emptyUsage();
      usage.inputTokens = meta?.promptTokenCount ?? 0;
      usage.outputTokens =
        (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0);
      return { text: (res.text ?? "").trim(), usage };
    },
    async webSearch(req) {
      client ??= makeClient();
      const res = await withRetry(() =>
        client!.models.generateContent({
          model: req.model,
          contents: WEB_SEARCH_PROMPT(req.question),
          config: { tools: [{ googleSearch: {} }] },
        }),
      );
      const meta = res.usageMetadata;
      const usage = emptyUsage();
      usage.inputTokens = meta?.promptTokenCount ?? 0;
      usage.outputTokens =
        (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0);
      // Grounding links are Google redirect URLs; the title holds the site name.
      const chunks =
        res.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
      const pages: WebPage[] = chunks.flatMap((c) =>
        c.web?.uri ? [{ url: c.web.uri, title: c.web.title ?? c.web.uri }] : [],
      );
      return {
        text: (res.text ?? "").trim(),
        pages: uniquePages(pages),
        usage,
      };
    },
  };
}
