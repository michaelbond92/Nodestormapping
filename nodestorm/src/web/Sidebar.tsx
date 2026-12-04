import { useMemo, useState } from "react";
import { buildTieredContext, type Tier } from "../shared/context.ts";
import type { ExpandMode, NodeKind } from "../shared/types.ts";
import { toGraph, useMap } from "./store.ts";
import { useExpand } from "./useExpand.ts";

const KINDS: NodeKind[] = ["idea", "question", "goal", "constraint", "decision", "note"];

const TIER_LABELS: Record<Tier, string> = {
  root: "Root, full text",
  pinned: "Pinned, full text",
  near: "Recent, full text",
  summary: "Summary only",
  outline: "Title only",
  omitted: "Left out (readable on demand)",
};

export function Sidebar() {
  const nodes = useMap((s) => s.nodes);
  const selected = nodes.filter((n) => n.selected);
  const selectedId = selected.length === 1 ? selected[0]!.id : null;
  const edges = useMap((s) => s.edges);
  const updateItem = useMap((s) => s.updateItem);
  const busyIds = useMap((s) => s.busyIds);
  const busy = selectedId ? busyIds.includes(selectedId) : false;
  const expand = useExpand();
  const [mode, setMode] = useState<ExpandMode>("breakdown");
  const [instruction, setInstruction] = useState("");
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(null);

  const item = nodes.find((n) => n.id === selectedId)?.data.item;

  const context = useMemo(() => {
    if (!selectedId || !item) return null;
    const graph = toGraph(nodes, edges);
    const ctx = buildTieredContext(graph, selectedId);
    const titles = new Map(graph.nodes.map((n) => [n.id, n.title]));
    const counts = Object.entries(ctx.tiers).reduce<Partial<Record<Tier, string[]>>>((acc, [id, tier]) => {
      (acc[tier] ??= []).push(titles.get(id) ?? id);
      return acc;
    }, {});
    return { tokens: ctx.estimatedTokens, counts };
  }, [selectedId, item, nodes, edges]);

  if (!item || !selectedId) {
    return (
      <aside className="sidebar">
        <h2>Nodestorm</h2>
        <p className="muted">Select a node to edit it and expand it with AI. Start with “New topic” if the canvas is empty.</p>
        <p className="muted">Drag from a node's bottom handle to another node to link them.</p>
      </aside>
    );
  }

  const run = async () => {
    setStatus(null);
    const outcome = await expand(selectedId, mode, instruction);
    setStatus(outcome);
    if (outcome.ok) setInstruction("");
  };

  return (
    <aside className="sidebar">
      <label>
        Title
        <input value={item.title} onChange={(e) => updateItem(item.id, { title: e.target.value })} />
      </label>
      <label>
        Notes
        <textarea rows={8} value={item.body} onChange={(e) => updateItem(item.id, { body: e.target.value })} />
      </label>
      <div className="row">
        <label>
          Kind
          <select value={item.kind} onChange={(e) => updateItem(item.id, { kind: e.target.value as NodeKind })}>
            {KINDS.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label className="check">
          <input type="checkbox" checked={item.pinned} onChange={(e) => updateItem(item.id, { pinned: e.target.checked })} />
          Pin as a fact
        </label>
      </div>

      <h3>Expand with AI</h3>
      <div className="row">
        <select value={mode} onChange={(e) => setMode(e.target.value as ExpandMode)}>
          <option value="breakdown">Break down</option>
          <option value="generative">New ideas</option>
        </select>
        <button className="primary" disabled={busy} onClick={run}>
          {busy ? "Thinking…" : "Expand"}
        </button>
      </div>
      <input placeholder="Optional steer, e.g. focus on cost" value={instruction} onChange={(e) => setInstruction(e.target.value)} />
      {status && <p className={status.ok ? "ok" : "error"}>{status.message}</p>}

      {context && (
        <>
          <h3>What the AI will see</h3>
          <p className="muted">About {context.tokens.toLocaleString()} tokens of branch context.</p>
          <ul className="tiers">
            {(Object.keys(TIER_LABELS) as Tier[])
              .filter((t) => context.counts[t]?.length)
              .map((t) => (
                <li key={t}>
                  <strong>{TIER_LABELS[t]}:</strong> {context.counts[t]!.join(", ")}
                </li>
              ))}
          </ul>
        </>
      )}
    </aside>
  );
}
