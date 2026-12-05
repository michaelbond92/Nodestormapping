import {
  Background,
  Controls,
  MiniMap,
  Panel,
  ReactFlow,
  ReactFlowProvider,
  useReactFlow,
  type NodeTypes,
} from "@xyflow/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { collectAncestors } from "../shared/context.ts";
import { Assistant } from "./Assistant.tsx";
import { downloadFile, parseSavedMap, toMarkdown } from "./exporters.ts";
import { tidyLayout } from "./layout.ts";
import { MapNodeView } from "./MapNodeView.tsx";
import { loadLocal, saveLocal } from "./persist.ts";
import { Sidebar } from "./Sidebar.tsx";
import { toGraph, toSaved, useMap } from "./store.ts";

const nodeTypes: NodeTypes = { mapNode: MapNodeView } as NodeTypes;

const EDGE_STYLES = [
  { id: "default", label: "Curved" },
  { id: "smoothstep", label: "Rounded steps" },
  { id: "step", label: "Steps" },
  { id: "straight", label: "Straight" },
] as const;
type EdgeStyle = (typeof EDGE_STYLES)[number]["id"];
const EDGE_KEY = "nodestorm:edge-style";

const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement &&
  (target.isContentEditable ||
    ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

function Canvas() {
  const {
    nodes,
    edges,
    sources,
    onNodesChange,
    onEdgesChange,
    connect,
    addRoot,
    setPositions,
    load,
    clear,
    undo,
    redo,
    checkpoint,
    past,
    future,
  } = useMap();
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [edgeStyle, setEdgeStyle] = useState<EdgeStyle>(
    () => (localStorage.getItem(EDGE_KEY) as EdgeStyle | null) ?? "default",
  );
  const [exporting, setExporting] = useState(false);
  const { fitView } = useReactFlow();
  const [loaded, setLoaded] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // Restore the last session from IndexedDB.
  useEffect(() => {
    loadLocal()
      .then((saved) => saved && load(saved))
      .finally(() => setLoaded(true));
  }, [load]);

  // Autosave, debounced by 2 seconds.
  useEffect(() => {
    if (!loaded) return;
    const t = setTimeout(
      () => void saveLocal(toSaved(nodes, edges, sources)),
      2000,
    );
    return () => clearTimeout(t);
  }, [nodes, edges, sources, loaded]);

  // Ctrl/Cmd+K opens the assistant; Ctrl/Cmd+Z undoes, Shift+Z or Ctrl+Y redoes.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      const key = e.key.toLowerCase();
      if (key === "k") {
        e.preventDefault();
        setAssistantOpen((open) => !open);
        return;
      }
      if (isTyping(e.target)) return; // keep the browser's own text undo
      if (key === "z" && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if ((key === "z" && e.shiftKey) || key === "y") {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  // Highlight the path from the root to the selected node.
  const selected = nodes.filter((n) => n.selected);
  const selectedId = selected.length === 1 ? selected[0]!.id : null;
  const onPath = useMemo(() => {
    if (!selectedId) return new Set<string>();
    const graph = toGraph(nodes, edges);
    return new Set([
      selectedId,
      ...collectAncestors(graph, selectedId).map((a) => a.node.id),
    ]);
  }, [selectedId, nodes, edges]);
  const shownNodes = useMemo(
    () =>
      onPath.size > 1
        ? nodes.map((n) => (onPath.has(n.id) ? { ...n, className: "on-path" } : n))
        : nodes,
    [nodes, onPath],
  );
  const shownEdges = useMemo(
    () =>
      edges.map((e) => {
        const lit = onPath.has(e.source) && onPath.has(e.target);
        return { ...e, type: edgeStyle, ...(lit ? { className: "on-path", animated: true } : {}) };
      }),
    [edges, edgeStyle, onPath],
  );

  const exportAs = async (format: string) => {
    const saved = toSaved(nodes, edges, sources);
    if (format === "json")
      return downloadFile("map.json", JSON.stringify(saved, null, 2), "application/json");
    if (format === "md")
      return downloadFile("map.md", toMarkdown(saved), "text/markdown");
    setExporting(true);
    try {
      const rich = await import("./richExport.ts");
      if (format === "png") downloadFile("map.png", await rich.pngBlob(nodes));
      if (format === "pdf") downloadFile("map.pdf", await rich.pdfBlob(nodes));
      if (format === "docx") downloadFile("map.docx", await rich.docxBlob(saved));
    } catch (err) {
      window.alert(err instanceof Error ? err.message : "Export failed.");
    } finally {
      setExporting(false);
    }
  };

  const newTopic = () => {
    const title = window.prompt("What do you want to think through?");
    if (title?.trim()) addRoot(title.trim());
  };

  const tidy = async () => {
    checkpoint();
    setPositions(await tidyLayout(nodes, edges));
    requestAnimationFrame(() => void fitView({ duration: 300 }));
  };

  const importJson = async (file: File) => {
    try {
      load(parseSavedMap(await file.text()));
      requestAnimationFrame(() => void fitView());
    } catch (err) {
      window.alert(
        err instanceof Error ? err.message : "Could not import that file.",
      );
    }
  };

  return (
    <div className="app">
      <div className="canvas">
        <ReactFlow
          nodes={shownNodes}
          edges={shownEdges}
          onNodeDragStart={() => checkpoint()}
          deleteKeyCode={["Backspace", "Delete"]}
          nodeTypes={nodeTypes}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={(c) => connect(c.source, c.target)}
          fitView
          snapToGrid
          snapGrid={[20, 20]}
        >
          <Background gap={20} />
          <Controls />
          <MiniMap pannable zoomable />
          <Panel position="top-left" className="toolbar">
            <button className="primary" onClick={newTopic}>
              New topic
            </button>
            <button onClick={tidy} disabled={nodes.length === 0}>
              Tidy
            </button>
            <button onClick={undo} disabled={!past.length} title="Undo (Ctrl+Z)">
              Undo
            </button>
            <button onClick={redo} disabled={!future.length} title="Redo (Ctrl+Shift+Z)">
              Redo
            </button>
            <select
              aria-label="Export"
              value=""
              disabled={exporting || nodes.length === 0}
              onChange={(e) => void exportAs(e.target.value)}
            >
              <option value="">{exporting ? "Exporting…" : "Export"}</option>
              <option value="png">Image (PNG)</option>
              <option value="pdf">PDF</option>
              <option value="docx">Word (DOCX)</option>
              <option value="md">Markdown</option>
              <option value="json">Nodestorm file (JSON)</option>
            </select>
            <select
              aria-label="Link style"
              value={edgeStyle}
              onChange={(e) => {
                const v = e.target.value as EdgeStyle;
                localStorage.setItem(EDGE_KEY, v);
                setEdgeStyle(v);
              }}
            >
              {EDGE_STYLES.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label} links
                </option>
              ))}
            </select>
            <button onClick={() => setAssistantOpen(true)} title="Ctrl+K">
              Ask (Ctrl+K)
            </button>
            <button onClick={() => fileInput.current?.click()}>Import</button>
            <button
              onClick={() =>
                window.confirm("Clear the whole canvas?") && clear()
              }
              disabled={nodes.length === 0}
            >
              Clear
            </button>
            <input
              ref={fileInput}
              type="file"
              accept="application/json"
              hidden
              onChange={(e) =>
                e.target.files?.[0] && importJson(e.target.files[0])
              }
            />
          </Panel>
        </ReactFlow>
      </div>
      <Sidebar />
      {assistantOpen && <Assistant onClose={() => setAssistantOpen(false)} />}
    </div>
  );
}

export function App() {
  return (
    <ReactFlowProvider>
      <Canvas />
    </ReactFlowProvider>
  );
}
