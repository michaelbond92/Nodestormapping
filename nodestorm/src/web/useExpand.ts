import { useCallback } from "react";
import type { ExpandMode } from "../shared/types.ts";
import { requestExpand } from "./api.ts";
import { tidyLayout } from "./layout.ts";
import { toGraph, useMap } from "./store.ts";

export interface ExpandOutcome {
  ok: boolean;
  message: string;
}

/** Expand a node with Claude, insert the children, then tidy the layout. */
export function useExpand() {
  return useCallback(async (targetId: string, mode: ExpandMode, instruction?: string): Promise<ExpandOutcome> => {
    const store = useMap.getState();
    if (store.busyIds.includes(targetId)) return { ok: false, message: "Already expanding." };
    store.setBusy(targetId, true);
    try {
      const res = await requestExpand({
        graph: toGraph(store.nodes, store.edges),
        targetId,
        mode,
        ...(instruction?.trim() ? { instruction: instruction.trim() } : {}),
      });
      useMap.getState().addChildren(targetId, res.children);
      const { nodes, edges } = useMap.getState();
      useMap.getState().setPositions(await tidyLayout(nodes, edges));
      const read = res.nodesRead.length ? `, read ${res.nodesRead.length} earlier node(s) in full` : "";
      return {
        ok: true,
        message: `Added ${res.children.length} nodes${read}. ${res.usage.inputTokens + res.usage.cacheReadTokens} input tokens (${res.usage.cacheReadTokens} from cache).`,
      };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    } finally {
      useMap.getState().setBusy(targetId, false);
    }
  }, []);
}
