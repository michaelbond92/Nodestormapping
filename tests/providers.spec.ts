import type Anthropic from "@anthropic-ai/sdk";
import type { GoogleGenAI } from "@google/genai";
import type OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { CHILDREN_JSON_SCHEMA, expandNode } from "../server/expand.ts";
import { anthropicProvider } from "../server/providers/anthropic.ts";
import { geminiProvider } from "../server/providers/gemini.ts";
import { openaiProvider } from "../server/providers/openai.ts";
import type { GenerateRequest, Provider } from "../server/providers/types.ts";
import type { MapGraph } from "../src/shared/types.ts";

/** a -> b -> c -> d -> e -> f, target f. With nearDepth 2, b is summary-only. */
const graph: MapGraph = {
  nodes: ["a", "b", "c", "d", "e", "f"].map((id, i) => ({
    id,
    title: id.toUpperCase(),
    body: `Body ${id} has detail ${id}-42.`,
    summary: `Summary ${id}.`,
    kind: "idea" as const,
    pinned: false,
    createdAt: i,
  })),
  edges: ["b", "c", "d", "e", "f"].map((t, i) => ({
    id: `e${i}`,
    source: "abcdef"[i]!,
    target: t,
  })),
};

const child = {
  title: "Child",
  body: "Uses b-42",
  summary: "Uses b-42.",
  kind: "idea",
  citations: [],
};

const request = (): GenerateRequest => ({
  model: "m",
  system: "sys",
  stablePrefix: "PREFIX [b] B: Summary b.",
  prompt: "PROMPT",
  schema: CHILDREN_JSON_SCHEMA,
  schemaName: "children",
  graph,
  maxToolRounds: 3,
});

describe("expandNode", () => {
  const fakeProvider = (
    output: unknown,
    seen: GenerateRequest[] = [],
  ): Provider => ({
    id: "anthropic",
    label: "fake",
    models: [],
    defaultModel: "m",
    unavailableReason: async () => null,
    webSearch: async () => {
      throw new Error("unused");
    },
    transcribe: async () => {
      throw new Error("not used");
    },
    generate: async (req) => {
      seen.push(req);
      return {
        output,
        nodesRead: ["b"],
        usage: {
          inputTokens: 1,
          outputTokens: 2,
          cacheReadTokens: 3,
          cacheWriteTokens: 0,
        },
      };
    },
  });

  it("sends tiered context and returns validated children", async () => {
    const seen: GenerateRequest[] = [];
    const res = await expandNode(
      fakeProvider({ children: [child] }, seen),
      {
        graph,
        targetId: "f",
        provider: "anthropic",
        model: "m",
        mode: "breakdown",
      },
      { nearDepth: 2 },
    );
    expect(res.children).toEqual([child]);
    expect(res.nodesRead).toEqual(["b"]);
    expect(seen[0]!.stablePrefix).toContain("[b] B: Summary b.");
    expect(seen[0]!.stablePrefix).not.toContain("b-42");
    expect(seen[0]!.prompt).toContain("e-42");
    expect(seen[0]!.prompt).toContain("Break the selected node");
  });

  it("rejects answers with the wrong shape", async () => {
    await expect(
      expandNode(fakeProvider({ nodes: [] }), {
        graph,
        targetId: "f",
        provider: "anthropic",
        model: "m",
        mode: "generative",
      }),
    ).rejects.toThrow("expected shape");
  });
});

describe("anthropic provider", () => {
  it("serves read_node, caches the stable prefix, returns parsed JSON", async () => {
    const calls: Anthropic.MessageCreateParams[] = [];
    const usage = {
      input_tokens: 100,
      output_tokens: 20,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 0,
    };
    const responses = [
      {
        stop_reason: "tool_use",
        content: [
          { type: "tool_use", id: "t1", name: "read_node", input: { id: "b" } },
        ],
        usage,
      },
      {
        stop_reason: "end_turn",
        content: [
          { type: "text", text: JSON.stringify({ children: [child] }) },
        ],
        usage,
      },
    ];
    const client = {
      messages: {
        create: async (p: Anthropic.MessageCreateParams) => {
          calls.push({ ...p, messages: structuredClone(p.messages) });
          return responses.shift();
        },
      },
    } as unknown as Anthropic;

    const res = await anthropicProvider(() => client).generate(request());
    expect(res.output).toEqual({ children: [child] });
    expect(res.nodesRead).toEqual(["b"]);
    expect(res.usage).toEqual({
      inputTokens: 200,
      outputTokens: 40,
      cacheReadTokens: 100,
      cacheWriteTokens: 0,
    });
    const first = calls[0]!.messages[0]!.content as Anthropic.TextBlockParam[];
    expect(first[0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(
      (calls[1]!.messages[2]!.content as Anthropic.ToolResultBlockParam[])[0]!
        .content,
    ).toContain("b-42");
  });
});

describe("openai provider", () => {
  it("serves read_node through function calls", async () => {
    const inputs: unknown[] = [];
    const responses = [
      {
        status: "completed",
        output: [
          {
            type: "function_call",
            call_id: "c1",
            name: "read_node",
            arguments: '{"id":"b"}',
          },
        ],
        output_text: "",
        usage: {
          input_tokens: 100,
          output_tokens: 10,
          input_tokens_details: { cached_tokens: 40 },
        },
      },
      {
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: "x" }] },
        ],
        output_text: JSON.stringify({ children: [child] }),
        usage: {
          input_tokens: 120,
          output_tokens: 30,
          input_tokens_details: { cached_tokens: 100 },
        },
      },
    ];
    const client = {
      responses: {
        create: async (p: { input: unknown[]; text: unknown }) => {
          inputs.push(structuredClone(p.input));
          expect(p.text).toMatchObject({
            format: { type: "json_schema", strict: true },
          });
          return responses.shift();
        },
      },
    } as unknown as OpenAI;

    const res = await openaiProvider(() => client).generate(request());
    expect(res.output).toEqual({ children: [child] });
    expect(res.nodesRead).toEqual(["b"]);
    expect(res.usage).toEqual({
      inputTokens: 80,
      outputTokens: 40,
      cacheReadTokens: 140,
      cacheWriteTokens: 0,
    });
    const second = inputs[1] as Array<{ type?: string; output?: string }>;
    expect(second.at(-1)).toMatchObject({
      type: "function_call_output",
      call_id: "c1",
    });
    expect(second.at(-1)!.output).toContain("b-42");
  });
});

describe("gemini provider", () => {
  it("serves read_node and sends the model turn back unchanged", async () => {
    const contents: unknown[] = [];
    const modelTurn = {
      role: "model",
      parts: [
        {
          functionCall: { id: "g1", name: "read_node", args: { id: "b" } },
          thoughtSignature: "sig",
        },
      ],
    };
    const responses = [
      {
        functionCalls: [{ id: "g1", name: "read_node", args: { id: "b" } }],
        candidates: [{ content: modelTurn }],
        usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 5 },
      },
      {
        functionCalls: undefined,
        text: JSON.stringify({ children: [child] }),
        candidates: [{ finishReason: "STOP" }],
        usageMetadata: {
          promptTokenCount: 70,
          candidatesTokenCount: 15,
          thoughtsTokenCount: 10,
        },
      },
    ];
    const client = {
      models: {
        generateContent: async (p: { contents: unknown[] }) => {
          contents.push(structuredClone(p.contents));
          return responses.shift();
        },
      },
    } as unknown as GoogleGenAI;

    const res = await geminiProvider(() => client).generate(request());
    expect(res.output).toEqual({ children: [child] });
    expect(res.nodesRead).toEqual(["b"]);
    expect(res.usage.outputTokens).toBe(30);
    const second = contents[1] as Array<{
      role: string;
      parts: Array<{ functionResponse?: { response: { output?: string } } }>;
    }>;
    expect(second[1]).toEqual(modelTurn);
    expect(second[2]!.parts[0]!.functionResponse!.response.output).toContain(
      "b-42",
    );
  });
});
