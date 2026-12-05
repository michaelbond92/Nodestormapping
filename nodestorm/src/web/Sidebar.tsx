import { useMemo, useState } from "react";
import { buildTieredContext, type Tier } from "../shared/context.ts";
import { buildSourceContext, scopedSources } from "../shared/sources.ts";
import type { ExpandMode, NodeKind } from "../shared/types.ts";
import { useModelChoice } from "./providers.ts";
import { AudioPanel } from "./AudioPanel.tsx";
import { AskFirst, ResearchPanel, StormPanel } from "./FeaturePanels.tsx";
import { CitationsPanel, SourcesPanel } from "./SourcesPanel.tsx";
import { toGraph, useMap } from "./store.ts";
import { useExpand } from "./useExpand.ts";

const KINDS: NodeKind[] = [
  "idea",
  "question",
  "goal",
  "constraint",
  "decision",
  "note",
];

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
  const library = useMap((s) => s.sources);
  const updateItem = useMap((s) => s.updateItem);
  const busyIds = useMap((s) => s.busyIds);
  const busy = selectedId ? busyIds.includes(selectedId) : false;
  const expand = useExpand();
  const {
    providers,
    choice,
    setChoice,
    error: providerError,
  } = useModelChoice();
  const [mode, setMode] = useState<ExpandMode>("breakdown");
  const [instruction, setInstruction] = useState("");
  const [sourceOnly, setSourceOnly] = useState(false);
  const [status, setStatus] = useState<{ ok: boolean; message: string } | null>(
    null,
  );

  const item = nodes.find((n) => n.id === selectedId)?.data.item;

  const context = useMemo(() => {
    if (!selectedId || !item) return null;
    const graph = toGraph(nodes, edges);
    const ctx = buildTieredContext(graph, selectedId);
    const src = buildSourceContext(
      graph,
      selectedId,
      scopedSources(graph, selectedId, library),
      instruction,
    );
    const titles = new Map(graph.nodes.map((n) => [n.id, n.title]));
    const counts = Object.entries(ctx.tiers).reduce<
      Partial<Record<Tier, string[]>>
    >((acc, [id, tier]) => {
      (acc[tier] ??= []).push(titles.get(id) ?? id);
      return acc;
    }, {});
    return { tokens: ctx.estimatedTokens, counts, src };
  }, [selectedId, item, nodes, edges, library, instruction]);
  const hasSources = !!context && context.src.mode !== "none";

  if (!item || !selectedId) {
    return (
      <aside className="sidebar">
        <h2>Nodestorm</h2>
        <p className="muted">
          Select a node to edit it and expand it with AI. Start with “New topic”
          if the canvas is empty.
        </p>
        <p className="muted">
          Drag from a node's bottom handle to another node to link them.
        </p>
      </aside>
    );
  }

  const run = async () => {
    if (!choice) return;
    setStatus(null);
    const outcome = await expand(
      selectedId,
      choice,
      mode,
      instruction,
      hasSources && sourceOnly,
    );
    setStatus(outcome);
    if (outcome.ok) setInstruction("");
  };

  return (
    <aside className="sidebar">
      <label>
        Title
        <input
          value={item.title}
          onChange={(e) => updateItem(item.id, { title: e.target.value })}
        />
      </label>
      <label>
        Notes
        <textarea
          rows={8}
          value={item.body}
          onChange={(e) => updateItem(item.id, { body: e.target.value })}
        />
      </label>
      <div className="row">
        <label>
          Kind
          <select
            value={item.kind}
            onChange={(e) =>
              updateItem(item.id, { kind: e.target.value as NodeKind })
            }
          >
            {KINDS.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={item.pinned}
            onChange={(e) => updateItem(item.id, { pinned: e.target.checked })}
          />
          Pin as a fact
        </label>
      </div>

      {item.citations?.length ? (
        <CitationsPanel nodeId={item.id} citations={item.citations} />
      ) : null}

      <SourcesPanel item={item} choice={choice} providers={providers} />

      <h3>Expand with AI</h3>
      {providerError && <p className="error">{providerError}</p>}
      {providers && (
        <div className="row">
          <select
            aria-label="AI provider"
            value={choice?.provider ?? ""}
            onChange={(e) => {
              const p = providers.find((x) => x.id === e.target.value);
              if (p) setChoice({ provider: p.id, model: p.defaultModel });
            }}
          >
            {!choice && <option value="">Set up a provider</option>}
            {providers.map((p) => (
              <option
                key={p.id}
                value={p.id}
                disabled={!!p.unavailableReason}
                title={p.unavailableReason ?? ""}
              >
                {p.label}
                {p.unavailableReason ? " (not set up)" : ""}
              </option>
            ))}
          </select>
          <select
            aria-label="Model"
            value={choice?.model ?? ""}
            disabled={!choice}
            onChange={(e) =>
              choice &&
              setChoice({ provider: choice.provider, model: e.target.value })
            }
          >
            {providers
              .find((p) => p.id === choice?.provider)
              ?.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
          </select>
        </div>
      )}
      {providers && !choice && (
        <p className="muted">
          No provider is set up yet. Log in to Claude Code, or add keys to
          nodestorm/.env.local.
        </p>
      )}
      <div className="row">
        <select
          value={mode}
          onChange={(e) => setMode(e.target.value as ExpandMode)}
        >
          <option value="breakdown">Break down</option>
          <option value="generative">New ideas</option>
        </select>
        <button className="primary" disabled={busy || !choice} onClick={run}>
          {busy ? "Thinking…" : "Expand"}
        </button>
      </div>
      <input
        placeholder="Optional steer, e.g. focus on cost"
        value={instruction}
        onChange={(e) => setInstruction(e.target.value)}
      />
      {choice && (
        <AskFirst
          key={selectedId}
          nodeId={selectedId}
          choice={choice}
          mode={mode}
          instruction={instruction}
          expand={(targetId) =>
            expand(
              targetId,
              choice,
              mode,
              instruction,
              hasSources && sourceOnly,
            )
          }
          onDone={(outcome) => {
            setStatus(outcome);
            if (outcome.ok) setInstruction("");
          }}
        />
      )}
      {hasSources && (
        <label className="check">
          <input
            type="checkbox"
            checked={sourceOnly}
            onChange={(e) => setSourceOnly(e.target.checked)}
          />
          Answer only from sources
        </label>
      )}
      {status && <p className={status.ok ? "ok" : "error"}>{status.message}</p>}

      {context && (
        <>
          <h3>What the AI will see</h3>
          <p className="muted">
            About {context.tokens.toLocaleString()} tokens of branch context
            {hasSources
              ? `, plus about ${context.src.estimatedTokens.toLocaleString()} of sources`
              : ""}
            .
          </p>
          {context.src.pinned && (
            <p className="muted">
              Pinned quotes from this branch are included.
            </p>
          )}
          {context.src.mode === "whole" && (
            <p className="muted">
              Sources: all {context.src.totalPassages} passages, in full.
            </p>
          )}
          {context.src.mode === "retrieved" && (
            <p className="muted">
              Sources: about the best {context.src.shownIds.length} of{" "}
              {context.src.totalPassages} passages by keyword match (plus
              meaning match for indexed sources when you expand). The model can
              search for the rest.
            </p>
          )}
          <ul className="tiers">
            {(Object.keys(TIER_LABELS) as Tier[])
              .filter((t) => context.counts[t]?.length)
              .map((t) => (
                <li key={t}>
                  <strong>{TIER_LABELS[t]}:</strong>{" "}
                  {context.counts[t]!.join(", ")}
                </li>
              ))}
          </ul>
        </>
      )}
      {choice && providers && (
        <details>
          <summary>Storm: let several models debate this</summary>
          <StormPanel
            key={selectedId}
            nodeId={selectedId}
            providers={providers}
            choice={choice}
          />
        </details>
      )}
      {choice && (
        <details>
          <summary>Research this on the web</summary>
          <ResearchPanel key={selectedId} nodeId={selectedId} choice={choice} />
        </details>
      )}
      <AudioPanel nodeId={item.id} choice={choice} />
    </aside>
  );
}
