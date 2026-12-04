import { GoogleGenAI, type Content } from "@google/genai";
import { readNode } from "../../src/shared/context.ts";
import {
  emptyUsage,
  parseJson,
  ProviderError,
  READ_NODE_DESCRIPTION,
  type GenerateRequest,
  type Provider,
} from "./types.ts";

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
        const res = await client.models.generateContent({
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
                      functionDeclarations: [
                        {
                          name: "read_node",
                          description: READ_NODE_DESCRIPTION,
                          parametersJsonSchema: {
                            type: "object",
                            properties: { id: { type: "string" } },
                            required: ["id"],
                          },
                        },
                      ],
                    },
                  ],
                }),
          },
        });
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
            parts: calls.map((call) => {
              const id = call.args?.id;
              const text =
                typeof id === "string" ? readNode(req.graph, id) : null;
              if (text && typeof id === "string") nodesRead.push(id);
              return {
                functionResponse: {
                  id: call.id,
                  name: call.name ?? "read_node",
                  response: text
                    ? { output: text }
                    : { error: `No node with id ${String(id)}.` },
                },
              };
            }),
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
  };
}
