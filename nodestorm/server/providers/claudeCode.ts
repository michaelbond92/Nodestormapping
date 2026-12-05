import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyUsage,
  ProviderError,
  TRANSCRIBE_PROMPT,
  uniquePages,
  WEB_SEARCH_PROMPT,
  type WebPage,
  readItem,
  type GenerateRequest,
  type Provider,
} from "./types.ts";

/**
 * Runs Claude Code headless (`claude -p`) on this computer, so requests use the
 * subscription you are logged in with (for example Claude Max) instead of an API key.
 * For personal, local use only: it shells out to your own Claude Code install.
 *
 * read_node works through files: every node is written to nodes/<id>.md in a temp
 * folder, and Claude Code may use only its Read tool, only in that folder.
 */

export interface RunResult {
  stdout: string;
  stderr: string;
  code: number | null;
}

export type RunClaude = (
  args: string[],
  opts: {
    stdin: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeoutMs: number;
  },
) => Promise<RunResult>;

const TRANSCRIPT_SCHEMA = {
  type: "object",
  properties: { text: { type: "string" } },
  required: ["text"],
  additionalProperties: false,
};

const WEB_SCHEMA = {
  type: "object",
  properties: {
    text: { type: "string" },
    pages: {
      type: "array",
      items: {
        type: "object",
        properties: { url: { type: "string" }, title: { type: "string" } },
        required: ["url", "title"],
        additionalProperties: false,
      },
    },
  },
  required: ["text", "pages"],
  additionalProperties: false,
};

const CLAUDE_BIN = () => process.env.CLAUDE_BIN || "claude";
const TIMEOUT_MS = 5 * 60_000;

export const runClaude: RunClaude = (args, { stdin, cwd, env, timeoutMs }) =>
  new Promise((resolve, reject) => {
    const child = spawn(CLAUDE_BIN(), args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    // SIGINT lets Claude Code end the turn cleanly before exiting.
    const timer = setTimeout(() => child.kill("SIGINT"), timeoutMs);
    child.stdout.on("data", (d: Buffer) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, code });
    });
    child.stdin.end(stdin);
  });

/** Claude Code must not pick up an API key from this server's environment, or it would bill that key instead of the subscription. */
function subscriptionEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  return env;
}

const READ_INSTRUCTIONS = `

To read an earlier step in full, use the Read tool on nodes/<id>.md in the current folder, where <id> is the id shown in brackets or a source passage id. Only do this when a summary leaves out a detail you need. Do not use any other tool, and do not read files outside nodes/.`;

const SEARCH_INSTRUCTIONS = `

Source passages are files in nodes/ named <passage id>.md. You may also use the Grep tool, only for this: to find passages about a topic you were not given, grep nodes/ for a few keywords, then Read the passages it finds. Do not Grep or Read outside nodes/.`;

export function claudeCodeProvider(run: RunClaude = runClaude): Provider {
  let available: Promise<string | null> | null = null;
  return {
    id: "claude-code",
    label: "Claude Code (subscription)",
    models: [
      { id: "opus", label: "Opus (latest)" },
      { id: "sonnet", label: "Sonnet (latest)" },
      { id: "haiku", label: "Haiku (latest)" },
    ],
    defaultModel: "opus",
    unavailableReason() {
      available ??= run(["--version"], {
        stdin: "",
        cwd: tmpdir(),
        env: subscriptionEnv(),
        timeoutMs: 15_000,
      }).then(
        (r) =>
          r.code === 0
            ? null
            : "Claude Code did not start. Run `claude` once to log in.",
        () => "Claude Code is not installed or not on PATH (set CLAUDE_BIN).",
      );
      return available;
    },
    async webSearch(req) {
      const dir = await mkdtemp(join(tmpdir(), "nodestorm-web-"));
      try {
        const result = await run(
          [
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--json-schema",
            JSON.stringify(WEB_SCHEMA),
            "--model",
            req.model,
            "--tools",
            "WebSearch,WebFetch",
            "--allowedTools",
            "WebSearch,WebFetch",
            "--permission-mode",
            "dontAsk",
            "--strict-mcp-config",
            "--disable-slash-commands",
            "--no-session-persistence",
            "--max-turns",
            "12",
          ],
          {
            stdin: `${WEB_SEARCH_PROMPT(req.question)}\n\nPut your findings in "text" and every page you relied on in "pages".`,
            cwd: dir,
            env: subscriptionEnv(),
            timeoutMs: TIMEOUT_MS,
          },
        );
        const parsed = parseStream(result);
        const out = parsed.output as { text?: unknown; pages?: unknown };
        const pages = Array.isArray(out.pages)
          ? (out.pages as WebPage[]).filter(
              (p) => typeof p?.url === "string" && typeof p?.title === "string",
            )
          : [];
        return {
          text: typeof out.text === "string" ? out.text.trim() : "",
          pages: uniquePages(pages),
          usage: parsed.usage,
        };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async transcribe(req) {
      const dir = await mkdtemp(join(tmpdir(), "nodestorm-ocr-"));
      try {
        await writeFile(
          join(dir, "page.png"),
          Buffer.from(req.pngBase64, "base64"),
        );
        const result = await run(
          [
            "-p",
            "--output-format",
            "stream-json",
            "--verbose",
            "--json-schema",
            JSON.stringify(TRANSCRIPT_SCHEMA),
            "--model",
            req.model,
            "--tools",
            "Read",
            "--allowedTools",
            "Read",
            "--permission-mode",
            "dontAsk",
            "--strict-mcp-config",
            "--disable-slash-commands",
            "--no-session-persistence",
            "--max-turns",
            "3",
          ],
          {
            stdin: `Use the Read tool on page.png in the current folder. ${TRANSCRIBE_PROMPT} Put the transcription in the "text" field.`,
            cwd: dir,
            env: subscriptionEnv(),
            timeoutMs: TIMEOUT_MS,
          },
        );
        const parsed = parseStream(result);
        const text = (parsed.output as { text?: unknown }).text;
        return {
          text: typeof text === "string" ? text.trim() : "",
          usage: parsed.usage,
        };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async generate(req: GenerateRequest) {
      const dir = await mkdtemp(join(tmpdir(), "nodestorm-"));
      try {
        await mkdir(join(dir, "nodes"));
        const ids = [
          ...req.graph.nodes.map((n) => n.id),
          ...(req.sources ?? []).flatMap((s) => s.passages.map((p) => p.id)),
        ];
        await Promise.all(
          ids.map((id) =>
            writeFile(join(dir, "nodes", `${id}.md`), readItem(req, id) ?? ""),
          ),
        );
        const systemFile = join(dir, "system.md");
        const canSearch = !!req.sources?.length;
        await writeFile(
          systemFile,
          req.system +
            READ_INSTRUCTIONS +
            (canSearch ? SEARCH_INSTRUCTIONS : ""),
        );
        // Grep stands in for search_sources: Claude Code can't call this server's tools.
        const tools = canSearch ? "Read,Grep" : "Read";

        const args = [
          "-p",
          "--output-format",
          "stream-json",
          "--verbose",
          "--json-schema",
          JSON.stringify(req.schema),
          "--model",
          req.model,
          "--system-prompt-file",
          systemFile,
          "--tools",
          tools,
          "--allowedTools",
          tools,
          "--permission-mode",
          "dontAsk",
          "--strict-mcp-config",
          "--disable-slash-commands",
          "--no-session-persistence",
          "--max-turns",
          String(req.maxToolRounds + 2),
        ];
        const result = await run(args, {
          stdin: `${req.stablePrefix}\n\n${req.prompt}`,
          cwd: dir,
          env: subscriptionEnv(),
          timeoutMs: TIMEOUT_MS,
        });
        return parseStream(result);
      } catch (err) {
        if (err instanceof ProviderError) throw err;
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "ENOENT")
          throw new ProviderError(
            "Claude Code is not installed or not on PATH (set CLAUDE_BIN).",
            503,
          );
        throw err;
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

interface StreamLine {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: string;
  structured_output?: unknown;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
  message?: {
    content?: Array<{
      type?: string;
      name?: string;
      input?: { file_path?: string };
    }>;
  };
}

export function parseStream(result: RunResult) {
  const nodesRead: string[] = [];
  let final: StreamLine | null = null;
  for (const raw of result.stdout.split("\n")) {
    if (!raw.trim()) continue;
    let line: StreamLine;
    try {
      line = JSON.parse(raw) as StreamLine;
    } catch {
      continue;
    }
    if (line.type === "assistant") {
      for (const block of line.message?.content ?? []) {
        const match =
          block.type === "tool_use" && block.name === "Read"
            ? block.input?.file_path?.match(/nodes[\\/]([^\\/]+)\.md$/)
            : null;
        if (match?.[1]) nodesRead.push(match[1]);
      }
    }
    if (line.type === "result") final = line;
  }

  if (!final) {
    const why =
      result.stderr.trim().split("\n").slice(-3).join(" ") ||
      `exit code ${result.code}`;
    throw new ProviderError(`Claude Code returned no result: ${why}`);
  }
  if (final.is_error || final.structured_output === undefined) {
    throw new ProviderError(
      `Claude Code did not return an answer: ${final.result ?? final.subtype ?? "unknown error"}`,
    );
  }
  const usage = emptyUsage();
  usage.inputTokens = final.usage?.input_tokens ?? 0;
  usage.outputTokens = final.usage?.output_tokens ?? 0;
  usage.cacheReadTokens = final.usage?.cache_read_input_tokens ?? 0;
  usage.cacheWriteTokens = final.usage?.cache_creation_input_tokens ?? 0;
  if (final.total_cost_usd !== undefined) usage.costUsd = final.total_cost_usd;
  return { output: final.structured_output, nodesRead, usage };
}
