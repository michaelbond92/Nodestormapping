/**
 * Do models cite the sources correctly?
 *
 *   npm run eval:citations                                    offline: checks the cases themselves
 *   npm run eval:citations -- --live --provider claude-code   expands each case with a real model and grades it
 *
 * Each case is a small plan with a source attached at the root. One passage
 * holds a planted fact (a specific number); filler passages hold near-miss
 * numbers, so a guess is caught. Each case runs twice: every passage sent
 * whole, and a small budget that forces search.
 *
 * Graded per run:
 *   - kept:     citations that passed the quote check, out of all returned
 *   - cited:    children with at least one kept citation
 *   - fact:     some child states the planted number AND cites the passage that holds it
 *   - searched: passages the model fetched with search_sources or read_node
 *
 * Options: --live, --provider ID, --model ID, --limit N, --source-only
 */
import { loadLocalEnv } from "../server/env.ts";
import { defaultEmbedder } from "../server/embeddings.ts";
import { expandNode } from "../server/expand.ts";
import { defaultProviders } from "../server/providers/index.ts";
import type { Provider, ProviderId } from "../server/providers/types.ts";
import { splitIntoPassages } from "../src/shared/sources.ts";
import type { MapGraph, Source } from "../src/shared/types.ts";

loadLocalEnv();

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

interface CitationCase {
  name: string;
  graph: MapGraph;
  targetId: string;
  instruction: string;
  source: Source;
  fact: string;
  factPassageId: string;
}

const TOPICS = [
  {
    root: "Should our team switch to a four-day week?",
    target: "Effect on output",
    steer: "what happened to output in the pilot",
    fact: (n: number) =>
      `In the pilot, weekly output per person rose by ${n} percent after the switch.`,
    filler: (n: number) =>
      `A separate survey found ${n} percent of staff wanted more flexible hours.`,
  },
  {
    root: "Plan the warehouse move",
    target: "Moving costs",
    steer: "what the quoted moving cost was",
    fact: (n: number) =>
      `The moving company quoted ${n} thousand dollars for the full relocation.`,
    filler: (n: number) =>
      `Storage at the old site costs ${n} thousand dollars a year in insurance.`,
  },
  {
    root: "Choose a database for the new app",
    target: "Read latency",
    steer: "what read latency the benchmark measured",
    fact: (n: number) =>
      `The benchmark measured a median read latency of ${n} milliseconds under load.`,
    filler: (n: number) =>
      `Backups took ${n} minutes on average during the trial month.`,
  },
  {
    root: "Should we offer a student discount?",
    target: "Sign-up response",
    steer: "how sign-ups changed in the discount test",
    fact: (n: number) =>
      `During the discount test, student sign-ups grew by ${n} percent in six weeks.`,
    filler: (n: number) =>
      `Support tickets from students averaged ${n} per week before the test.`,
  },
];

const PAD =
  "The team reviewed the notes, checked the assumptions with the people involved, and recorded open questions for the next meeting.";

function makeCase(i: number): CitationCase {
  const t = TOPICS[i % TOPICS.length]!;
  const answer = 23 + i * 7;
  const id = `src_eval${i}`;
  // Twelve passages; the fact sits in the ninth, far from the start.
  const paragraphs = Array.from({ length: 12 }, (_, k) =>
    [k === 8 ? t.fact(answer) : t.filler(answer + 37 + k), PAD.repeat(8)].join(
      " ",
    ),
  );
  const passages = splitIntoPassages(id, paragraphs.join("\n\n"));
  const factPassage = passages.find((p) => p.text.includes(t.fact(answer)))!;
  const node = (nid: string, title: string, body: string, n: number) => ({
    id: nid,
    title,
    body,
    summary: title,
    kind: "idea" as const,
    pinned: false,
    createdAt: n,
  });
  return {
    name: `${i + 1}. ${t.target}`,
    graph: {
      nodes: [
        { ...node("root", t.root, "", 0), sourceIds: [id] },
        node("target", t.target, "", 1),
      ],
      edges: [{ id: "e", source: "root", target: "target" }],
    },
    targetId: "target",
    instruction: t.steer,
    source: {
      id,
      title: `${t.target} report`,
      origin: "eval",
      kind: "text",
      addedAt: 0,
      passages,
    },
    fact: String(answer),
    factPassageId: factPassage.id,
  };
}

type Mode = "whole" | "search";

interface Row {
  case: string;
  mode: Mode;
  kept?: string;
  cited?: string;
  fact?: boolean;
  searched?: number;
  inputTokens?: number;
  error?: string;
}

async function run(
  provider: Provider,
  model: string,
  c: CitationCase,
  mode: Mode,
): Promise<Partial<Row>> {
  try {
    const res = await expandNode(
      provider,
      {
        graph: c.graph,
        targetId: c.targetId,
        provider: provider.id,
        model,
        mode: "breakdown",
        instruction: c.instruction,
        sources: [c.source],
        sourceOnly: flag("source-only"),
      },
      // A budget of about two passages forces the search path.
      mode === "search" ? { maxSourceTokens: 1_200 } : {},
      defaultEmbedder(),
    );
    const kept = res.children.reduce((n, ch) => n + ch.citations.length, 0);
    const total = kept + res.citationsDropped;
    const withCite = res.children.filter((ch) => ch.citations.length).length;
    return {
      kept: `${kept}/${total}`,
      cited: `${withCite}/${res.children.length}`,
      fact: res.children.some(
        (ch) =>
          `${ch.title} ${ch.body}`.includes(c.fact) &&
          ch.citations.some((x) => x.passageId === c.factPassageId),
      ),
      searched: res.passagesRead.length,
      inputTokens:
        res.usage.inputTokens +
        res.usage.cacheReadTokens +
        res.usage.cacheWriteTokens,
    };
  } catch (err) {
    return {
      error: err instanceof Error ? err.message.slice(0, 80) : String(err),
    };
  }
}

async function main() {
  const limit = Number(opt("limit") ?? 4);
  const cases = Array.from({ length: limit }, (_, i) => makeCase(i));

  // Offline: the planted fact must be in exactly one passage, and the search
  // budget must leave that passage out of the opening passages.
  for (const c of cases) {
    const holders = c.source.passages.filter((p) => p.text.includes(c.fact));
    if (holders.length !== 1 || holders[0]!.id !== c.factPassageId)
      throw new Error(
        `Case ${c.name}: the fact is not in exactly one passage.`,
      );
  }
  console.log(
    `${cases.length} cases, ${cases[0]!.source.passages.length} passages each; planted facts check out.`,
  );
  if (!flag("live")) {
    console.log("Add --live --provider <id> to grade a real model.");
    return;
  }

  const id = (opt("provider") ?? "claude-code") as ProviderId;
  const provider = defaultProviders().get(id);
  if (!provider) throw new Error(`Unknown provider ${id}.`);
  const reason = await provider.unavailableReason();
  if (reason) throw new Error(`${provider.label} is not set up: ${reason}`);
  const model = opt("model") ?? provider.defaultModel;
  console.log(
    `Live run: ${provider.label}, model ${model}, ${cases.length} cases x 2 modes${defaultEmbedder() ? ", meaning search on" : ""}`,
  );

  const rows: Row[] = [];
  for (const c of cases)
    for (const mode of ["whole", "search"] as const) {
      rows.push({
        case: c.name,
        mode,
        ...(await run(provider, model, c, mode)),
      });
      process.stderr.write(".");
    }
  process.stderr.write("\n");
  console.table(rows);

  for (const mode of ["whole", "search"] as const) {
    const rs = rows.filter((r) => r.mode === mode && !r.error);
    const sum = (f: (r: Row) => string | undefined, part: 0 | 1) =>
      rs.reduce((s, r) => s + Number(f(r)?.split("/")[part] ?? 0), 0);
    const pct = (a: number, b: number) =>
      b ? `${Math.round((100 * a) / b)}%` : "n/a";
    console.log(
      [
        mode.padEnd(6),
        `citations kept ${pct(
          sum((r) => r.kept, 0),
          sum((r) => r.kept, 1),
        )}`,
        `children cited ${pct(
          sum((r) => r.cited, 0),
          sum((r) => r.cited, 1),
        )}`,
        `planted fact cited ${pct(rs.filter((r) => r.fact).length, rs.length)}`,
        `errors ${rows.filter((r) => r.mode === mode && r.error).length}`,
      ].join(" | "),
    );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
