import { describe, expect, it } from "vitest";
import { expandNode } from "../server/expand.ts";
import { fetchPage, htmlToText } from "../server/fetchUrl.ts";
import {
  readItem,
  type GenerateRequest,
  type Provider,
} from "../server/providers/types.ts";
import {
  bm25Rank,
  buildSourceContext,
  fuseRankings,
  scopedSources,
  splitIntoPassages,
  validateCitations,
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

const source = (id: string, title: string, texts: string[]): Source => ({
  id,
  title,
  origin: `${title}.txt`,
  kind: "text",
  addedAt: 0,
  passages: texts.map((text, i) => ({
    id: `${id}-p${i + 1}`,
    index: i + 1,
    text,
  })),
});

const solar = source("src_a", "Solar report", [
  "Rooftop solar panels cost about 2.80 dollars per watt installed in 2026.",
  "Battery storage adds roughly 12,000 dollars to a typical home system.",
  "Net metering rules differ by state and change the payback period.",
]);
const garden = source("src_b", "Garden guide", [
  "Tomatoes need six hours of direct sun and deep watering twice a week.",
]);

/** root -> mid -> leaf. Solar attached at the root, garden at the leaf. */
const graph: MapGraph = {
  nodes: [
    node("root", 0, { title: "Home energy plan", sourceIds: ["src_a"] }),
    node("mid", 1, {
      title: "Storage options",
      body: "Look at battery costs.",
    }),
    node("leaf", 2, { title: "Battery pricing", sourceIds: ["src_b"] }),
  ],
  edges: [
    { id: "e1", source: "root", target: "mid" },
    { id: "e2", source: "mid", target: "leaf" },
  ],
};

describe("splitIntoPassages", () => {
  it("keeps paragraphs together up to the target size and numbers passages", () => {
    const text = Array.from(
      { length: 6 },
      (_, i) => `Para ${i} ${"x".repeat(700)}.`,
    ).join("\n\n");
    const ps = splitIntoPassages("s1", text);
    expect(ps.map((p) => p.id)).toEqual(["s1-p1", "s1-p2", "s1-p3"]);
    expect(ps.every((p) => p.text.length <= 3000)).toBe(true);
    expect(ps[0]!.text).toContain("Para 0");
  });

  it("splits text with no paragraph breaks", () => {
    const ps = splitIntoPassages("s1", "word ".repeat(3000));
    expect(ps.length).toBeGreaterThanOrEqual(5);
    expect(ps.every((p) => p.text.length <= 3000)).toBe(true);
  });

  it("returns nothing for empty text", () => {
    expect(splitIntoPassages("s1", "  \n\n ")).toEqual([]);
  });
});

describe("keyword search", () => {
  it("ranks the passage that matches the query first", () => {
    expect(bm25Rank(solar.passages, "battery storage cost")[0]).toBe(
      "src_a-p2",
    );
    expect(bm25Rank(solar.passages, "the and of")).toEqual([]);
  });

  it("fuses rankings, favouring the weighted list", () => {
    expect(fuseRankings([["a"], ["b"]], [2, 1])).toEqual(["a", "b"]);
    expect(fuseRankings([["a"], ["b"]], [1, 2])).toEqual(["b", "a"]);
    expect(
      fuseRankings([
        ["a", "b"],
        ["b", "c"],
      ])[0],
    ).toBe("b");
  });
});

describe("scope", () => {
  it("passes ancestor sources down and keeps root-side order", () => {
    expect(
      scopedSources(graph, "leaf", [garden, solar]).map((s) => s.id),
    ).toEqual(["src_a", "src_b"]);
    expect(
      scopedSources(graph, "mid", [garden, solar]).map((s) => s.id),
    ).toEqual(["src_a"]);
  });

  it("skips ids missing from the library", () => {
    expect(scopedSources(graph, "leaf", [garden])).toEqual([garden]);
  });
});

describe("buildSourceContext", () => {
  it("sends every passage in the stable prefix when they fit", () => {
    const ctx = buildSourceContext(graph, "leaf", [solar, garden]);
    expect(ctx.mode).toBe("whole");
    expect(ctx.focus).toBe("");
    expect(ctx.stable).toContain(
      '<passage id="src_a-p3" source="Solar report">',
    );
    expect(ctx.shownIds).toHaveLength(4);
  });

  it("retrieves the best matches when the sources are over budget", () => {
    const ctx = buildSourceContext(
      graph,
      "leaf",
      [solar, garden],
      "battery cost",
      {
        maxSourceTokens: 60,
      },
    );
    expect(ctx.mode).toBe("retrieved");
    expect(ctx.stable).toBe("");
    expect(ctx.shownIds[0]).toBe("src_a-p2");
    expect(ctx.shownIds.length).toBeLessThan(4);
    expect(ctx.focus).toContain("Solar report: src_a-p1 to src_a-p3");
  });

  it("falls back to opening passages when nothing matches", () => {
    const g: MapGraph = {
      nodes: [node("only", 0, { title: "Zzz", body: "" })],
      edges: [],
    };
    const ctx = buildSourceContext(g, "only", [solar, garden], "", {
      maxSourceTokens: 70,
    });
    expect(ctx.mode).toBe("retrieved");
    expect(ctx.shownIds).toEqual(["src_a-p1", "src_b-p1"]);
  });

  it("is empty with no sources", () => {
    expect(buildSourceContext(graph, "leaf", []).mode).toBe("none");
  });
});

describe("validateCitations", () => {
  it("keeps exact and loosely formatted quotes, drops unknown ids and invented quotes", () => {
    const { kept, dropped } = validateCitations(
      [
        { passageId: "src_a-p1", quote: "cost about 2.80 dollars per watt" },
        { passageId: "src_a-p2", quote: "BATTERY storage adds roughly 12,000" },
        { passageId: "src_a-p3", quote: "Net metering ... payback period" },
        { passageId: "src_a-p1", quote: "costs 1.50 dollars per watt" },
        { passageId: "src_z-p1", quote: "anything" },
        { passageId: "src_a-p1", quote: "  " },
        { passageId: "src_a-p1", quote: "cost about 2.80 dollars per watt" },
      ],
      [solar],
    );
    expect(kept.map((c) => c.passageId)).toEqual([
      "src_a-p1",
      "src_a-p2",
      "src_a-p3",
    ]);
    expect(dropped).toBe(3);
  });
});

describe("read_node serves passages", () => {
  it("returns a node first, then a passage, else null", () => {
    const req = { graph, sources: [solar] };
    expect(readItem(req, "mid")).toContain("Storage options");
    expect(readItem(req, "src_a-p2")).toContain("12,000 dollars");
    expect(readItem(req, "src_a-p9")).toBeNull();
  });
});

describe("expandNode with sources", () => {
  const fake = (
    output: unknown,
    seen: GenerateRequest[],
    read: string[] = [],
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
        nodesRead: read,
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
        },
      };
    },
  });

  const child = (citations: Array<{ passageId: string; quote: string }>) => ({
    title: "Battery cost",
    body: "About 12,000 dollars.",
    summary: "Batteries add about 12,000 dollars.",
    kind: "idea",
    citations,
  });

  it("puts whole sources in the cacheable prefix and filters citations", async () => {
    const seen: GenerateRequest[] = [];
    const res = await expandNode(
      fake(
        {
          children: [
            child([
              { passageId: "src_a-p2", quote: "adds roughly 12,000 dollars" },
              { passageId: "src_a-p2", quote: "adds roughly 9,000 dollars" },
            ]),
          ],
        },
        seen,
        ["mid", "src_a-p1"],
      ),
      {
        graph,
        targetId: "leaf",
        provider: "anthropic",
        model: "m",
        mode: "breakdown",
        sources: [solar, garden],
        sourceOnly: true,
      },
    );
    expect(seen[0]!.stablePrefix).toContain("## Sources (all passages)");
    expect(seen[0]!.prompt).toContain("Use only the sources");
    expect(seen[0]!.sources).toHaveLength(2);
    expect(res.sourceMode).toBe("whole");
    expect(res.children[0]!.citations).toEqual([
      { passageId: "src_a-p2", quote: "adds roughly 12,000 dollars" },
    ]);
    expect(res.citationsDropped).toBe(1);
    expect(res.nodesRead).toEqual(["mid"]);
    expect(res.passagesRead).toEqual(["src_a-p1"]);
  });

  it("puts retrieved passages in the prompt and ignores source-only without sources", async () => {
    const seen: GenerateRequest[] = [];
    await expandNode(
      fake({ children: [child([])] }, seen),
      {
        graph,
        targetId: "leaf",
        provider: "anthropic",
        model: "m",
        mode: "breakdown",
        instruction: "battery cost",
        sources: [solar, garden],
      },
      { maxSourceTokens: 60 },
    );
    expect(seen[0]!.stablePrefix).not.toContain("<passage");
    expect(seen[0]!.prompt).toContain('<passage id="src_a-p2"');

    const none: GenerateRequest[] = [];
    const res = await expandNode(fake({ children: [child([])] }, none), {
      graph,
      targetId: "leaf",
      provider: "anthropic",
      model: "m",
      mode: "breakdown",
      sourceOnly: true,
    });
    expect(none[0]!.prompt).not.toContain("Use only the sources");
    expect(res.sourceMode).toBe("none");
  });
});

describe("web pages", () => {
  it("reduces HTML to readable text with the title", () => {
    const { title, text } = htmlToText(
      `<html><head><title>Solar &amp; storage</title><style>p{}</style></head>
       <body><nav>Menu</nav><article><h1>Costs</h1><p>Panels cost &#36;2.80/W.</p>
       <script>alert(1)</script><p>Batteries&nbsp;add more.</p></article></body></html>`,
    );
    expect(title).toBe("Solar & storage");
    expect(text).toBe("Costs\n\nPanels cost $2.80/W.\n\nBatteries add more.");
  });

  it("refuses non-web links and PDFs", async () => {
    await expect(fetchPage("file:///etc/passwd")).rejects.toThrow("http");
    const pdf = async () =>
      new Response("x", { headers: { "content-type": "application/pdf" } });
    await expect(
      fetchPage("https://example.com/a.pdf", pdf as typeof fetch),
    ).rejects.toThrow("PDF");
  });
});
