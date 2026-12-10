import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatTurn, ProposedNode } from "../shared/features.ts";
import { requestAssistant } from "./api.ts";
import { tidyLayout } from "./layout.ts";
import { useModelChoice } from "./providers.ts";
import { toGraph, useMap } from "./store.ts";

interface Entry extends ChatTurn {
  proposals?: Array<ProposedNode & { state: "open" | "added" | "skipped" }>;
}

const NEXT_STEPS =
  "Suggest the most useful next steps for this map: gaps, open questions to answer, and nodes worth adding.";

/** Ctrl+K (Cmd+K) chat about the map. Proposed nodes are added only when approved. */
export function Assistant({ onClose }: { onClose: () => void }) {
  const { choice, error: providerError } = useModelChoice();
  const [entries, setEntries] = useState<Entry[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const nodes = useMap((s) => s.nodes);
  const titles = useMemo(
    () => new Map(nodes.map((n) => [n.id, n.data.item.title])),
    [nodes],
  );

  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const send = async (message: string) => {
    if (!choice || !message.trim()) return;
    const history: Entry[] = [
      ...entries,
      { role: "user", text: message.trim() },
    ];
    setEntries(history);
    setText("");
    setBusy(true);
    setError(null);
    try {
      const { nodes, edges } = useMap.getState();
      const selected = nodes.filter((n) => n.selected);
      const res = await requestAssistant({
        provider: choice.provider,
        model: choice.model,
        graph: toGraph(nodes, edges),
        ...(selected.length === 1 ? { selectedId: selected[0]!.id } : {}),
        messages: history.map(({ role, text }) => ({ role, text })),
      });
      setEntries([
        ...history,
        {
          role: "assistant",
          text: res.reply,
          proposals: res.proposals.map((p) => ({ ...p, state: "open" })),
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const decide = async (entry: number, index: number, add: boolean) => {
    const p = entries[entry]?.proposals?.[index];
    if (!p || p.state !== "open") return;
    if (add) {
      const store = useMap.getState();
      if (!store.nodes.some((n) => n.id === p.parentId))
        return setError(
          "That node was deleted, so the proposal can't be added.",
        );
      store.addChildren(p.parentId, [
        {
          title: p.title,
          body: p.body,
          kind: p.kind,
          summary: "",
          citations: [],
        },
      ]);
      const { nodes, edges, setPositions } = useMap.getState();
      setPositions(await tidyLayout(nodes, edges));
    }
    setEntries((all) =>
      all.map((e, i) =>
        i !== entry
          ? e
          : {
              ...e,
              proposals: e.proposals!.map((x, j) =>
                j === index ? { ...x, state: add ? "added" : "skipped" } : x,
              ),
            },
      ),
    );
  };

  return (
    <div className="assistant-backdrop" onMouseDown={onClose}>
      <div
        className="assistant"
        role="dialog"
        aria-label="Map assistant"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="assistant-head">
          <strong>Ask about this map</strong>
          <button onClick={onClose} aria-label="Close">
            ×
          </button>
        </div>
        <div className="assistant-log">
          {entries.length === 0 && (
            <p className="muted">
              Ask anything about the map or the selected node. Proposed nodes
              wait for your approval.
            </p>
          )}
          {entries.map((e, i) => (
            <div key={i} className={`chat ${e.role}`}>
              <p>{e.text}</p>
              {e.proposals?.map((p, j) => (
                <div key={j} className="proposal">
                  <div>
                    <span className="kind">{p.kind}</span>{" "}
                    <strong>{p.title}</strong>{" "}
                    <span className="muted">
                      under “{titles.get(p.parentId) ?? "deleted node"}”
                    </span>
                  </div>
                  <p>{p.body}</p>
                  {p.state === "open" ? (
                    <div className="row">
                      <button
                        className="primary"
                        onClick={() => decide(i, j, true)}
                      >
                        Add
                      </button>
                      <button onClick={() => decide(i, j, false)}>Skip</button>
                    </div>
                  ) : (
                    <span className="muted">
                      {p.state === "added" ? "Added" : "Skipped"}
                    </span>
                  )}
                </div>
              ))}
            </div>
          ))}
          {busy && <p className="muted">Thinking…</p>}
          {(error ?? providerError) && (
            <p className="error">{error ?? providerError}</p>
          )}
        </div>
        <div className="assistant-input">
          <textarea
            ref={input}
            rows={2}
            placeholder={
              choice ? "Message (Enter to send)" : "Set up a provider first"
            }
            value={text}
            disabled={!choice}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!busy) void send(text);
              }
            }}
          />
          <div className="row">
            <button
              className="primary"
              disabled={busy || !choice}
              onClick={() => send(text)}
            >
              Send
            </button>
            <button disabled={busy || !choice} onClick={() => send(NEXT_STEPS)}>
              Suggest next steps
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
