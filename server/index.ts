import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { z } from "zod";
import { loadLocalEnv } from "./env.ts";
import { defaultVoices, writeScript } from "./audio.ts";
import { defaultEmbedder } from "./embeddings.ts";
import { expandNode } from "./expand.ts";
import { fetchPage } from "./fetchUrl.ts";
import { assistant, clarify, research, storm } from "./features.ts";
import { defaultProviders, describeProviders } from "./providers/index.ts";
import { ProviderError } from "./providers/types.ts";
import { refuseReason } from "./requestGuard.ts";

/**
 * Small local API server. It holds API keys so they never reach the browser.
 * Vite proxies /api here during development. It listens on 127.0.0.1 only and
 * rejects requests that do not come from the app itself (see requestGuard.ts).
 */

loadLocalEnv();

const PORT = Number(process.env.PORT ?? 8787);
// Sources travel with each expand request, so allow room for a few long documents.
const MAX_BODY_BYTES = 25 * 1024 * 1024;
const providers = defaultProviders();
const embedder = defaultEmbedder();
const voices = defaultVoices();

const NodeSchema = z.object({
  id: z.string(),
  title: z.string(),
  body: z.string(),
  summary: z.string(),
  kind: z.enum(["idea", "question", "goal", "constraint", "decision", "note"]),
  pinned: z.boolean(),
  createdAt: z.number(),
  sourceIds: z.array(z.string()).optional(),
  citations: z
    .array(
      z.object({
        passageId: z.string(),
        quote: z.string(),
        pinned: z.boolean().optional(),
      }),
    )
    .optional(),
});

const SourceSchema = z.object({
  id: z.string(),
  title: z.string(),
  origin: z.string(),
  kind: z.enum(["pdf", "text", "markdown", "url", "docx", "csv", "image"]),
  addedAt: z.number(),
  passages: z.array(
    z.object({
      id: z.string(),
      index: z.number(),
      text: z.string(),
      vector: z.array(z.number()).optional(),
    }),
  ),
  embeddingModel: z.string().optional(),
});

const GraphSchema = z.object({
  nodes: z.array(NodeSchema),
  edges: z.array(
    z.object({ id: z.string(), source: z.string(), target: z.string() }),
  ),
});

const ProviderIdSchema = z.enum(["anthropic", "openai", "gemini"]);

const ExpandRequestSchema = z.object({
  graph: GraphSchema,
  targetId: z.string(),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  mode: z.enum(["breakdown", "generative"]),
  instruction: z.string().max(2000).optional(),
  sources: z.array(SourceSchema).optional(),
  sourceOnly: z.boolean().optional(),
});

const FetchUrlSchema = z.object({ url: z.string().min(1).max(4000) });

const ScriptRequestSchema = z.object({
  graph: GraphSchema,
  nodeId: z.string(),
  provider: ProviderIdSchema,
  model: z.string().min(1),
  format: z.enum(["deep-dive", "brief", "debate"]),
  length: z.enum(["short", "default", "long"]),
  focus: z.string().max(2000).optional(),
  sources: z.array(SourceSchema).optional(),
});

const SpeakSchema = z.object({
  voiceProvider: z.enum(["openai", "gemini"]),
  speaker: z.enum(["A", "B"]),
  format: z.enum(["deep-dive", "brief", "debate"]),
  text: z.string().min(1).max(4000),
});

const OcrSchema = z.object({
  provider: ProviderIdSchema,
  model: z.string().min(1),
  pngBase64: z
    .string()
    .min(1)
    .max(20 * 1024 * 1024),
});

const EmbedSchema = z.object({
  texts: z.array(z.string().max(20_000)).min(1).max(2_000),
  kind: z.enum(["document", "query"]),
});

const ModelRefSchema = z.object({
  provider: ProviderIdSchema,
  model: z.string().min(1),
});

const ClarifySchema = ModelRefSchema.extend({
  graph: GraphSchema,
  targetId: z.string(),
  mode: z.enum(["breakdown", "generative"]),
  instruction: z.string().max(2000).optional(),
});

const AssistantSchema = ModelRefSchema.extend({
  graph: GraphSchema,
  selectedId: z.string().optional(),
  messages: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        text: z.string().max(20_000),
      }),
    )
    .min(1)
    .max(200),
});

const StormSchema = z.object({
  graph: GraphSchema,
  targetId: z.string(),
  participants: z.array(ModelRefSchema).min(2).max(4),
  moderator: ModelRefSchema,
  rounds: z.number().int().min(1).max(3),
  instruction: z.string().max(2000).optional(),
});

const ResearchSchema = ModelRefSchema.extend({
  graph: GraphSchema,
  targetId: z.string(),
  instruction: z.string().max(2000).optional(),
});

/** The provider, or a ProviderError with a 503 when it is not set up. */
async function ready(id: z.infer<typeof ProviderIdSchema>) {
  const provider = providers.get(id)!;
  const reason = await provider.unavailableReason();
  if (reason)
    throw new ProviderError(`${provider.label} is not set up: ${reason}`, 503);
  return provider;
}

/** Stream progress as newline-delimited JSON. Errors after the first line go in the stream. */
async function streamNdjson(
  res: ServerResponse,
  run: (emit: (event: unknown) => void) => Promise<void>,
) {
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    "content-type": "application/x-ndjson",
  });
  const emit = (event: unknown) => res.write(`${JSON.stringify(event)}\n`);
  try {
    await run(emit);
  } catch (err) {
    emit({ type: "error", message: describeError(err).message });
  }
  res.end();
}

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

const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "cross-origin-resource-policy": "same-origin",
};

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "content-type": "application/json",
  });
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
    const refused = refuseReason(req);
    if (refused) return send(res, 403, { error: refused });
    if (req.method === "GET" && req.url === "/api/health")
      return send(res, 200, { ok: true });
    if (req.method === "GET" && req.url === "/api/providers")
      return send(res, 200, await describeProviders(providers));
    if (req.method === "GET" && req.url === "/api/embeddings")
      return send(res, 200, { model: embedder?.model ?? null });
    if (req.method === "POST" && req.url === "/api/embed") {
      if (!embedder)
        return send(res, 503, {
          error: "Meaning search needs OPENAI_API_KEY or GEMINI_API_KEY.",
        });
      const body = EmbedSchema.safeParse(await readJson(req));
      if (!body.success) return send(res, 400, { error: "Invalid request" });
      const vectors = await embedder.embed(body.data.texts, body.data.kind);
      return send(res, 200, { model: embedder.model, vectors });
    }
    if (req.method === "GET" && req.url === "/api/audio/voices")
      return send(
        res,
        200,
        [...voices.values()].map((v) => ({ id: v.id, label: v.label })),
      );
    if (req.method === "POST" && req.url === "/api/audio/script") {
      const body = ScriptRequestSchema.safeParse(await readJson(req));
      if (!body.success)
        return send(res, 400, {
          error: "Invalid request",
          issues: body.error.issues,
        });
      const provider = providers.get(body.data.provider)!;
      const reason = await provider.unavailableReason();
      if (reason)
        return send(res, 503, {
          error: `${provider.label} is not set up: ${reason}`,
        });
      return send(res, 200, await writeScript(provider, body.data));
    }
    if (req.method === "POST" && req.url === "/api/audio/speak") {
      const body = SpeakSchema.safeParse(await readJson(req));
      if (!body.success) return send(res, 400, { error: "Invalid request" });
      const voice = voices.get(body.data.voiceProvider);
      if (!voice)
        return send(res, 503, {
          error: "Audio needs OPENAI_API_KEY or GEMINI_API_KEY in .env.local.",
        });
      const pcm = await voice.speak(body.data);
      return send(res, 200, { pcmBase64: Buffer.from(pcm).toString("base64") });
    }
    if (req.method === "POST" && req.url === "/api/ocr") {
      const body = OcrSchema.safeParse(await readJson(req));
      if (!body.success) return send(res, 400, { error: "Invalid request" });
      const provider = providers.get(body.data.provider)!;
      const reason = await provider.unavailableReason();
      if (reason)
        return send(res, 503, {
          error: `${provider.label} is not set up: ${reason}`,
        });
      return send(
        res,
        200,
        await provider.transcribe({
          model: body.data.model,
          pngBase64: body.data.pngBase64,
        }),
      );
    }
    if (req.method === "POST" && req.url === "/api/clarify") {
      const body = ClarifySchema.safeParse(await readJson(req));
      if (!body.success) return send(res, 400, { error: "Invalid request" });
      return send(
        res,
        200,
        await clarify(await ready(body.data.provider), body.data),
      );
    }
    if (req.method === "POST" && req.url === "/api/assistant") {
      const body = AssistantSchema.safeParse(await readJson(req));
      if (!body.success) return send(res, 400, { error: "Invalid request" });
      return send(
        res,
        200,
        await assistant(await ready(body.data.provider), body.data),
      );
    }
    if (req.method === "POST" && req.url === "/api/storm") {
      const body = StormSchema.safeParse(await readJson(req));
      if (!body.success) return send(res, 400, { error: "Invalid request" });
      const data = body.data;
      for (const p of [...data.participants, data.moderator])
        await ready(p.provider);
      return streamNdjson(res, (emit) =>
        storm((id) => providers.get(id as never)!, data, emit),
      );
    }
    if (req.method === "POST" && req.url === "/api/research") {
      const body = ResearchSchema.safeParse(await readJson(req));
      if (!body.success) return send(res, 400, { error: "Invalid request" });
      const provider = await ready(body.data.provider);
      return streamNdjson(res, async (emit) => {
        const result = await research(provider, body.data, emit);
        emit({ type: "done", result });
      });
    }
    if (req.method === "POST" && req.url === "/api/fetch-url") {
      const body = FetchUrlSchema.safeParse(await readJson(req));
      if (!body.success) return send(res, 400, { error: "Send a url." });
      return send(res, 200, await fetchPage(body.data.url));
    }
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

    send(res, 200, await expandNode(provider, parsed.data, {}, embedder));
  } catch (err) {
    const { status, message } = describeError(err);
    send(res, status, { error: message });
  }
});

// Always loopback. Do not change this to 0.0.0.0: this server holds your API keys.
server.listen(PORT, "127.0.0.1", () =>
  console.log(`branchmap api on http://localhost:${PORT}`),
);
