import Anthropic from "@anthropic-ai/sdk";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { z } from "zod";
import { ExpandError, expandNode } from "./expand.ts";

/**
 * Small API server. It holds the Anthropic credentials so they never reach the
 * browser. Vite proxies /api here during development.
 */

const PORT = Number(process.env.PORT ?? 8787);
const MAX_BODY_BYTES = 5 * 1024 * 1024;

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
    edges: z.array(z.object({ id: z.string(), source: z.string(), target: z.string() })),
  }),
  targetId: z.string(),
  mode: z.enum(["breakdown", "generative"]),
  instruction: z.string().max(2000).optional(),
});

// Resolves credentials from ANTHROPIC_API_KEY, or an `ant auth login` profile.
const client = new Anthropic();

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new ExpandError("Request too large.", 413);
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new ExpandError("Body is not valid JSON.", 400);
  }
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

const server = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url === "/api/health") return send(res, 200, { ok: true });
    if (req.method !== "POST" || req.url !== "/api/expand") return send(res, 404, { error: "Not found" });

    const parsed = ExpandRequestSchema.safeParse(await readJson(req));
    if (!parsed.success) return send(res, 400, { error: "Invalid request", issues: parsed.error.issues });

    const result = await expandNode(client, parsed.data);
    send(res, 200, result);
  } catch (err) {
    if (err instanceof ExpandError) return send(res, err.status, { error: err.message });
    if (err instanceof Anthropic.AuthenticationError) {
      return send(res, 401, { error: "No valid Anthropic credentials. Run `ant auth login` or set ANTHROPIC_API_KEY." });
    }
    if (err instanceof Anthropic.RateLimitError) return send(res, 429, { error: "Rate limited. Try again shortly." });
    if (err instanceof Anthropic.APIError) return send(res, 502, { error: `Claude API error: ${err.message}` });
    console.error(err);
    send(res, 500, { error: "Unexpected server error." });
  }
});

server.listen(PORT, () => console.log(`nodestorm api on http://localhost:${PORT}`));
