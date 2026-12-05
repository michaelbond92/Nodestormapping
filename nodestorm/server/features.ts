import { z } from "zod";
import { buildTieredContext } from "../src/shared/context.ts";
import type {
  AssistantRequest,
  AssistantResponse,
  ClarifyRequest,
  ClarifyResponse,
  ResearchEvent,
  ResearchRequest,
  ResearchResponse,
  StormEvent,
  StormRequest,
  StormTurn,
} from "../src/shared/features.ts";
import type { MapGraph } from "../src/shared/types.ts";
import { ask } from "./ask.ts";
import {
  ProviderError,
  type Provider,
  type WebPage,
} from "./providers/types.ts";

/**
 * Decision mode, the canvas assistant, storms and web research. Each one is a
 * few structured asks through ask(), so all four providers support them.
 */

export type ProviderLookup = (id: string) => Provider;

const KINDS = [
  "idea",
  "question",
  "goal",
  "constraint",
  "decision",
  "note",
] as const;

function branch(graph: MapGraph, targetId: string) {
  if (!graph.nodes.some((n) => n.id === targetId))
    throw new ProviderError("That node no longer exists.", 400);
  return buildTieredContext(graph, targetId);
}

// ---------------------------------------------------------------------------
// Decision mode

const CLARIFY_SYSTEM = `You help a person think on a node-based canvas. Before new child nodes are generated under the selected node, you ask the few questions whose answers would most change what gets generated: the person's situation, priorities, constraints or the option they lean toward.

Rules:
- Ask 2 to 4 questions. Never ask what the branch already answers.
- Each question has 2 to 4 short, distinct options that cover the likely answers. The person can also type their own.
- "why" says in one short sentence how the answer changes the result.`;

const ClarifySchema = z.object({
  questions: z.array(
    z.object({
      question: z.string(),
      why: z.string(),
      options: z.array(z.string()),
    }),
  ),
});

export async function clarify(
  provider: Provider,
  req: ClarifyRequest,
): Promise<ClarifyResponse> {
  const ctx = branch(req.graph, req.targetId);
  const goal =
    req.mode === "breakdown"
      ? "break the selected node into its parts"
      : "generate new ideas from the selected node";
  const { value } = await ask(provider, {
    model: req.model,
    system: CLARIFY_SYSTEM,
    stablePrefix: ctx.stablePrefix,
    prompt: [
      ctx.focus,
      `## Task\nThe next step will ${goal}.${req.instruction ? ` The person adds: ${req.instruction}` : ""} Ask your questions.`,
    ].join("\n\n"),
    schema: ClarifySchema,
    schemaName: "questions",
    graph: req.graph,
  });
  return {
    questions: value.questions
      .slice(0, 4)
      .map((q) => ({ ...q, options: q.options.filter(Boolean).slice(0, 4) }))
      .filter((q) => q.question.trim() && q.options.length >= 2),
  };
}

// ---------------------------------------------------------------------------
// Canvas assistant

const MAX_OUTLINE_NODES = 150;

/** Every tree in the map as an indented outline with ids, capped for size. */
export function mapOutline(graph: MapGraph): string {
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const children = new Map<string, string[]>();
  const hasParent = new Set<string>();
  for (const e of graph.edges) {
    children.set(e.source, [...(children.get(e.source) ?? []), e.target]);
    hasParent.add(e.target);
  }
  const lines: string[] = [];
  const seen = new Set<string>();
  const visit = (id: string, depth: number) => {
    const node = byId.get(id);
    if (!node || seen.has(id) || seen.size >= MAX_OUTLINE_NODES) return;
    seen.add(id);
    lines.push(
      `${"  ".repeat(depth)}- [${id}] (${node.kind}${node.pinned ? ", pinned" : ""}) ${node.title}: ${node.summary}`,
    );
    for (const c of children.get(id) ?? []) visit(c, depth + 1);
  };
  for (const n of graph.nodes) if (!hasParent.has(n.id)) visit(n.id, 0);
  for (const n of graph.nodes) visit(n.id, 0); // nodes only reachable through cycles
  const left = graph.nodes.length - seen.size;
  return (
    lines.join("\n") +
    (left > 0
      ? `\n(${left} more nodes not shown; read_node can fetch any id.)`
      : "")
  );
}

const ASSISTANT_SYSTEM = `You are the assistant inside a node-based thinking canvas. You see an outline of the whole map (ids in brackets) and, when there is one, the selected node with its branch. Answer the person's message helpfully and briefly in plain language.

When adding nodes would help (they ask for it, or they ask what to do next), propose them in "proposals": each with the id of an existing node to add it under, a short title, a body of a few sentences, and a kind. The person approves each proposal before it is added. Propose nothing when the message is just a question. Use read_node to read a node in full when its summary is not enough.`;

const AssistantSchema = z.object({
  reply: z.string(),
  proposals: z.array(
    z.object({
      parentId: z.string(),
      title: z.string(),
      body: z.string(),
      kind: z.enum(KINDS),
    }),
  ),
});

const MAX_TURNS = 20;

export async function assistant(
  provider: Provider,
  req: AssistantRequest,
): Promise<AssistantResponse> {
  const selected =
    req.selectedId && req.graph.nodes.some((n) => n.id === req.selectedId)
      ? buildTieredContext(req.graph, req.selectedId)
      : null;
  const chat = req.messages
    .slice(-MAX_TURNS)
    .map((m) => `${m.role === "user" ? "Person" : "You"}: ${m.text}`)
    .join("\n\n");
  const { value } = await ask(provider, {
    model: req.model,
    system: ASSISTANT_SYSTEM,
    stablePrefix: `## Map outline\n${mapOutline(req.graph) || "(The canvas is empty.)"}`,
    prompt: [
      selected
        ? `## Selected node and its branch\n${selected.stablePrefix}\n\n${selected.focus}`
        : "No node is selected.",
      `## Conversation\n${chat}`,
      "Reply to the person's last message.",
    ].join("\n\n"),
    schema: AssistantSchema,
    schemaName: "assistant_reply",
    graph: req.graph,
  });
  const ids = new Set(req.graph.nodes.map((n) => n.id));
  return {
    reply: value.reply,
    proposals: value.proposals.filter((p) => ids.has(p.parentId)).slice(0, 8),
  };
}

// ---------------------------------------------------------------------------
// Storm: a debate between models

const STORM_SYSTEM = `You are one participant in a structured debate between AI models about a node on a person's thinking canvas. Give your own honest, specific view. In later rounds, read the other participants' positions: keep what you still believe, concede points that were shown to be right, and say plainly where you still disagree and why. Don't flatter the others or repeat them. Keep "position" under 150 words and give 2 to 5 short "points".`;

const TurnSchema = z.object({
  position: z.string(),
  points: z.array(z.string()),
});

const MODERATOR_SYSTEM = `You moderate a debate between AI models about a node on a person's thinking canvas. Judge only what the participants said. Consensus means they agree on the main answer, even if details differ.`;

const CheckSchema = z.object({
  consensus: z.boolean(),
  agreements: z.array(z.string()),
  disagreements: z.array(z.string()),
});

const ReportSchema = z.object({
  title: z.string(),
  body: z.string(),
  summary: z.string(),
});

const transcript = (turns: StormTurn[]) =>
  turns
    .map(
      (t) =>
        `### ${t.label}, round ${t.round}\n${t.position}\n${t.points.map((p) => `- ${p}`).join("\n")}`,
    )
    .join("\n\n");

export const labelOf = (p: { provider: string; model: string }, i: number) =>
  `Participant ${i + 1} (${p.provider} ${p.model})`;

export async function storm(
  lookup: ProviderLookup,
  req: StormRequest,
  emit: (e: StormEvent) => void,
): Promise<void> {
  const ctx = branch(req.graph, req.targetId);
  const question = `## Question for the debate\nWhat is the best answer, plan or judgment for the selected node?${req.instruction ? ` The person adds: ${req.instruction}` : ""}`;
  const turns: StormTurn[] = [];
  const rounds = Math.max(1, Math.min(3, req.rounds));
  let consensus = false;

  for (let round = 1; round <= rounds && !consensus; round++) {
    const earlier = transcript(turns);
    // Participants answer a round in parallel, each seeing only earlier rounds.
    const results = await Promise.allSettled(
      req.participants.map((p, i) =>
        ask(lookup(p.provider), {
          model: p.model,
          system: STORM_SYSTEM,
          stablePrefix: ctx.stablePrefix,
          prompt: [
            ctx.focus,
            question,
            earlier ? `## Debate so far\n${earlier}` : "",
            `You are ${labelOf(p, i)}. Round ${round} of ${rounds}.`,
          ]
            .filter(Boolean)
            .join("\n\n"),
          schema: TurnSchema,
          schemaName: "position",
        }),
      ),
    );
    results.forEach((r, i) => {
      const p = req.participants[i]!;
      if (r.status === "rejected") {
        emit({
          type: "error",
          message: `${labelOf(p, i)} failed in round ${round}: ${(r.reason as Error)?.message ?? r.reason}`,
        });
        return;
      }
      const turn: StormTurn = {
        round,
        participant: i,
        label: labelOf(p, i),
        position: r.value.value.position,
        points: r.value.value.points.slice(0, 5),
      };
      turns.push(turn);
      emit({ type: "turn", turn });
    });
    if (!turns.some((t) => t.round === round))
      throw new ProviderError(`Every participant failed in round ${round}.`);

    const { value: check } = await ask(lookup(req.moderator.provider), {
      model: req.moderator.model,
      system: MODERATOR_SYSTEM,
      prompt: `${question}\n\n## Debate so far\n${transcript(turns)}\n\nDid the participants reach consensus in round ${round}? List the main agreements and the disagreements that remain.`,
      schema: CheckSchema,
      schemaName: "consensus_check",
    });
    consensus = check.consensus;
    emit({ type: "check", check: { round, ...check } });
  }

  const { value: report } = await ask(lookup(req.moderator.provider), {
    model: req.moderator.model,
    system: MODERATOR_SYSTEM,
    stablePrefix: ctx.stablePrefix,
    prompt: [
      ctx.focus,
      question,
      `## Debate\n${transcript(turns)}`,
      `Write the report as one node: a short title, a markdown body with the recommended answer, where the models agreed, where they still disagree and why, and what would settle it; and a one-sentence summary. ${consensus ? "They reached consensus." : "They did not reach full consensus."}`,
    ].join("\n\n"),
    schema: ReportSchema,
    schemaName: "storm_report",
  });
  emit({ type: "report", report: { ...report, consensus } });
}

// ---------------------------------------------------------------------------
// Web research

const PLANNER_SYSTEM = `You plan web research for a node on a person's thinking canvas. Write 2 to 4 specific search questions that, answered together, would give the person what they need for the selected node. Each question stands on its own (no "it" or "this"), includes the key names and terms, and covers a different angle.`;

const PlanSchema = z.object({ questions: z.array(z.string()) });

const WRITER_SYSTEM = `You write a research report for a node on a person's thinking canvas, from web findings gathered for you. Use only the findings: no facts from memory.

Score every source from 0 to 100 for how far to trust it on this question: peer-reviewed research, official statistics and primary documents score high; reputable news and expert organizations in the middle; marketing, forums, content farms and undated pages low. Keep a source (kept true) only if the report relies on it and it scores 40 or more. Give a short reason for each score.

The body is markdown: a direct answer first, then the evidence, with each claim followed by its source as a markdown link. Point out where sources disagree and what is still unknown. "quality" is 0 to 100 for how well the kept sources answer the question; explain it in "qualityReason".`;

const ReportResearchSchema = z.object({
  title: z.string(),
  body: z.string(),
  summary: z.string(),
  quality: z.number(),
  qualityReason: z.string(),
  sources: z.array(
    z.object({
      url: z.string(),
      score: z.number(),
      reason: z.string(),
      kept: z.boolean(),
    }),
  ),
});

const clamp = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

export async function research(
  provider: Provider,
  req: ResearchRequest,
  emit: (e: ResearchEvent) => void,
): Promise<ResearchResponse> {
  const ctx = branch(req.graph, req.targetId);
  const steer = req.instruction ? ` The person adds: ${req.instruction}` : "";
  const { value: plan } = await ask(provider, {
    model: req.model,
    system: PLANNER_SYSTEM,
    stablePrefix: ctx.stablePrefix,
    prompt: `${ctx.focus}\n\n## Task\nPlan the research for the selected node.${steer}`,
    schema: PlanSchema,
    schemaName: "research_plan",
  });
  const questions = plan.questions.filter((q) => q.trim()).slice(0, 4);
  if (!questions.length)
    throw new ProviderError("The planner did not return any questions.");
  emit({ type: "plan", questions });

  const findings = await Promise.allSettled(
    questions.map(async (question) => {
      const found = await provider.webSearch({ model: req.model, question });
      emit({ type: "searched", question, pages: found.pages.length });
      return { question, ...found };
    }),
  );
  const ok = findings.flatMap((f) =>
    f.status === "fulfilled" ? [f.value] : [],
  );
  if (!ok.length) {
    const why = findings.find((f) => f.status === "rejected") as
      | PromiseRejectedResult
      | undefined;
    throw new ProviderError(
      `Web search failed: ${(why?.reason as Error)?.message ?? "no results"}`,
    );
  }

  const pages = new Map<string, WebPage>();
  for (const f of ok) for (const p of f.pages) pages.set(p.url, p);
  const { value } = await ask(provider, {
    model: req.model,
    system: WRITER_SYSTEM,
    stablePrefix: ctx.stablePrefix,
    prompt: [
      ctx.focus,
      `## Research question\nWhat does the person need to know for the selected node?${steer}`,
      ...ok.map(
        (f) =>
          `## Findings for: ${f.question}\n${f.text}\n\nPages used:\n${f.pages.map((p) => `- ${p.title}: ${p.url}`).join("\n") || "(none listed)"}`,
      ),
      "Write the report. Score every page listed above.",
    ].join("\n\n"),
    schema: ReportResearchSchema,
    schemaName: "research_report",
  });

  // Keep only scores for pages the search really returned, and list unscored pages as dropped.
  const scored = new Map(
    value.sources.filter((s) => pages.has(s.url)).map((s) => [s.url, s]),
  );
  const sources = [...pages.values()].map((p) => {
    const s = scored.get(p.url);
    return {
      url: p.url,
      title: p.title,
      score: s ? clamp(s.score) : 0,
      reason: s?.reason ?? "Not scored by the writer.",
      kept: !!s?.kept && clamp(s.score) >= 40,
    };
  });
  sources.sort((a, b) => Number(b.kept) - Number(a.kept) || b.score - a.score);
  return {
    title: value.title,
    body: value.body,
    summary: value.summary,
    quality: clamp(value.quality),
    qualityReason: value.qualityReason,
    questions,
    sources,
  };
}
