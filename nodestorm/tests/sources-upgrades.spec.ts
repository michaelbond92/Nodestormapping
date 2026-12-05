import type Anthropic from "@anthropic-ai/sdk";
import type { GoogleGenAI } from "@google/genai";
import type OpenAI from "openai";
import { describe, expect, it } from "vitest";
import {
  cosineRank,
  geminiEmbedder,
  openaiEmbedder,
  type Embedder,
} from "../server/embeddings.ts";
import { CHILDREN_JSON_SCHEMA, expandNode } from "../server/expand.ts";
import { anthropicProvider } from "../server/providers/anthropic.ts";
import {
  claudeCodeProvider,
  type RunClaude,
} from "../server/providers/claudeCode.ts";
import { geminiProvider } from "../server/providers/gemini.ts";
import { openaiProvider } from "../server/providers/openai.ts";
import { runTool, toolsFor } from "../server/providers/tools.ts";
import type { GenerateRequest, Provider } from "../server/providers/types.ts";
import {
  buildSourceContext,
  pinnedQuotes,
  searchPassages,
} from "../src/shared/sources.ts";
import type { MapGraph, MapNode, Source } from "../src/shared/types.ts";

const node = (
  id: string,
  i: number,
  extra: Partial<MapNode> = {},
): MapNode => ({
  id,
  title: `Title ${id}`,
  body: `Body ${id}`,
  summary: `Summary ${id}`,
  kind: "idea",
  pinned: false,
  createdAt: i,
  ...extra,
});

/** Two-dimensional toy vectors: [about money, about weather]. */
const source: Source = {
  id: "src_a",
  title: "Report",
  origin: "report.txt",
  kind: "text",
  addedAt: 0,
  embeddingModel: "fake@2",
  passages: [
    {
      id: "src_a-p1",
      index: 1,
      text: "Panels cost 2.80 dollars per watt.",
      vector: [1, 0],
    },
    {
      id: "src_a-p2",
      index: 2,
      text: "Cloudy winters lower output.",
      vector: [0, 1],
    },
    {
      id: "src_a-p3",
      index: 3,
      text: "Inverters last about 12 years.",
      vector: [0.6, 0.4],
    },
  ],
};

const graph: MapGraph = {
  nodes: [
    node("root", 0, {
      title: "Solar plan",
      sourceIds: ["src_a"],
      citations: [
        { passageId: "src_a-p1", quote: "2.80 dollars per watt", pinned: true },
        { passageId: "src_a-p3", quote: "about 12 years" },
      ],
    }),
    node("leaf", 1, { title: "Gloomy season", body: "" }),
  ],
  edges: [{ id: "e1", source: "root", target: "leaf" }],
};

const fakeEmbedder = (calls: string[][] = []): Embedder => ({
  model: "fake@2",
  embed: async (texts) => {
    calls.push(texts);
    return texts.map(() => [0, 1]); // every query is "about weather"
  },
});

describe("tools", () => {
  it("offers search_sources only when sources are in scope", () => {
    expect(toolsFor({}).map((t) => t.name)).toEqual(["read_node"]);
    expect(toolsFor({ sources: [source] }).map((t) => t.name)).toEqual([
      "read_node",
      "search_sources",
    ]);
  });

  it("runs read_node and search_sources and reports what was read", async () => {
    const req = {
      graph,
      sources: [source],
      searchSources: async (q: string) => searchPassages([source], q),
    };
    expect(await runTool(req, "read_node", { id: "src_a-p2" })).toMatchObject({
      ok: true,
      read: ["src_a-p2"],
    });
    expect(await runTool(req, "read_node", { id: 3 })).toMatchObject({
      ok: false,
    });
    const hit = await runTool(req, "search_sources", {
      query: "inverters years",
    });
    expect(hit.read[0]).toBe("src_a-p3");
    expect(hit.text).toContain("Inverters last");
    expect(await runTool(req, "search_sources", { query: " " })).toMatchObject({
      ok: false,
    });
    expect(await runTool(req, "nope", {})).toMatchObject({ ok: false });
  });
});

describe("meaning search", () => {
  it("ranks by cosine similarity and skips vectors of another size", () => {
    expect(cosineRank(source.passages, [0, 1])).toEqual([
      "src_a-p2",
      "src_a-p3",
      "src_a-p1",
    ]);
    expect(cosineRank([{ id: "x", vector: [1, 2, 3] }], [0, 1])).toEqual([]);
  });

  it("fuses meaning rankings so a passage with no shared words can win", () => {
    const opts = { maxSourceTokens: 30 };
    const keyword = buildSourceContext(graph, "leaf", [source], "", opts);
    const meaning = buildSourceContext(graph, "leaf", [source], "", {
      ...opts,
      semanticRankings: [["src_a-p2"], ["src_a-p2"], []],
    });
    expect(keyword.semantic).toBe(false);
    expect(meaning.semantic).toBe(true);
    expect(meaning.shownIds).toContain("src_a-p2");
    expect(meaning.focus).toContain("keyword and meaning match");
  });

  it("embeds queries only when search runs, and only for matching vectors", async () => {
    const seen: GenerateRequest[] = [];
    const provider: Provider = {
      id: "anthropic",
      label: "fake",
      models: [],
      defaultModel: "m",
      unavailableReason: async () => null,
      webSearch: async () => {
        throw new Error("unused");
      },
      transcribe: async () => ({
        text: "",
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      }),
      generate: async (req) => {
        seen.push(req);
        return {
          output: { children: [] },
          nodesRead: [],
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
          },
        };
      },
    };
    const req = {
      graph,
      targetId: "leaf",
      provider: "anthropic" as const,
      model: "m",
      mode: "breakdown" as const,
      sources: [source],
    };

    const calls: string[][] = [];
    await expandNode(provider, req, {}, fakeEmbedder(calls)).catch(() => {});
    expect(calls).toEqual([]); // fits whole: no search, no embedding call

    await expandNode(
      provider,
      req,
      { maxSourceTokens: 30 },
      fakeEmbedder(calls),
    ).catch(() => {});
    expect(calls).toHaveLength(1);
    expect(calls[0]).toHaveLength(3);
    expect(seen.at(-1)!.prompt).toContain('<passage id="src_a-p2"');

    const other = { ...fakeEmbedder(calls), model: "other@2" };
    await expandNode(provider, req, { maxSourceTokens: 30 }, other).catch(
      () => {},
    );
    expect(calls).toHaveLength(1);

    // search_sources goes through the embedder too.
    const hits = await seen.at(-2)!.searchSources!("dark months");
    expect(hits.ids[0]).toBe("src_a-p2");
  });

  it("calls OpenAI and Gemini embeddings in their own formats", async () => {
    const openaiCalls: unknown[] = [];
    const oa = openaiEmbedder({
      embeddings: {
        create: async (p: unknown) => {
          openaiCalls.push(p);
          return {
            data: [
              { index: 1, embedding: [2] },
              { index: 0, embedding: [1] },
            ],
          };
        },
      },
    } as unknown as Pick<OpenAI, "embeddings">);
    expect(await oa.embed(["a", "b"], "document")).toEqual([[1], [2]]);
    expect(openaiCalls[0]).toMatchObject({
      dimensions: 512,
      input: ["a", "b"],
    });
    expect(oa.model).toBe("openai:text-embedding-3-small@512");

    const geminiCalls: Array<{ contents: string[] }> = [];
    const gm = geminiEmbedder({
      models: {
        embedContent: async (p: { contents: string[] }) => {
          geminiCalls.push(p);
          return { embeddings: p.contents.map(() => ({ values: [0.5] })) };
        },
      },
    } as unknown as Pick<GoogleGenAI, "models">);
    await gm.embed(["q"], "query");
    await gm.embed(["d"], "document");
    expect(geminiCalls[0]!.contents[0]).toBe("task: search result | query: q");
    expect(geminiCalls[1]!.contents[0]).toBe("title: none | text: d");
  });
});

describe("pinned quotes", () => {
  it("rides along to descendants, even when no source is attached", () => {
    expect(pinnedQuotes(graph, "leaf")).toEqual([
      { passageId: "src_a-p1", quote: "2.80 dollars per watt", pinned: true },
    ]);
    const ctx = buildSourceContext(graph, "leaf", []);
    expect(ctx.mode).toBe("none");
    expect(ctx.pinned).toContain('"2.80 dollars per watt" [src_a-p1]');
  });
});

describe("providers with sources", () => {
  const child = {
    title: "C",
    body: "b",
    summary: "s",
    kind: "idea",
    citations: [],
  };
  const request = (): GenerateRequest => ({
    model: "m",
    system: "sys",
    stablePrefix: "P",
    prompt: "Q",
    schema: CHILDREN_JSON_SCHEMA,
    schemaName: "children",
    graph,
    sources: [source],
    searchSources: async (q) => searchPassages([source], q),
    maxToolRounds: 3,
  });

  it("anthropic offers and serves search_sources", async () => {
    const calls: Anthropic.MessageCreateParams[] = [];
    const usage = { input_tokens: 1, output_tokens: 1 };
    const responses = [
      {
        stop_reason: "tool_use",
        content: [
          {
            type: "tool_use",
            id: "t1",
            name: "search_sources",
            input: { query: "inverters" },
          },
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
          calls.push(structuredClone(p));
          return responses.shift();
        },
      },
    } as unknown as Anthropic;
    const res = await anthropicProvider(() => client).generate(request());
    expect(calls[0]!.tools!.map((t) => (t as Anthropic.Tool).name)).toEqual([
      "read_node",
      "search_sources",
    ]);
    expect(res.nodesRead).toEqual(["src_a-p3"]);
    const result = (
      calls[1]!.messages.at(-1)!.content as Anthropic.ToolResultBlockParam[]
    )[0]!;
    expect(result.content).toContain("Inverters last");
  });

  it("transcribes a page with each API provider", async () => {
    const oa = openaiProvider(
      () =>
        ({
          responses: {
            create: async (p: {
              input: Array<{
                content: Array<{ type: string; image_url?: string }>;
              }>;
            }) => {
              expect(p.input[0]!.content[1]!.image_url).toBe(
                "data:image/png;base64,QUJD",
              );
              return {
                output_text: " page text \n",
                usage: { input_tokens: 5, output_tokens: 2 },
              };
            },
          },
        }) as unknown as OpenAI,
    );
    expect((await oa.transcribe({ model: "m", pngBase64: "QUJD" })).text).toBe(
      "page text",
    );

    const an = anthropicProvider(
      () =>
        ({
          messages: {
            create: async (p: {
              messages: Array<{
                content: Array<{ type: string; source?: { data: string } }>;
              }>;
            }) => {
              expect(p.messages[0]!.content[0]!.source!.data).toBe("QUJD");
              return {
                content: [{ type: "text", text: "claude text" }],
                usage: { input_tokens: 1, output_tokens: 1 },
              };
            },
          },
        }) as unknown as Anthropic,
    );
    expect((await an.transcribe({ model: "m", pngBase64: "QUJD" })).text).toBe(
      "claude text",
    );

    const gm = geminiProvider(
      () =>
        ({
          models: {
            generateContent: async (p: {
              contents: Array<{
                parts: Array<{ inlineData?: { data: string } }>;
              }>;
            }) => {
              expect(p.contents[0]!.parts[0]!.inlineData!.data).toBe("QUJD");
              return { text: "gemini text", usageMetadata: {} };
            },
          },
        }) as unknown as GoogleGenAI,
    );
    expect((await gm.transcribe({ model: "m", pngBase64: "QUJD" })).text).toBe(
      "gemini text",
    );
  });

  it("claude code gets Grep and passage files when sources are attached, and reads page images", async () => {
    const seen: string[][] = [];
    const run: RunClaude = async (args, { cwd }) => {
      seen.push(args);
      const { readdirSync } = await import("node:fs");
      const files = readdirSync(cwd, { recursive: true }).map(String);
      const isOcr = files.includes("page.png");
      if (!isOcr) expect(files).toContain("nodes/src_a-p2.md");
      return {
        stdout: JSON.stringify({
          type: "result",
          structured_output: isOcr
            ? { text: "scan text" }
            : { children: [child] },
          usage: {},
        }),
        stderr: "",
        code: 0,
      };
    };
    const cc = claudeCodeProvider(run);
    await cc.generate(request());
    const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];
    expect(flag(seen[0]!, "--tools")).toBe("Read,Grep");
    expect((await cc.transcribe({ model: "m", pngBase64: "QUJD" })).text).toBe(
      "scan text",
    );
    expect(flag(seen[1]!, "--tools")).toBe("Read");
  });
});
