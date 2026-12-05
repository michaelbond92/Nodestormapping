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
import { useEffect, useRef, useState } from "react";
import { downloadFile, parseSavedMap, toMarkdown } from "./exporters.ts";
import { tidyLayout } from "./layout.ts";
import { MapNodeView } from "./MapNodeView.tsx";
import { loadLocal, saveLocal } from "./persist.ts";
import { Sidebar } from "./Sidebar.tsx";
import { toSaved, useMap } from "./store.ts";

const nodeTypes: NodeTypes = { mapNode: MapNodeView } as NodeTypes;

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
  } = useMap();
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

  const newTopic = () => {
    const title = window.prompt("What do you want to think through?");
    if (title?.trim()) addRoot(title.trim());
  };

  const tidy = async () => {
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
          nodes={nodes}
          edges={edges}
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
            <button
              onClick={() =>
                downloadFile(
                  "map.json",
                  JSON.stringify(toSaved(nodes, edges, sources), null, 2),
                  "application/json",
                )
              }
            >
              Export JSON
            </button>
            <button
              onClick={() =>
                downloadFile(
                  "map.md",
                  toMarkdown(toSaved(nodes, edges, sources)),
                  "text/markdown",
                )
              }
            >
              Export Markdown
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
