import type { Edge, EdgeChangeset, Node, NodeChangeset } from "@xyflow/react";
import { create } from "zustand";
import { deriveSummary } from "../shared/summary.ts";
import type {
  GeneratedChild,
  MapGraph,
  MapNode,
  NodeKind,
  Source,
} from "../shared/types.ts";

/** React Flow node carrying one map node. Position, size and selection live on the RF node. */
export type FlowNode = Node<{ item: MapNode }, "mapNode">;
export type FlowEdge = Edge;

interface MapState {
  nodes: FlowNode[];
  edges: FlowEdge[];
  /** Source library for this map. Nodes attach sources by id. */
  sources: Source[];
  busyIds: string[];
  onNodesChange: (changes: NodeChangeset<FlowNode>) => void;
  onEdgesChange: (changes: EdgeChangeset<FlowEdge>) => void;
  connect: (source: string, target: string) => void;
  addRoot: (title: string) => string;
  updateItem: (
    id: string,
    patch: Partial<Pick<MapNode, "title" | "body" | "kind" | "pinned">>,
  ) => void;
  addSource: (source: Source, attachTo?: string) => void;
  removeSource: (sourceId: string) => void;
  replaceSource: (source: Source) => void;
  togglePin: (nodeId: string, citationIndex: number) => void;
  setAttached: (nodeId: string, sourceId: string, attached: boolean) => void;
  addChildren: (parentId: string, children: GeneratedChild[]) => string[];
  setPositions: (positions: Record<string, { x: number; y: number }>) => void;
  setBusy: (id: string, busy: boolean) => void;
  load: (graph: SavedMap) => void;
  clear: () => void;
}

export interface SavedMap {
  version: 1;
  nodes: Array<MapNode & { x: number; y: number }>;
  edges: Array<{ id: string; source: string; target: string }>;
  /** Added in Phase 2; older saved maps have none. */
  sources?: Source[];
}

let counter = 0;
export const newId = (prefix: string) =>
  `${prefix}_${Date.now().toString(36)}${(counter++).toString(36)}`;

export function toGraph(nodes: FlowNode[], edges: FlowEdge[]): MapGraph {
  return {
    nodes: nodes.map((n) => n.data.item),
    edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
  };
}

export function toSaved(
  nodes: FlowNode[],
  edges: FlowEdge[],
  sources: Source[] = [],
): SavedMap {
  return {
    version: 1,
    sources,
    nodes: nodes.map((n) => ({
      ...n.data.item,
      x: n.position.x,
      y: n.position.y,
    })),
    edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target })),
  };
}

function makeItem(
  title: string,
  body: string,
  kind: NodeKind,
  summary?: string,
): MapNode {
  return {
    id: newId("n"),
    title,
    body,
    kind,
    summary: summary?.trim() || deriveSummary({ title, body }),
    pinned: kind === "goal" || kind === "constraint" || kind === "decision",
    createdAt: Date.now(),
  };
}

const flowNode = (item: MapNode, x: number, y: number): FlowNode => ({
  id: item.id,
  type: "mapNode",
  position: { x, y },
  data: { item },
});

const flowEdge = (source: string, target: string): FlowEdge => ({
  id: newId("e"),
  source,
  target,
});

export const useMap = create<MapState>((set, get) => ({
  nodes: [],
  edges: [],
  sources: [],
  busyIds: [],

  onNodesChange: (changes) => {
    const removed = new Set(changes.getByType("remove").map((c) => c.id));
    set((s) => ({
      nodes: changes.applyTo(s.nodes),
      edges: removed.size
        ? s.edges.filter(
            (e) => !removed.has(e.source) && !removed.has(e.target),
          )
        : s.edges,
    }));
  },

  onEdgesChange: (changes) => set((s) => ({ edges: changes.applyTo(s.edges) })),

  connect: (source, target) => {
    if (source === target) return;
    if (get().edges.some((e) => e.source === source && e.target === target))
      return;
    set((s) => ({ edges: [...s.edges, flowEdge(source, target)] }));
  },

  addRoot: (title) => {
    const item = makeItem(title, "", "goal");
    item.pinned = false; // the root is always sent in full anyway
    const offset = get().nodes.filter(
      (n) => !get().edges.some((e) => e.target === n.id),
    ).length;
    set((s) => ({
      nodes: [
        ...s.nodes.map((n) => ({ ...n, selected: false })),
        { ...flowNode(item, offset * 420, 0), selected: true },
      ],
    }));
    return item.id;
  },

  updateItem: (id, patch) =>
    set((s) => ({
      nodes: s.nodes.map((n) => {
        if (n.id !== id) return n;
        const item = { ...n.data.item, ...patch };
        // Keep the hand-typed summary in step with edits.
        if (patch.title !== undefined || patch.body !== undefined)
          item.summary = deriveSummary(item);
        return { ...n, data: { item } };
      }),
    })),

  addSource: (source, attachTo) => {
    set((s) => ({ sources: [...s.sources, source] }));
    if (attachTo) get().setAttached(attachTo, source.id, true);
  },

  removeSource: (sourceId) =>
    set((s) => ({
      sources: s.sources.filter((x) => x.id !== sourceId),
      nodes: s.nodes.map((n) =>
        n.data.item.sourceIds?.includes(sourceId)
          ? {
              ...n,
              data: {
                item: {
                  ...n.data.item,
                  sourceIds: n.data.item.sourceIds.filter(
                    (id) => id !== sourceId,
                  ),
                },
              },
            }
          : n,
      ),
    })),

  replaceSource: (source) =>
    set((s) => ({
      sources: s.sources.map((x) => (x.id === source.id ? source : x)),
    })),

  togglePin: (nodeId, citationIndex) =>
    set((s) => ({
      nodes: s.nodes.map((n) => {
        if (n.id !== nodeId || !n.data.item.citations) return n;
        const citations = n.data.item.citations.map((c, i) =>
          i === citationIndex ? { ...c, pinned: !c.pinned } : c,
        );
        return { ...n, data: { item: { ...n.data.item, citations } } };
      }),
    })),

  setAttached: (nodeId, sourceId, attached) =>
    set((s) => ({
      nodes: s.nodes.map((n) => {
        if (n.id !== nodeId) return n;
        const current = n.data.item.sourceIds ?? [];
        const sourceIds = attached
          ? current.includes(sourceId)
            ? current
            : [...current, sourceId]
          : current.filter((id) => id !== sourceId);
        return { ...n, data: { item: { ...n.data.item, sourceIds } } };
      }),
    })),

  addChildren: (parentId, children) => {
    const parent = get().nodes.find((n) => n.id === parentId);
    const baseX = parent?.position.x ?? 0;
    const baseY = (parent?.position.y ?? 0) + 220;
    const created = children.map((c, i) =>
      flowNode(
        {
          ...makeItem(c.title, c.body, c.kind, c.summary),
          ...(c.citations.length ? { citations: c.citations } : {}),
        },
        baseX + (i - (children.length - 1) / 2) * 300,
        baseY,
      ),
    );
    set((s) => ({
      nodes: [...s.nodes, ...created],
      edges: [...s.edges, ...created.map((c) => flowEdge(parentId, c.id))],
    }));
    return created.map((c) => c.id);
  },

  setPositions: (positions) =>
    set((s) => ({
      nodes: s.nodes.map((n) =>
        positions[n.id] ? { ...n, position: positions[n.id]! } : n,
      ),
    })),

  setBusy: (id, busy) =>
    set((s) => ({
      busyIds: busy ? [...s.busyIds, id] : s.busyIds.filter((b) => b !== id),
    })),

  load: (saved) =>
    set({
      nodes: saved.nodes.map(({ x, y, ...item }) => flowNode(item, x, y)),
      edges: saved.edges.map((e) => ({ ...e })),
      sources: saved.sources ?? [],
    }),

  clear: () => set({ nodes: [], edges: [], sources: [] }),
}));
