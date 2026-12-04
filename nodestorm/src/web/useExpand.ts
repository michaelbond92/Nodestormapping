import { useCallback } from "react";
import type { ExpandMode } from "../shared/types.ts";
import type { ModelChoice } from "./providers.ts";
import { requestExpand } from "./api.ts";
import { tidyLayout } from "./layout.ts";
import { toGraph, useMap } from "./store.ts";

export interface ExpandOutcome {
  ok: boolean;
  message: string;
}

/** Expand a node with Claude, insert the children, then tidy the layout. */
export function useExpand() {
  return useCallback(
    async (
      targetId: string,
      choice: ModelChoice,
      mode: ExpandMode,
      instruction?: string,
    ): Promise<ExpandOutcome> => {
      const store = useMap.getState();
      if (store.busyIds.includes(targetId))
        return { ok: false, message: "Already expanding." };
      store.setBusy(targetId, true);
      try {
        const res = await requestExpand({
          graph: toGraph(store.nodes, store.edges),
          targetId,
          provider: choice.provider,
          model: choice.model,
          mode,
          ...(instruction?.trim() ? { instruction: instruction.trim() } : {}),
        });
        useMap.getState().addChildren(targetId, res.children);
        const { nodes, edges } = useMap.getState();
        useMap.getState().setPositions(await tidyLayout(nodes, edges));
        const read = res.nodesRead.length
          ? `, read ${res.nodesRead.length} earlier node(s) in full`
          : "";
        const tokens =
          res.usage.inputTokens +
          res.usage.cacheReadTokens +
          res.usage.cacheWriteTokens;
        return {
          ok: true,
          message: `Added ${res.children.length} nodes${read}. ${tokens.toLocaleString()} input tokens (${res.usage.cacheReadTokens.toLocaleString()} from cache).`,
        };
      } catch (err) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : String(err),
        };
      } finally {
        useMap.getState().setBusy(targetId, false);
      }
    },
    [],
  );
}
