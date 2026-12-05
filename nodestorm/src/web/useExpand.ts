import { useCallback } from "react";
import { scopedSources } from "../shared/sources.ts";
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
      sourceOnly = false,
    ): Promise<ExpandOutcome> => {
      const store = useMap.getState();
      if (store.busyIds.includes(targetId))
        return { ok: false, message: "Already expanding." };
      store.setBusy(targetId, true);
      try {
        const graph = toGraph(store.nodes, store.edges);
        // Send only the sources on this branch, not the whole library.
        const sources = scopedSources(graph, targetId, store.sources);
        const res = await requestExpand({
          graph,
          ...(sources.length ? { sources, sourceOnly } : {}),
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
        const cited = res.children.reduce((n, c) => n + c.citations.length, 0);
        const cites =
          res.sourceMode === "none"
            ? ""
            : ` ${cited} citation(s)${res.citationsDropped ? `, ${res.citationsDropped} dropped because the quote was not in the passage` : ""}${res.passagesRead.length ? `, ${res.passagesRead.length} extra passage(s) read` : ""}.`;
        const tokens =
          res.usage.inputTokens +
          res.usage.cacheReadTokens +
          res.usage.cacheWriteTokens;
        return {
          ok: true,
          message: `Added ${res.children.length} nodes${read}.${cites} ${tokens.toLocaleString()} input tokens (${res.usage.cacheReadTokens.toLocaleString()} from cache).`,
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
