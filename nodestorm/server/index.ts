import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { z } from "zod";
import { loadLocalEnv } from "./env.ts";
import { expandNode } from "./expand.ts";
import { defaultProviders, describeProviders } from "./providers/index.ts";
import { ProviderError } from "./providers/types.ts";

/**
 * Small local API server. It holds API keys and runs Claude Code, so neither
 * reaches the browser. Vite proxies /api here during development.
 * It listens on localhost only: the Claude Code provider uses your personal subscription.
 */

loadLocalEnv();

const PORT = Number(process.env.PORT ?? 8787);
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const providers = defaultProviders();

const NodeSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  summary: z.string(),
  kind: z.enum(["idea", "question", "goal", "constraint", "decision", "note"]),
  pinned: z.boolean(),
  createdAt: z.number(),
});

const ExpandRequestSchema = z.object({
  graph: z.object({
    nodes: z.array(NodeSchema),
    edges: z.array(
      z.object({ id: z.string(), source: z.string(), target: z.string() }),
    ),
  }),
  targetId: z.string(),
  provider: z.enum(["claude-code", "anthropic", "openai", "gemini"]),
  model: z.string().min(1),
  mode: z.enum(["breakdown", "generative"]),
  instruction: z.string().max(2000).optional(),
});

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES)
      throw new ProviderError("Request too large.", 413);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ProviderError("Body is not valid JSON.", 400);
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** Map an SDK error to a status and a message without leaking request details. */
function describeError(err: unknown): { status: number; message: string } {
  if (err instanceof ProviderError)
    return { status: err.status, message: err.message };
  const status = (err as { status?: unknown }).status;
  if (typeof status === "number") {
    if (status === 401 || status === 403)
      return {
        status: 401,
        message: "The provider rejected the API key. Check .env.local.",
      };
    if (status === 429)
      return {
        status: 429,
        message: "Rate limited by the provider. Try again shortly.",
      };
    if (status === 404)
      return { status: 400, message: "The provider does not know that model." };
    return {
      status: 502,
      message: `Provider error (${status}): ${(err as Error).message}`,
    };
  }
  console.error(err);
  return { status: 500, message: "Unexpected server error." };
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/api/health")
      return send(res, 200, { ok: true });
    if (req.method === "GET" && req.url === "/api/providers")
      return send(res, 200, await describeProviders(providers));
    if (req.method !== "POST" || req.url !== "/api/expand")
      return send(res, 404, { error: "Not found" });

    const parsed = ExpandRequestSchema.safeParse(await readJson(req));
    if (!parsed.success)
      return send(res, 400, {
        error: "Invalid request",
        issues: parsed.error.issues,
      });

    const provider = providers.get(parsed.data.provider)!;
    const reason = await provider.unavailableReason();
    if (reason)
      return send(res, 503, {
        error: `${provider.label} is not set up: ${reason}`,
      });

    send(res, 200, await expandNode(provider, parsed.data));
  } catch (err) {
    const { status, message } = describeError(err);
    send(res, status, { error: message });
  }
});

server.listen(PORT, "127.0.0.1", () =>
  console.log(`nodestorm api on http://localhost:${PORT}`),
);
