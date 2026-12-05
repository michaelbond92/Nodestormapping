import { collectAncestors, estimateTokens } from "./context.ts";
import type {
  Citation,
  MapGraph,
  Passage,
  Source,
  SourceMode,
} from "./types.ts";

/**
 * Sources tier.
 *
 * Sources attached to a node apply to it and everything below it. For each
 * expansion:
 *
 *   - If every passage in scope fits the budget, all of them go in the stable
 *     prefix (the long-context path). Siblings share it, so it caches.
 *   - Otherwise a keyword search (BM25) runs a few queries built from the
 *     target, the person's steer, the parent and the root, merges the rankings,
 *     and sends the best passages that fit. The rest stay readable by id with
 *     read_node.
 *
 * Every passage carries a stable id. The model cites ids with a short quote,
 * and validateCitations drops any citation whose quote is not in that passage.
 */

export interface SourceOptions {
  /** Token budget for source text in one expansion. */
  maxSourceTokens: number;
  /** Rankings from embeddings, one per retrievalQueries entry, fused with keyword search. */
  semanticRankings?: string[][];
}

export const DEFAULT_SOURCE_OPTIONS: SourceOptions = { maxSourceTokens: 8_000 };

/** About 500 tokens per passage: long enough to quote, short enough to rank. */
const TARGET_PASSAGE_CHARS = 2_000;
const MAX_PASSAGE_CHARS = 3_000;

// ---------------------------------------------------------------------------
// Splitting

/**
 * Split extracted text into passages of about 500 tokens, breaking at
 * paragraphs, then sentences, then hard limits for text with no breaks.
 */
export function splitIntoPassages(sourceId: string, text: string): Passage[] {
  const paragraphs = text
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((p) => p.replace(/[ \t]+/g, " ").trim())
    .filter(Boolean)
    .flatMap(splitLong);

  const chunks: string[] = [];
  let current = "";
  for (const p of paragraphs) {
    if (current && current.length + p.length + 2 > TARGET_PASSAGE_CHARS) {
      chunks.push(current);
      current = "";
    }
    current = current ? `${current}\n\n${p}` : p;
  }
  if (current) chunks.push(current);

  return chunks.map((t, i) => ({
    id: `${sourceId}-p${i + 1}`,
    index: i + 1,
    text: t,
  }));
}

function splitLong(paragraph: string): string[] {
  if (paragraph.length <= MAX_PASSAGE_CHARS) return [paragraph];
  const sentences = paragraph.match(/[^.!?]+(?:[.!?]+["')\]]*\s*|$)/g) ?? [
    paragraph,
  ];
  const out: string[] = [];
  let current = "";
  for (const raw of sentences) {
    for (let i = 0; i < raw.length; i += MAX_PASSAGE_CHARS) {
      const s = raw.slice(i, i + MAX_PASSAGE_CHARS);
      if (current && current.length + s.length > TARGET_PASSAGE_CHARS) {
        out.push(current.trim());
        current = "";
      }
      current += s;
    }
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

// ---------------------------------------------------------------------------
// Keyword search

const STOPWORDS = new Set(
  "a an and are as at be but by for from has have how i if in into is it its of on or our so that the their them then there these this to was we were what when where which who why will with you your".split(
    " ",
  ),
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (w) => w.length > 1 && !STOPWORDS.has(w),
  );
}

/** Okapi BM25 over a fixed set of passages. Returns passage ids, best first, score > 0 only. */
export function bm25Rank(
  passages: Passage[],
  query: string,
  k1 = 1.2,
  b = 0.75,
): string[] {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0 || passages.length === 0) return [];
  const docs = passages.map((p) => {
    const tf = new Map<string, number>();
    const words = tokenize(p.text);
    for (const w of words) tf.set(w, (tf.get(w) ?? 0) + 1);
    return { id: p.id, tf, len: words.length };
  });
  const avgLen = docs.reduce((s, d) => s + d.len, 0) / docs.length || 1;
  const idf = new Map(
    terms.map((t) => {
      const df = docs.filter((d) => d.tf.has(t)).length;
      return [t, Math.log(1 + (docs.length - df + 0.5) / (df + 0.5))];
    }),
  );
  return docs
    .map((d) => {
      let score = 0;
      for (const t of terms) {
        const f = d.tf.get(t) ?? 0;
        if (f === 0) continue;
        score +=
          (idf.get(t)! * f * (k1 + 1)) /
          (f + k1 * (1 - b + (b * d.len) / avgLen));
      }
      return { id: d.id, score };
    })
    .filter((d) => d.score > 0)
    .sort((x, y) => y.score - x.score || x.id.localeCompare(y.id))
    .map((d) => d.id);
}

/** Reciprocal rank fusion: merge several rankings, earlier lists weighted higher. */
export function fuseRankings(
  rankings: string[][],
  weights?: number[],
): string[] {
  const score = new Map<string, number>();
  rankings.forEach((list, r) => {
    const w = weights?.[r] ?? 1;
    list.forEach((id, i) =>
      score.set(id, (score.get(id) ?? 0) + w / (60 + i + 1)),
    );
  });
  return [...score.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([id]) => id);
}

// ---------------------------------------------------------------------------
// Scope and context

/** Sources attached to the target or any ancestor, root side first. Unknown ids are skipped. */
export function scopedSourceIds(graph: MapGraph, targetId: string): string[] {
  const target = graph.nodes.find((n) => n.id === targetId);
  const chain = [
    ...collectAncestors(graph, targetId).map((a) => a.node),
    ...(target ? [target] : []),
  ];
  const ids: string[] = [];
  for (const n of chain)
    for (const id of n.sourceIds ?? []) if (!ids.includes(id)) ids.push(id);
  return ids;
}

export function scopedSources(
  graph: MapGraph,
  targetId: string,
  library: Source[],
): Source[] {
  const byId = new Map(library.map((s) => [s.id, s]));
  return scopedSourceIds(graph, targetId)
    .map((id) => byId.get(id))
    .filter((s): s is Source => !!s);
}

/**
 * Search queries for a target, most specific first: the steer plus the target,
 * the parent, then the root title. Weights for fusing their rankings follow.
 */
export function retrievalQueries(
  graph: MapGraph,
  targetId: string,
  instruction = "",
): string[] {
  const target = graph.nodes.find((n) => n.id === targetId);
  const ancestors = collectAncestors(graph, targetId);
  const parent = ancestors.find((a) => a.depth === 1)?.node;
  const root = ancestors.at(0)?.node;
  return [
    `${instruction} ${target?.title ?? ""} ${target?.body ?? ""}`.trim(),
    parent ? `${parent.title} ${parent.body}`.trim() : "",
    root && root !== parent ? root.title : "",
  ];
}

const QUERY_WEIGHTS = [2, 1, 0.5];

/** True when every passage fits the budget, so no search is needed. */
export function fitsWhole(
  sources: Source[],
  options: Partial<SourceOptions> = {},
): boolean {
  const { maxSourceTokens } = { ...DEFAULT_SOURCE_OPTIONS, ...options };
  let tokens = 0;
  for (const s of sources)
    for (const p of s.passages) tokens += estimateTokens(passageBlock(s, p));
  return tokens <= maxSourceTokens;
}

/** Pinned citations on the target and its ancestors, root side first. */
export function pinnedQuotes(graph: MapGraph, targetId: string): Citation[] {
  const target = graph.nodes.find((n) => n.id === targetId);
  const chain = [
    ...collectAncestors(graph, targetId).map((a) => a.node),
    ...(target ? [target] : []),
  ];
  const out: Citation[] = [];
  for (const n of chain)
    for (const c of n.citations ?? [])
      if (
        c.pinned &&
        !out.some((o) => o.passageId === c.passageId && o.quote === c.quote)
      )
        out.push(c);
  return out;
}

export interface BuiltSourceContext {
  mode: SourceMode;
  /** True when meaning-based rankings were fused with keyword search. */
  semantic: boolean;
  /** Pinned quotes from this branch, for the focus. Empty when there are none. */
  pinned: string;
  /** Whole sources, for the stable prefix. Empty unless mode is "whole". */
  stable: string;
  /** Retrieved passages, for the per-request focus. Empty unless mode is "retrieved". */
  focus: string;
  /** Ids of passages whose text was sent. */
  shownIds: string[];
  totalPassages: number;
  estimatedTokens: number;
}

const passageBlock = (s: Source, p: Passage) =>
  `<passage id="${p.id}" source="${escapeAttr(s.title)}">\n${p.text}\n</passage>`;

const escapeAttr = (t: string) => t.replace(/"/g, "'");

/** Build the sources section for expanding `targetId`, given only the sources in scope. */
export function buildSourceContext(
  graph: MapGraph,
  targetId: string,
  sources: Source[],
  instruction = "",
  options: Partial<SourceOptions> = {},
): BuiltSourceContext {
  const opts = { ...DEFAULT_SOURCE_OPTIONS, ...options };
  const all = sources.flatMap((s) => s.passages.map((p) => ({ s, p })));
  const quotes = pinnedQuotes(graph, targetId);
  const pinned = quotes.length
    ? [
        "## Pinned quotes from the sources. Treat these as reliable.",
        ...quotes.map((c) => `- "${c.quote}" [${c.passageId}]`),
      ].join("\n")
    : "";
  const empty: BuiltSourceContext = {
    mode: "none",
    semantic: false,
    pinned,
    stable: "",
    focus: "",
    shownIds: [],
    totalPassages: 0,
    estimatedTokens: estimateTokens(pinned),
  };
  if (all.length === 0) return empty;

  if (fitsWhole(sources, opts)) {
    const stable = [
      "## Sources (all passages)",
      ...all.map(({ s, p }) => passageBlock(s, p)),
    ].join("\n\n");
    return {
      ...empty,
      mode: "whole",
      stable,
      shownIds: all.map(({ p }) => p.id),
      totalPassages: all.length,
      estimatedTokens: estimateTokens(stable) + estimateTokens(pinned),
    };
  }

  const passages = all.map(({ p }) => p);
  const queries = retrievalQueries(graph, targetId, instruction);
  const semantic = !!opts.semanticRankings?.length;
  let ranked = fuseRankings(
    [
      ...queries.map((q) => bm25Rank(passages, q)),
      ...(opts.semanticRankings ?? []),
    ],
    [...QUERY_WEIGHTS, ...QUERY_WEIGHTS],
  );
  // No match at all: fall back to each source's opening passage.
  if (ranked.length === 0)
    ranked = sources.flatMap((s) => (s.passages[0] ? [s.passages[0].id] : []));

  const byId = new Map(all.map((x) => [x.p.id, x]));
  const chosen: Array<{ s: Source; p: Passage }> = [];
  let tokens = 0;
  for (const id of ranked) {
    const hit = byId.get(id);
    if (!hit) continue;
    const t = estimateTokens(passageBlock(hit.s, hit.p));
    if (tokens + t > opts.maxSourceTokens) continue;
    chosen.push(hit);
    tokens += t;
  }
  // Reading order is easier to follow than score order.
  const order = new Map(all.map(({ p }, i) => [p.id, i]));
  chosen.sort((a, b) => order.get(a.p.id)! - order.get(b.p.id)!);

  const focus = [
    `## Sources (best ${chosen.length} of ${all.length} passages by ${semantic ? "keyword and meaning" : "keyword"} match)`,
    ...chosen.map(({ s, p }) => passageBlock(s, p)),
    "Other passages can be found with search_sources or read with read_node by id:",
    ...sources.map(
      (s) =>
        `- ${s.title}: ${s.passages[0]?.id ?? ""} to ${s.passages.at(-1)?.id ?? ""}`,
    ),
  ].join("\n\n");
  return {
    ...empty,
    mode: "retrieved",
    semantic,
    focus,
    shownIds: chosen.map(({ p }) => p.id),
    totalPassages: all.length,
    estimatedTokens: estimateTokens(focus) + estimateTokens(pinned),
  };
}

/**
 * Passages for the search_sources tool: keyword ranking, fused with a meaning
 * ranking when one is given. Returns up to `limit` passages in full.
 */
export function searchPassages(
  sources: Source[],
  query: string,
  semanticRanking: string[] = [],
  limit = 5,
): { text: string; ids: string[] } {
  const all = sources.flatMap((s) => s.passages.map((p) => ({ s, p })));
  const byId = new Map(all.map((x) => [x.p.id, x]));
  const ids = fuseRankings([
    bm25Rank(
      all.map(({ p }) => p),
      query,
    ),
    semanticRanking,
  ])
    .filter((id) => byId.has(id))
    .slice(0, limit);
  return {
    ids,
    text: ids
      .map((id) => passageBlock(byId.get(id)!.s, byId.get(id)!.p))
      .join("\n\n"),
  };
}

/** Full text of one passage, for read_node. */
export function readPassage(sources: Source[], id: string): string | null {
  for (const s of sources) {
    const p = s.passages.find((x) => x.id === id);
    if (p) return passageBlock(s, p);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Citations

/** Lowercase, straight quotes, punctuation and spacing collapsed, for forgiving quote matching. */
export function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/**
 * Keep a citation only if its passage is in scope and every part of its quote
 * (split at an ellipsis) appears in that passage. Duplicates are merged.
 */
export function validateCitations(
  citations: Citation[],
  sources: Source[],
): { kept: Citation[]; dropped: number } {
  const passages = new Map(
    sources.flatMap((s) =>
      s.passages.map((p) => [p.id, normalizeForMatch(p.text)] as const),
    ),
  );
  const kept: Citation[] = [];
  let dropped = 0;
  for (const c of citations) {
    const text = passages.get(c.passageId);
    const parts = c.quote
      .split(/\.\.\.|…/)
      .map(normalizeForMatch)
      .filter(Boolean);
    const ok =
      text !== undefined &&
      parts.length > 0 &&
      parts.join(" ").length >= 3 &&
      parts.every((part) => text.includes(part));
    if (!ok) {
      dropped++;
      continue;
    }
    if (!kept.some((k) => k.passageId === c.passageId && k.quote === c.quote))
      kept.push({ passageId: c.passageId, quote: c.quote.trim() });
  }
  return { kept, dropped };
}
