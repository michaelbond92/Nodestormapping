import { describe, expect, it } from "vitest";
import { makeCase } from "../eval/trees.ts";
import {
  buildFullChainContext,
  buildTieredContext,
  collectAncestors,
  readNode,
} from "../src/shared/context.ts";
import type { MapGraph, MapNode } from "../src/shared/types.ts";

const node = (id: string, extra: Partial<MapNode> = {}): MapNode => ({
  id,
  title: `Title ${id}`,
  body: `Body of ${id}. Secret detail ${id}-XYZ.`,
  summary: `Summary of ${id}.`,
  kind: "idea",
  pinned: false,
  createdAt: Number(id.slice(1)),
  ...extra,
});

/** n0 -> n1 -> ... -> n{len-1}; target is the last node. */
function chain(
  len: number,
  overrides: Record<string, Partial<MapNode>> = {},
): MapGraph {
  const nodes = Array.from({ length: len }, (_, i) =>
    node(`n${i}`, overrides[`n${i}`]),
  );
  const edges = nodes
    .slice(1)
    .map((n, i) => ({ id: `e${i}`, source: `n${i}`, target: n.id }));
  return { nodes, edges };
}

describe("collectAncestors", () => {
  it("orders root first with shortest distances", () => {
    const anc = collectAncestors(chain(5), "n4");
    expect(anc.map((a) => [a.node.id, a.depth])).toEqual([
      ["n0", 4],
      ["n1", 3],
      ["n2", 2],
      ["n3", 1],
    ]);
  });

  it("handles merges and cycles", () => {
    const g = chain(4);
    g.edges.push({ id: "x1", source: "n0", target: "n3" }); // shortcut: n0 is now 1 hop from n3
    g.edges.push({ id: "x2", source: "n3", target: "n1" }); // cycle back up
    const anc = collectAncestors(g, "n3");
    expect(Object.fromEntries(anc.map((a) => [a.node.id, a.depth]))).toEqual({
      n0: 1,
      n1: 2,
      n2: 1,
    });
  });
});

describe("buildTieredContext", () => {
  it("puts the root in full, far ancestors as summaries, near ancestors in full", () => {
    const ctx = buildTieredContext(chain(10), "n9", {
      nearDepth: 3,
      maxTokens: 100_000,
    });
    expect(ctx.tiers).toMatchObject({
      n0: "root",
      n1: "summary",
      n5: "summary",
      n6: "near",
      n7: "near",
      n8: "near",
    });
    expect(ctx.stablePrefix).toContain("n0-XYZ");
    expect(ctx.stablePrefix).toContain("[n3] Title n3: Summary of n3.");
    expect(ctx.stablePrefix).not.toContain("n3-XYZ");
    expect(ctx.focus).toContain("n6-XYZ");
    expect(ctx.focus).toContain("n9-XYZ");
    // Oldest first in each section.
    expect(ctx.stablePrefix.indexOf("[n1]")).toBeLessThan(
      ctx.stablePrefix.indexOf("[n2]"),
    );
    expect(ctx.focus.indexOf("n6-XYZ")).toBeLessThan(
      ctx.focus.indexOf("n8-XYZ"),
    );
  });

  it("passes pinned ancestors verbatim at any depth", () => {
    const ctx = buildTieredContext(
      chain(30, { n4: { pinned: true, kind: "constraint" } }),
      "n29",
      { maxTokens: 100_000 },
    );
    expect(ctx.tiers.n4).toBe("pinned");
    expect(ctx.focus).toContain("n4-XYZ");
  });

  it("keeps the stable prefix identical for siblings", () => {
    const g = chain(12);
    g.nodes.push(node("n99"));
    g.edges.push({ id: "s", source: "n10", target: "n99" });
    const a = buildTieredContext(g, "n11");
    const b = buildTieredContext(g, "n99");
    expect(a.stablePrefix).toBe(b.stablePrefix);
  });

  it("trims oldest summaries first and never drops root, parent, pinned or target", () => {
    const long = "word ".repeat(400);
    const overrides: Record<string, Partial<MapNode>> = {};
    for (let i = 0; i < 60; i++)
      overrides[`n${i}`] = { summary: `Summary ${i} ${"pad ".repeat(30)}` };
    overrides.n10 = { pinned: true, body: `Pinned body ${long}` };
    const ctx = buildTieredContext(chain(60, overrides), "n59", {
      nearDepth: 3,
      maxTokens: 800,
    });

    expect(ctx.tiers.n1).toBe("omitted"); // oldest goes first
    expect(ctx.tiers.n0).toBe("root");
    expect(ctx.tiers.n10).toBe("pinned");
    expect(ctx.tiers.n58).toBe("near");
    expect(ctx.focus).toContain("n59-XYZ");
    // Omitted ids stay listed so the model can still read them.
    expect(ctx.stablePrefix).toContain("n1,");
    expect(ctx.estimatedTokens).toBeLessThanOrEqual(800);
    expect(ctx.tiers.n55).not.toBe("omitted"); // newest far ancestors survive longest
  });

  it("flags overBudget when untrimmable parts exceed the cap", () => {
    const ctx = buildTieredContext(
      chain(3, { n2: { body: "x".repeat(10_000) } }),
      "n2",
      { maxTokens: 500 },
    );
    expect(ctx.overBudget).toBe(true);
  });

  it("stays flat as depth grows while full chain grows linearly", () => {
    const sizes = [10, 40, 80].map((depth) => {
      const c = makeCase({ depth, plantedDepth: 2, pinned: false, seed: 7 });
      return {
        full: buildFullChainContext(c.graph, c.targetId).estimatedTokens,
        tiered: buildTieredContext(c.graph, c.targetId, { maxTokens: 4000 })
          .estimatedTokens,
      };
    });
    expect(sizes[2]!.full).toBeGreaterThan(sizes[0]!.full * 5);
    expect(sizes[2]!.tiered).toBeLessThanOrEqual(4000);
    expect(sizes[2]!.tiered).toBeLessThan(sizes[2]!.full / 3);
  });

  it("reads any node in full", () => {
    expect(readNode(chain(3), "n1")).toContain("n1-XYZ");
    expect(readNode(chain(3), "nope")).toBeNull();
  });
});
