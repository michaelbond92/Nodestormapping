/**
 * Compare full-chain context against tiered context on deep branches with planted details.
 *
 *   npm run eval                                   offline: context size, detail visible or fetchable
 *   npm run eval:live -- --provider claude-code    also asks the model with both strategies and grades it
 *
 * Providers: claude-code (your Claude subscription via `claude -p`), openai, gemini, anthropic.
 * Keys come from nodestorm/.env.local. Live runs use credits or subscription usage.
 * Options: --live, --provider ID, --model ID, --limit N (cases), --max-tokens N (tiered cap), --near N
 */
import {
  buildFullChainContext,
  buildTieredContext,
  type BuiltContext,
} from "../src/shared/context.ts";
import { loadLocalEnv } from "../server/env.ts";
import { defaultProviders } from "../server/providers/index.ts";
import type { Provider, ProviderId } from "../server/providers/types.ts";
import { defaultSuite, type EvalCase } from "./trees.ts";

loadLocalEnv();

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const opt = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const num = (name: string, fallback: number) => Number(opt(name) ?? fallback);

const live = flag("live");
const limit = num("limit", Infinity);
const tieredOptions = {
  maxTokens: num("max-tokens", 4000),
  nearDepth: num("near", 3),
};

type Strategy = "full" | "tiered";

interface Row {
  case: string;
  strategy: Strategy;
  contextTokens: number;
  detailVisible: boolean;
  detailFetchable: boolean;
  correct?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  nodesRead?: number;
  error?: string;
}

function build(strategy: Strategy, c: EvalCase): BuiltContext {
  return strategy === "full"
    ? buildFullChainContext(c.graph, c.targetId)
    : buildTieredContext(c.graph, c.targetId, tieredOptions);
}

const SYSTEM = `You answer questions about a person's planning canvas. You see the branch leading to their selected node. Steps marked "alternative (dropped)" are not on the chosen path. If a summary leaves out a detail you need, read that step in full with the read_node tool. Answer with just the value.`;

const ANSWER_SCHEMA = {
  type: "object",
  properties: { answer: { type: "string" } },
  required: ["answer"],
  additionalProperties: false,
};

async function ask(
  provider: Provider,
  model: string,
  strategy: Strategy,
  c: EvalCase,
  ctx: BuiltContext,
): Promise<Partial<Row>> {
  try {
    const res = await provider.generate({
      model,
      system: SYSTEM,
      stablePrefix: ctx.stablePrefix,
      prompt: `${ctx.focus}\n\n## Question\n${c.question}`,
      schema: ANSWER_SCHEMA,
      schemaName: "answer",
      // The full-chain baseline gets no tool: everything is already in context.
      graph: strategy === "tiered" ? c.graph : { nodes: [], edges: [] },
      maxToolRounds: strategy === "tiered" ? 5 : 0,
    });
    const answer = String(
      (res.output as { answer?: unknown }).answer ?? "",
    ).replace(/[,\s$]/g, "");
    const wrong = String(Number(c.answer) + 37);
    return {
      correct: answer.includes(c.answer) && !answer.includes(wrong),
      inputTokens:
        res.usage.inputTokens +
        res.usage.cacheReadTokens +
        res.usage.cacheWriteTokens,
      outputTokens: res.usage.outputTokens,
      nodesRead: res.nodesRead.length,
    };
  } catch (err) {
    return {
      correct: false,
      error: err instanceof Error ? err.message.slice(0, 80) : String(err),
    };
  }
}

async function main() {
  const cases = defaultSuite().slice(0, limit);
  let provider: Provider | null = null;
  let model = "";
  if (live) {
    const id = (opt("provider") ?? "claude-code") as ProviderId;
    provider = defaultProviders().get(id) ?? null;
    if (!provider)
      throw new Error(
        `Unknown provider ${id}. Use claude-code, openai, gemini or anthropic.`,
      );
    const reason = await provider.unavailableReason();
    if (reason) throw new Error(`${provider.label} is not set up: ${reason}`);
    model = opt("model") ?? provider.defaultModel;
    console.log(
      `Live run: ${provider.label}, model ${model}, ${cases.length} cases x 2 strategies`,
    );
  }

  const rows: Row[] = [];
  for (const c of cases) {
    for (const strategy of ["full", "tiered"] as const) {
      const ctx = build(strategy, c);
      const text = `${ctx.stablePrefix}\n${ctx.focus}`;
      const tier = ctx.tiers[c.plantedNodeId];
      const row: Row = {
        case: c.name,
        strategy,
        contextTokens: ctx.estimatedTokens,
        detailVisible: text.includes(c.answer),
        // Reachable through read_node: its id is listed somewhere in the context.
        detailFetchable:
          text.includes(c.answer) ||
          (tier !== undefined && text.includes(c.plantedNodeId)),
      };
      if (provider)
        Object.assign(row, await ask(provider, model, strategy, c, ctx));
      rows.push(row);
      process.stderr.write(".");
    }
  }
  process.stderr.write("\n");

  console.table(rows);

  for (const strategy of ["full", "tiered"] as const) {
    const rs = rows.filter((r) => r.strategy === strategy);
    const avg = (f: (r: Row) => number) =>
      Math.round(rs.reduce((s, r) => s + f(r), 0) / rs.length);
    const pct = (f: (r: Row) => boolean) =>
      `${Math.round((100 * rs.filter(f).length) / rs.length)}%`;
    const line = [
      `${strategy.padEnd(6)} avg context ${avg((r) => r.contextTokens)} tok, max ${Math.max(...rs.map((r) => r.contextTokens))} tok`,
      `detail visible ${pct((r) => r.detailVisible)}`,
      `fetchable ${pct((r) => r.detailFetchable)}`,
    ];
    if (live) {
      line.push(
        `correct ${pct((r) => r.correct === true)}`,
        `avg input ${avg((r) => r.inputTokens ?? 0)} tok`,
        `avg read_node calls ${(rs.reduce((s, r) => s + (r.nodesRead ?? 0), 0) / rs.length).toFixed(1)}`,
        `errors ${rs.filter((r) => r.error).length}`,
      );
    }
    console.log(line.join(" | "));
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
