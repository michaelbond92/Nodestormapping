import type { SavedMap } from "./store.ts";

export function downloadFile(
  name: string,
  data: string | Blob,
  type = "application/octet-stream",
) {
  const blob = typeof data === "string" ? new Blob([data], { type }) : data;
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement("a"), {
    href: url,
    download: name,
  });
  a.click();
  URL.revokeObjectURL(url);
}

type SavedNode = SavedMap["nodes"][number];

/** Visit every node depth first from each root, once, with its depth. Markdown and Word export share it. */
export function walkMap(
  map: SavedMap,
  visit: (node: SavedNode, depth: number) => void,
) {
  const children = new Map<string, string[]>();
  const hasParent = new Set<string>();
  for (const e of map.edges) {
    children.set(e.source, [...(children.get(e.source) ?? []), e.target]);
    hasParent.add(e.target);
  }
  const byId = new Map(map.nodes.map((n) => [n.id, n]));
  const seen = new Set<string>();
  const walk = (id: string, depth: number) => {
    const n = byId.get(id);
    if (!n || seen.has(id)) return;
    seen.add(id);
    visit(n, depth);
    for (const c of children.get(id) ?? []) walk(c, depth + 1);
  };
  for (const n of map.nodes) if (!hasParent.has(n.id)) walk(n.id, 0);
  // Nodes that sit only in a cycle have no root; include them too.
  for (const n of map.nodes) walk(n.id, 0);
}

/** Where each passage id comes from, for citation labels. */
export function passageLabels(map: SavedMap): Map<string, string> {
  return new Map(
    (map.sources ?? []).flatMap((s) =>
      s.passages.map((p) => [p.id, `${s.title}, passage ${p.index}`] as const),
    ),
  );
}

/** Outline of the whole map as nested markdown, following edges from each root. */
export function toMarkdown(map: SavedMap): string {
  const passages = passageLabels(map);
  const lines: string[] = [];
  walkMap(map, (n, depth) => {
    const pad = "  ".repeat(depth);
    lines.push(`${pad}- **${n.title}**${n.pinned ? " (pinned)" : ""}`);
    for (const line of n.body.trim().split("\n").filter(Boolean))
      lines.push(`${pad}  ${line}`);
    for (const c of n.citations ?? [])
      lines.push(
        `${pad}  > “${c.quote}” (${passages.get(c.passageId) ?? "removed source"})`,
      );
  });
  return lines.join("\n") + "\n";
}

/** Parse an imported JSON map. Throws with a readable message on bad input. */
export function parseSavedMap(text: string): SavedMap {
  const data = JSON.parse(text) as Partial<SavedMap>;
  if (
    data.version !== 1 ||
    !Array.isArray(data.nodes) ||
    !Array.isArray(data.edges)
  ) {
    throw new Error("This file is not a Branchmap map.");
  }
  return data as SavedMap;
}
