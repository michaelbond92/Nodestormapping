import type { SavedMap } from "./store.ts";

export function downloadFile(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), {
    href: url,
    download: name,
  });
  a.click();
  URL.revokeObjectURL(url);
}

/** Outline of the whole map as nested markdown, following edges from each root. */
export function toMarkdown(map: SavedMap): string {
  const children = new Map<string, string[]>();
  const hasParent = new Set<string>();
  for (const e of map.edges) {
    children.set(e.source, [...(children.get(e.source) ?? []), e.target]);
    hasParent.add(e.target);
  }
  const byId = new Map(map.nodes.map((n) => [n.id, n]));
  const passages = new Map(
    (map.sources ?? []).flatMap((s) =>
      s.passages.map((p) => [p.id, `${s.title}, passage ${p.index}`] as const),
    ),
  );
  const lines: string[] = [];
  const seen = new Set<string>();
  const walk = (id: string, depth: number) => {
    const n = byId.get(id);
    if (!n || seen.has(id)) return;
    seen.add(id);
    const pad = "  ".repeat(depth);
    lines.push(`${pad}- **${n.title}**${n.pinned ? " (pinned)" : ""}`);
    for (const line of n.body.trim().split("\n").filter(Boolean))
      lines.push(`${pad}  ${line}`);
    for (const c of n.citations ?? [])
      lines.push(
        `${pad}  > “${c.quote}” (${passages.get(c.passageId) ?? "removed source"})`,
      );
    for (const c of children.get(id) ?? []) walk(c, depth + 1);
  };
  for (const n of map.nodes) if (!hasParent.has(n.id)) walk(n.id, 0);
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
    throw new Error("This file is not a Nodestorm map.");
  }
  return data as SavedMap;
}
