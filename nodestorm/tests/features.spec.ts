import { describe, expect, it } from "vitest";
import { strictSchema } from "../server/ask.ts";
import {
  assistant,
  clarify,
  mapOutline,
  research,
  storm,
} from "../server/features.ts";
import type {
  GenerateRequest,
  Provider,
  WebSearchRequest,
} from "../server/providers/types.ts";
import { emptyUsage } from "../server/providers/types.ts";
import type { ResearchEvent, StormEvent } from "../src/shared/features.ts";
import type { MapGraph, MapNode } from "../src/shared/types.ts";
import { z } from "zod";

const node = (id: string, title: string): MapNode => ({
  id,
  title,
  body: `${title} body`,
  summary: `${title} summary`,
  kind: "idea",
  pinned: false,
  createdAt: 0,
});

const graph: MapGraph = {
  nodes: [
    node("root", "Open a bakery"),
    node("a", "Location"),
    node("b", "Menu"),
  ],
  edges: [
    { id: "e1", source: "root", target: "a" },
    { id: "e2", source: "root", target: "b" },
  ],
};

function fake(
  answer: (req: GenerateRequest) => unknown,
  web?: (req: WebSearchRequest) => {
    text: string;
    pages: { url: string; title: string }[];
  },
): Provider & { calls: GenerateRequest[] } {
  const calls: GenerateRequest[] = [];
  return {
    calls,
    id: "anthropic",
    label: "Fake",
    models: [],
    defaultModel: "m",
    unavailableReason: async () => null,
    transcribe: async () => {
      throw new Error("unused");
    },
    webSearch: async (req) => ({
      ...(web?.(req) ?? { text: "", pages: [] }),
      usage: emptyUsage(),
    }),
    generate: async (req) => {
      calls.push(req);
      return { output: answer(req), nodesRead: [], usage: emptyUsage() };
    },
  };
}

describe("strictSchema", () => {
  it("drops keywords strict modes reject and keeps every field required", () => {
    const s = strictSchema(
      z.object({ a: z.string().max(3), b: z.array(z.number().min(0)).min(1) }),
    );
    expect(JSON.stringify(s)).not.toMatch(
      /maxLength|minItems|minimum|\$schema/,
    );
    expect(s).toMatchObject({
      required: ["a", "b"],
      additionalProperties: false,
    });
  });
});

describe("clarify", () => {
  it("keeps 2 to 4 options and drops questions without real choices", async () => {
    const p = fake(() => ({
      questions: [
        {
          question: "Budget?",
          why: "Sets scale",
          options: ["<50k", "50-200k", ">200k", "unsure", "extra"],
        },
        { question: "Only one?", why: "x", options: ["yes"] },
      ],
    }));
    const out = await clarify(p, {
      graph,
      targetId: "a",
      provider: "anthropic",
      model: "m",
      mode: "breakdown",
    });
    expect(out.questions).toHaveLength(1);
    expect(out.questions[0]!.options).toHaveLength(4);
    expect(p.calls[0]!.prompt).toContain("break the selected node");
  });

  it("refuses a node that is gone", async () => {
    await expect(
      clarify(
        fake(() => ({})),
        {
          graph,
          targetId: "zz",
          provider: "anthropic",
          model: "m",
          mode: "breakdown",
        },
      ),
    ).rejects.toThrow(/no longer exists/);
  });
});

describe("assistant", () => {
  it("sends the map outline and drops proposals under unknown nodes", async () => {
    const p = fake(() => ({
      reply: "Try these.",
      proposals: [
        {
          parentId: "a",
          title: "Foot traffic",
          body: "Count it.",
          kind: "idea",
        },
        { parentId: "ghost", title: "Lost", body: "", kind: "idea" },
      ],
    }));
    const out = await assistant(p, {
      graph,
      selectedId: "a",
      provider: "anthropic",
      model: "m",
      messages: [{ role: "user", text: "What next?" }],
    });
    expect(out.proposals.map((x) => x.title)).toEqual(["Foot traffic"]);
    expect(p.calls[0]!.stablePrefix).toContain("[root]");
    expect(p.calls[0]!.prompt).toContain("Person: What next?");
  });

  it("outlines every tree", () => {
    const outline = mapOutline({
      nodes: [...graph.nodes, node("solo", "Loose note")],
      edges: graph.edges,
    });
    expect(outline.split("\n")).toHaveLength(4);
    expect(outline).toContain("  - [a]");
  });
});

describe("storm", () => {
  it("stops early on consensus and writes a report", async () => {
    const p = fake((req) => {
      if (req.schemaName === "position")
        return { position: "Go north", points: ["rent"] };
      if (req.schemaName === "consensus_check")
        return { consensus: true, agreements: ["north"], disagreements: [] };
      return { title: "Go north", body: "Both agree.", summary: "North wins." };
    });
    const events: StormEvent[] = [];
    await storm(
      () => p,
      {
        graph,
        targetId: "a",
        participants: [
          { provider: "anthropic", model: "x" },
          { provider: "openai", model: "y" },
        ],
        moderator: { provider: "anthropic", model: "x" },
        rounds: 3,
      },
      (e) => events.push(e),
    );
    expect(events.map((e) => e.type)).toEqual([
      "turn",
      "turn",
      "check",
      "report",
    ]);
    expect(events.at(-1)).toMatchObject({ report: { consensus: true } });
  });

  it("shows later rounds the earlier positions and survives one failed participant", async () => {
    let round = 0;
    const good = fake((req) => {
      if (req.schemaName === "position")
        return {
          position: `p${req.prompt.includes("Debate so far") ? 2 : 1}`,
          points: [],
        };
      if (req.schemaName === "consensus_check")
        return { consensus: ++round > 1, agreements: [], disagreements: [] };
      return { title: "t", body: "b", summary: "s" };
    });
    const bad = fake(() => {
      throw new Error("boom");
    });
    const events: StormEvent[] = [];
    await storm(
      (id) => (id === "openai" ? bad : good),
      {
        graph,
        targetId: "a",
        participants: [
          { provider: "anthropic", model: "x" },
          { provider: "openai", model: "y" },
        ],
        moderator: { provider: "anthropic", model: "x" },
        rounds: 2,
      },
      (e) => events.push(e),
    );
    const turns = events.flatMap((e) =>
      e.type === "turn" ? [e.turn.position] : [],
    );
    expect(turns).toEqual(["p1", "p2"]);
    expect(events.filter((e) => e.type === "error")).toHaveLength(2);
  });
});

describe("research", () => {
  it("plans, searches, and keeps only real, well-scored pages", async () => {
    const p = fake(
      (req) =>
        req.schemaName === "research_plan"
          ? { questions: ["Bakery margins in 2026", "Bakery foot traffic"] }
          : {
              title: "Margins",
              body: "Thin [a](https://a.org)",
              summary: "Thin margins.",
              quality: 140,
              qualityReason: "Good",
              sources: [
                {
                  url: "https://a.org",
                  score: 90,
                  reason: "Official",
                  kept: true,
                },
                {
                  url: "https://blog.biz",
                  score: 20,
                  reason: "Ad",
                  kept: true,
                },
                {
                  url: "https://made-up.com",
                  score: 99,
                  reason: "?",
                  kept: true,
                },
              ],
            },
      (req) => ({
        text: `found for ${req.question}`,
        pages: req.question.includes("margins")
          ? [{ url: "https://a.org", title: "A" }]
          : [
              { url: "https://blog.biz", title: "Blog" },
              { url: "https://c.net", title: "C" },
            ],
      }),
    );
    const events: ResearchEvent[] = [];
    const out = await research(
      p,
      { graph, targetId: "b", provider: "anthropic", model: "m" },
      (e) => events.push(e),
    );
    expect(out.quality).toBe(100);
    expect(out.sources.map((s) => [s.url, s.kept])).toEqual([
      ["https://a.org", true],
      ["https://blog.biz", false],
      ["https://c.net", false],
    ]);
    expect(events.filter((e) => e.type === "searched")).toHaveLength(2);
    expect(p.calls.at(-1)!.prompt).toContain(
      "found for Bakery margins in 2026",
    );
  });
});
