/**
 * Compare full-chain context against tiered context on deep branches with planted details.
 *
 *   npm run eval          offline: context size and whether the detail is visible or fetchable
 *   npm run eval:live     also asks Claude each question with both strategies (costs API credits)
 *
 * Live mode needs credentials: `ant auth login` or ANTHROPIC_API_KEY.
 * Options: --live, --limit N (cases), --max-tokens N (tiered cap), --near N (near depth)
 */
import Anthropic from "@anthropic-ai/sdk";
import { buildFullChainContext, buildTieredContext, readNode, type BuiltContext } from "../src/shared/context.ts";
import { MODEL } from "../server/expand.ts";
import { defaultSuite, type EvalCase } from "./trees.ts";

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(`--${name}`);
const num = (name: string, fallback: number) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};

const live = flag("live");
const limit = num("limit", Infinity);
const tieredOptions = { maxTokens: num("max-tokens", 4000), nearDepth: num("near", 3) };

type Strategy = "full" | "tiered";

interface Row {
  case: string;
  strategy: Strategy;
  contextTokens: number;
  detailVisible: boolean;
  detailFetchable: boolean;
  correct?: boolean;
  billedInputTokens?: number;
  outputTokens?: number;
  nodesRead?: number;
}

function build(strategy: Strategy, c: EvalCase): BuiltContext {
  return strategy === "full" ? buildFullChainContext(c.graph, c.targetId) : buildTieredContext(c.graph, c.targetId, tieredOptions);
}

const SYSTEM = `You answer questions about a person's planning canvas. You see the branch leading to their selected node. Steps marked "alternative (dropped)" are not on the chosen path. If a summary leaves out a detail you need, call read_node with the step's id. Reply with just the answer.`;

const READ_NODE_TOOL: Anthropic.Tool = {
  name: "read_node",
  description: "Fetch the full text of an earlier step on this branch. Pass the id shown in brackets.",
  strict: true,
  input_schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false },
};

async function ask(client: Anthropic, strategy: Strategy, c: EvalCase, ctx: BuiltContext) {
  const messages: Anthropic.MessageParam[] = [
    {
      role: "user",
      content: [
        { type: "text", text: ctx.stablePrefix, cache_control: { type: "ephemeral" } },
        { type: "text", text: `${ctx.focus}\n\n## Question\n${c.question}` },
      ],
    },
  ];
  let billedInputTokens = 0;
  let outputTokens = 0;
  let nodesRead = 0;
  for (let round = 0; round < 6; round++) {
    const res = await client.messages.create({
      model: MODEL,
      max_tokens: 4000,
      system: SYSTEM,
      output_config: { effort: "medium" },
      ...(strategy === "tiered" && round < 5 ? { tools: [READ_NODE_TOOL] } : {}),
      messages,
    });
    billedInputTokens += res.usage.input_tokens + (res.usage.cache_read_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0);
    outputTokens += res.usage.output_tokens;
    if (res.stop_reason !== "tool_use") {
      const text = res.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(" ");
      const digits = text.replace(/[,\s]/g, "");
      const wrong = String(Number(c.answer) + 37);
      return { correct: digits.includes(c.answer) && !digits.includes(wrong), billedInputTokens, outputTokens, nodesRead };
    }
    messages.push({ role: "assistant", content: res.content });
    const results: Anthropic.ToolResultBlockParam[] = res.content.flatMap((b) => {
      if (b.type !== "tool_use") return [];
      nodesRead++;
      const id = (b.input as { id?: unknown }).id;
      const text = typeof id === "string" ? readNode(c.graph, id) : null;
      return [text ? { type: "tool_result" as const, tool_use_id: b.id, content: text } : { type: "tool_result" as const, tool_use_id: b.id, content: "No such node.", is_error: true }];
    });
    messages.push({ role: "user", content: results });
  }
  return { correct: false, billedInputTokens, outputTokens, nodesRead };
}

async function main() {
  const cases = defaultSuite().slice(0, limit);
  const client = live ? new Anthropic() : null;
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
        detailFetchable: text.includes(c.answer) || (tier !== undefined && text.includes(c.plantedNodeId)),
      };
      if (client) Object.assign(row, await ask(client, strategy, c, ctx));
      rows.push(row);
      process.stderr.write(".");
    }
  }
  process.stderr.write("\n");

  console.table(rows);

  for (const strategy of ["full", "tiered"] as const) {
    const rs = rows.filter((r) => r.strategy === strategy);
    const avg = (f: (r: Row) => number) => Math.round(rs.reduce((s, r) => s + f(r), 0) / rs.length);
    const pct = (f: (r: Row) => boolean) => `${Math.round((100 * rs.filter(f).length) / rs.length)}%`;
    const line = [
      `${strategy.padEnd(6)} avg context ${avg((r) => r.contextTokens)} tok, max ${Math.max(...rs.map((r) => r.contextTokens))} tok`,
      `detail visible ${pct((r) => r.detailVisible)}`,
      `fetchable ${pct((r) => r.detailFetchable)}`,
    ];
    if (live) {
      line.push(
        `correct ${pct((r) => r.correct === true)}`,
        `avg billed input ${avg((r) => r.billedInputTokens ?? 0)} tok`,
        `avg read_node calls ${(rs.reduce((s, r) => s + (r.nodesRead ?? 0), 0) / rs.length).toFixed(1)}`,
      );
    }
    console.log(line.join(" | "));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
