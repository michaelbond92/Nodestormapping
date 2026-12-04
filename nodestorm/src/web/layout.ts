import ELK from "elkjs/lib/elk.bundled.js";
import type { FlowEdge, FlowNode } from "./store.ts";

const elk = new ELK();

/** Tidy the canvas top-down with ELK's layered algorithm. Returns new positions by id. */
export async function tidyLayout(
  nodes: FlowNode[],
  edges: FlowEdge[],
): Promise<Record<string, { x: number; y: number }>> {
  const graph = await elk.layout({
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "DOWN",
      "elk.layered.spacing.nodeNodeBetweenLayers": "80",
      "elk.spacing.nodeNode": "40",
    },
    children: nodes.map((n) => ({
      id: n.id,
      width: n.measured?.width ?? 260,
      height: n.measured?.height ?? 120,
    })),
    edges: edges.map((e) => ({
      id: e.id,
      sources: [e.source],
      targets: [e.target],
    })),
  });
  return Object.fromEntries(
    (graph.children ?? []).map((c) => [c.id, { x: c.x ?? 0, y: c.y ?? 0 }]),
  );
}
