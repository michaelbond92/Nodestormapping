import { useRef, useState } from "react";
import type {
  ClarifyQuestion,
  ModelRef,
  ResearchResponse,
  StormCheck,
  StormTurn,
} from "../shared/features.ts";
import type { ExpandMode, GeneratedChild } from "../shared/types.ts";
import { requestClarify, streamResearch, streamStorm } from "./api.ts";
import { tidyLayout } from "./layout.ts";
import type { ModelChoice, ProviderInfo } from "./providers.ts";
import { toGraph, useMap } from "./store.ts";
import type { ExpandOutcome } from "./useExpand.ts";

const errText = (err: unknown) =>
  err instanceof Error ? err.message : String(err);

async function tidy() {
  const { nodes, edges, setPositions } = useMap.getState();
  setPositions(await tidyLayout(nodes, edges));
}

const child = (
  title: string,
  body: string,
  summary: string,
  kind: GeneratedChild["kind"],
): GeneratedChild => ({ title, body, summary, kind, citations: [] });

// ---------------------------------------------------------------------------

/**
 * Decision mode: the model asks a few questions first. Each answer becomes a
 * pinned decision node, chained under the selected node, and the expansion
 * runs on the last one, so the answers stay binding for the whole branch.
 */
export function AskFirst({
  nodeId,
  choice,
  mode,
  instruction,
  expand,
  onDone,
}: {
  nodeId: string;
  choice: ModelChoice;
  mode: ExpandMode;
  instruction: string;
  expand: (targetId: string) => Promise<ExpandOutcome>;
  onDone: (outcome: ExpandOutcome) => void;
}) {
  const [questions, setQuestions] = useState<ClarifyQuestion[] | null>(null);
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [other, setOther] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const askQuestions = async () => {
    setBusy(true);
    setError(null);
    try {
      const { nodes, edges } = useMap.getState();
      const res = await requestClarify({
        graph: toGraph(nodes, edges),
        targetId: nodeId,
        provider: choice.provider,
        model: choice.model,
        mode,
        ...(instruction.trim() ? { instruction: instruction.trim() } : {}),
      });
      if (!res.questions.length)
        setError("No questions needed. Expand directly.");
      setQuestions(res.questions);
      setAnswers({});
      setOther({});
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  const answerOf = (i: number) =>
    answers[i] === "__other" ? (other[i] ?? "").trim() : answers[i];

  const submit = async () => {
    if (!questions) return;
    const chain = questions.flatMap((q, i) => {
      const a = answerOf(i);
      return a
        ? [
            child(
              a,
              `**${q.question}**\n\n${a}`,
              `${q.question} ${a}`,
              "decision",
            ),
          ]
        : [];
    });
    if (!chain.length) return setError("Answer at least one question.");
    setBusy(true);
    const ids = useMap.getState().addChain(nodeId, chain);
    setQuestions(null);
    const outcome = await expand(ids.at(-1)!);
    setBusy(false);
    onDone(outcome);
  };

  if (!questions)
    return (
      <>
        <button disabled={busy} onClick={askQuestions}>
          {busy ? "Thinking of questions…" : "Ask me first"}
        </button>
        {error && <p className="error">{error}</p>}
      </>
    );

  return (
    <div className="ask-first">
      {questions.map((q, i) => (
        <fieldset key={i}>
          <legend>{q.question}</legend>
          <p className="muted">{q.why}</p>
          {[...q.options, "__other"].map((o) => (
            <label key={o} className="check">
              <input
                type="radio"
                name={`q${i}`}
                checked={answers[i] === o}
                onChange={() => setAnswers({ ...answers, [i]: o })}
              />
              {o === "__other" ? (
                <input
                  placeholder="Other"
                  value={other[i] ?? ""}
                  onFocus={() => setAnswers({ ...answers, [i]: o })}
                  onChange={(e) => setOther({ ...other, [i]: e.target.value })}
                />
              ) : (
                o
              )}
            </label>
          ))}
        </fieldset>
      ))}
      <div className="row">
        <button className="primary" disabled={busy} onClick={submit}>
          {busy ? "Expanding…" : "Expand with my answers"}
        </button>
        <button disabled={busy} onClick={() => setQuestions(null)}>
          Cancel
        </button>
      </div>
      {error && <p className="error">{error}</p>}
    </div>
  );
}

// ---------------------------------------------------------------------------

/** Pick 2 to 4 models, let them debate the node, and add the moderator's report as a child. */
export function StormPanel({
  nodeId,
  providers,
  choice,
}: {
  nodeId: string;
  providers: ProviderInfo[];
  choice: ModelChoice;
}) {
  const usable = providers.filter((p) => !p.unavailableReason);
  const defaults = (): ModelRef[] => {
    const picks = usable.map((p) => ({
      provider: p.id,
      model: p.defaultModel,
    }));
    // With one provider, debate two of its models.
    if (picks.length === 1 && usable[0]!.models.length > 1)
      picks.push({ provider: usable[0]!.id, model: usable[0]!.models[1]!.id });
    return picks.slice(0, 3);
  };
  const [participants, setParticipants] = useState<ModelRef[]>(defaults);
  const [rounds, setRounds] = useState(2);
  const [steer, setSteer] = useState("");
  const [turns, setTurns] = useState<StormTurn[]>([]);
  const [checks, setChecks] = useState<StormCheck[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const run = async () => {
    setBusy(true);
    setTurns([]);
    setChecks([]);
    setErrors([]);
    abort.current = new AbortController();
    const { nodes, edges } = useMap.getState();
    try {
      await streamStorm(
        {
          graph: toGraph(nodes, edges),
          targetId: nodeId,
          participants,
          moderator: choice,
          rounds,
          ...(steer.trim() ? { instruction: steer.trim() } : {}),
        },
        (e) => {
          if (e.type === "turn") setTurns((t) => [...t, e.turn]);
          if (e.type === "check") setChecks((c) => [...c, e.check]);
          if (e.type === "error") setErrors((x) => [...x, e.message]);
          if (e.type === "report") {
            const r = e.report;
            useMap
              .getState()
              .addChildren(nodeId, [
                child(
                  r.title,
                  `${r.body}\n\n_Storm between ${participants.length} models, ${r.consensus ? "consensus reached" : "no full consensus"}._`,
                  r.summary,
                  "note",
                ),
              ]);
            void tidy();
          }
        },
        abort.current.signal,
      );
    } catch (err) {
      if (!abort.current.signal.aborted) setErrors((x) => [...x, errText(err)]);
    } finally {
      setBusy(false);
    }
  };

  const setAt = (i: number, value: string) => {
    const [provider, model] = value.split("|") as [
      ModelRef["provider"],
      string,
    ];
    setParticipants(
      participants.map((p, j) => (j === i ? { provider, model } : p)),
    );
  };

  const options = usable.flatMap((p) =>
    p.models.map((m) => ({
      value: `${p.id}|${m.id}`,
      label: `${p.label}: ${m.label}`,
    })),
  );

  return (
    <div className="feature">
      {participants.map((p, i) => (
        <div className="row" key={i}>
          <select
            aria-label={`Participant ${i + 1}`}
            value={`${p.provider}|${p.model}`}
            onChange={(e) => setAt(i, e.target.value)}
          >
            {options.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          {participants.length > 2 && (
            <button
              aria-label="Remove participant"
              onClick={() =>
                setParticipants(participants.filter((_, j) => j !== i))
              }
            >
              ×
            </button>
          )}
        </div>
      ))}
      <div className="row">
        {participants.length < 4 && options.length > 0 && (
          <button
            onClick={() =>
              setParticipants([
                ...participants,
                participants[0] ?? defaults()[0]!,
              ])
            }
          >
            Add model
          </button>
        )}
        <label>
          Rounds
          <select
            value={rounds}
            onChange={(e) => setRounds(Number(e.target.value))}
          >
            {[1, 2, 3].map((n) => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
      </div>
      <input
        placeholder="Optional question to debate"
        value={steer}
        onChange={(e) => setSteer(e.target.value)}
      />
      <div className="row">
        <button
          className="primary"
          disabled={busy || participants.length < 2}
          onClick={run}
        >
          {busy ? "Debating…" : "Start storm"}
        </button>
        {busy && <button onClick={() => abort.current?.abort()}>Stop</button>}
      </div>
      <p className="muted">
        The model chosen above moderates and writes the report node.
      </p>
      {turns.length > 0 && (
        <ol className="storm-log">
          {turns.map((t, i) => (
            <li key={i}>
              <strong>
                Round {t.round}, {t.label}
              </strong>
              <p>{t.position}</p>
            </li>
          ))}
          {checks.map((c) => (
            <li key={`c${c.round}`} className="muted">
              After round {c.round}: {c.consensus ? "consensus" : "still split"}
              {c.disagreements.length ? ` (${c.disagreements.join("; ")})` : ""}
            </li>
          ))}
        </ol>
      )}
      {errors.map((e, i) => (
        <p className="error" key={i}>
          {e}
        </p>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------------------

export function researchBody(r: ResearchResponse): string {
  const kept = r.sources.filter((s) => s.kept);
  const dropped = r.sources.filter((s) => !s.kept);
  const line = (s: ResearchResponse["sources"][number]) =>
    `- [${s.title}](${s.url}) (${s.score}/100): ${s.reason}`;
  return [
    r.body,
    `**Quality ${r.quality}/100.** ${r.qualityReason}`,
    `**Questions searched**\n${r.questions.map((q) => `- ${q}`).join("\n")}`,
    kept.length ? `**Sources kept**\n${kept.map(line).join("\n")}` : "",
    dropped.length
      ? `**Sources dropped**\n${dropped.map(line).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Research the node on the web with the chosen provider and add a cited report node. */
export function ResearchPanel({
  nodeId,
  choice,
}: {
  nodeId: string;
  choice: ModelChoice;
}) {
  const [steer, setSteer] = useState("");
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    setLog([]);
    setError(null);
    const { nodes, edges } = useMap.getState();
    try {
      await streamResearch(
        {
          graph: toGraph(nodes, edges),
          targetId: nodeId,
          provider: choice.provider,
          model: choice.model,
          ...(steer.trim() ? { instruction: steer.trim() } : {}),
        },
        (e) => {
          if (e.type === "plan")
            setLog([`Searching ${e.questions.length} questions…`]);
          if (e.type === "searched")
            setLog((l) => [...l, `${e.question}: ${e.pages} pages`]);
          if (e.type === "error") setError(e.message);
          if (e.type === "done") {
            const r = e.result;
            useMap
              .getState()
              .addChildren(nodeId, [
                child(r.title, researchBody(r), r.summary, "note"),
              ]);
            setLog((l) => [
              ...l,
              `Added the report: quality ${r.quality}/100, ${r.sources.filter((s) => s.kept).length} of ${r.sources.length} sources kept.`,
            ]);
            void tidy();
          }
        },
      );
    } catch (err) {
      setError(errText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="feature">
      <input
        placeholder="Optional focus, e.g. only peer-reviewed studies"
        value={steer}
        onChange={(e) => setSteer(e.target.value)}
      />
      <button className="primary" disabled={busy} onClick={run}>
        {busy ? "Researching…" : "Research on the web"}
      </button>
      <ul className="storm-log">
        {log.map((l, i) => (
          <li key={i} className="muted">
            {l}
          </li>
        ))}
      </ul>
      {error && <p className="error">{error}</p>}
    </div>
  );
}
