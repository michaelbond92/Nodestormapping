import { useMemo, useRef, useState } from "react";
import { collectAncestors } from "../shared/context.ts";
import type { Citation, MapNode } from "../shared/types.ts";
import { sourceFromFile, sourceFromUrl } from "./sourceImport.ts";
import { toGraph, useMap } from "./store.ts";

/** Attach sources to the selected node, add new ones, and see which ones its ancestors pass down. */
export function SourcesPanel({ item }: { item: MapNode }) {
  const nodes = useMap((s) => s.nodes);
  const edges = useMap((s) => s.edges);
  const sources = useMap((s) => s.sources);
  const addSource = useMap((s) => s.addSource);
  const removeSource = useMap((s) => s.removeSource);
  const setAttached = useMap((s) => s.setAttached);
  const [url, setUrl] = useState("");
  const [adding, setAdding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  // Which ancestor passes each inherited source down.
  const inherited = useMemo(() => {
    const out = new Map<string, string>();
    const graph = toGraph(nodes, edges);
    for (const a of collectAncestors(graph, item.id))
      for (const id of a.node.sourceIds ?? [])
        if (!out.has(id)) out.set(id, a.node.title || "an earlier node");
    return out;
  }, [nodes, edges, item.id]);

  const add = async (make: () => Promise<Parameters<typeof addSource>[0]>) => {
    setAdding(true);
    setError(null);
    try {
      addSource(await make(), item.id);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    } finally {
      setAdding(false);
    }
  };

  const own = new Set(item.sourceIds ?? []);

  return (
    <>
      <h3>Sources</h3>
      <p className="muted">
        Sources attached here apply to this node and everything below it.
      </p>
      {sources.length > 0 && (
        <ul className="sources">
          {sources.map((s) => {
            const from = inherited.get(s.id);
            return (
              <li key={s.id}>
                <label className="check" title={s.origin}>
                  <input
                    type="checkbox"
                    checked={!!from || own.has(s.id)}
                    disabled={!!from}
                    onChange={(e) =>
                      setAttached(item.id, s.id, e.target.checked)
                    }
                  />
                  <span>
                    {s.title}{" "}
                    <span className="muted">
                      ({s.passages.length} passage
                      {s.passages.length === 1 ? "" : "s"}
                      {from ? `, from “${from}”` : ""})
                    </span>
                  </span>
                </label>
                <button
                  className="link"
                  title="Remove from this map"
                  onClick={() =>
                    window.confirm(
                      `Remove “${s.title}” from this map? Citations to it will stop opening.`,
                    ) && removeSource(s.id)
                  }
                >
                  ×
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="row source-add">
        <button disabled={adding} onClick={() => fileInput.current?.click()}>
          {adding ? "Adding…" : "Add file"}
        </button>
        <input
          placeholder="or paste a link"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && url.trim())
              void add(() => sourceFromUrl(url.trim())).then(
                (ok) => ok && setUrl(""),
              );
          }}
        />
        <button
          disabled={adding || !url.trim()}
          onClick={() =>
            void add(() => sourceFromUrl(url.trim())).then(
              (ok) => ok && setUrl(""),
            )
          }
        >
          Add
        </button>
      </div>
      <input
        ref={fileInput}
        type="file"
        accept=".pdf,.md,.markdown,.txt,application/pdf,text/plain,text/markdown"
        hidden
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void add(() => sourceFromFile(file));
        }}
      />
      {error && <p className="error">{error}</p>}
    </>
  );
}

/** The passages a node cites, each opening to show the passage with the quote marked. */
export function CitationsPanel({ citations }: { citations: Citation[] }) {
  const sources = useMap((s) => s.sources);
  const [open, setOpen] = useState<number | null>(null);
  const lookup = useMemo(() => {
    const m = new Map<string, { title: string; index: number; text: string }>();
    for (const s of sources)
      for (const p of s.passages)
        m.set(p.id, { title: s.title, index: p.index, text: p.text });
    return m;
  }, [sources]);

  return (
    <>
      <h3>Cited passages</h3>
      <ol className="citations">
        {citations.map((c, i) => {
          const p = lookup.get(c.passageId);
          return (
            <li key={`${c.passageId}-${i}`}>
              <button
                className="link"
                disabled={!p}
                onClick={() => setOpen(open === i ? null : i)}
              >
                {p ? `${p.title}, passage ${p.index}` : "Source removed"}
              </button>
              <blockquote>“{c.quote}”</blockquote>
              {open === i && p && (
                <div className="passage">{highlight(p.text, c.quote)}</div>
              )}
            </li>
          );
        })}
      </ol>
    </>
  );
}

/** Mark the first part of the quote in the passage, ignoring case. Falls back to plain text. */
function highlight(text: string, quote: string) {
  const needle = quote.split(/\.\.\.|…/)[0]?.trim() ?? "";
  const at = needle ? text.toLowerCase().indexOf(needle.toLowerCase()) : -1;
  if (at < 0) return text;
  return (
    <>
      {text.slice(0, at)}
      <mark>{text.slice(at, at + needle.length)}</mark>
      {text.slice(at + needle.length)}
    </>
  );
}
