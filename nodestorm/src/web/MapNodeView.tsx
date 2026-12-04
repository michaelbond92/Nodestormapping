import { Handle, Position, type NodeProps } from "@xyflow/react";
import type { FlowNode } from "./store.ts";
import { useMap } from "./store.ts";

export function MapNodeView({ id, data, selected }: NodeProps<FlowNode>) {
  const { item } = data;
  const busy = useMap((s) => s.busyIds.includes(id));
  return (
    <div
      className={`map-node kind-${item.kind}${selected ? " selected" : ""}${busy ? " busy" : ""}`}
    >
      <Handle type="target" position={Position.Top} />
      <div className="map-node-head">
        <span className="kind">{item.kind}</span>
        {item.pinned && (
          <span className="pin" title="Pinned: always sent to the AI in full">
            pinned
          </span>
        )}
      </div>
      <div className="map-node-title">{item.title || "Untitled"}</div>
      {item.summary && item.summary !== item.title && (
        <div className="map-node-summary">{item.summary}</div>
      )}
      {busy && <div className="map-node-busy">Thinking…</div>}
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}
