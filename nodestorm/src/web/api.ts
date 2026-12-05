import type { ExpandRequest, ExpandResponse } from "../shared/types.ts";

export async function requestExpand(
  req: ExpandRequest,
): Promise<ExpandResponse> {
  const res = await fetch("/api/expand", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(req),
  });
  const body = (await res
    .json()
    .catch(() => ({}))) as Partial<ExpandResponse> & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body as ExpandResponse;
}

export async function fetchUrl(
  url: string,
): Promise<{ title: string; text: string }> {
  const res = await fetch("/api/fetch-url", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    title?: string;
    text?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return { title: body.title ?? url, text: body.text ?? "" };
}

let embeddingModel: Promise<string | null> | null = null;

/** The server's embedding model, or null when meaning search is off. Asked once per page load. */
export function getEmbeddingModel(): Promise<string | null> {
  embeddingModel ??= fetch("/api/embeddings")
    .then((r) => (r.ok ? r.json() : { model: null }))
    .then((b: { model?: string | null }) => b.model ?? null)
    .catch(() => null);
  return embeddingModel;
}

export async function embedTexts(
  texts: string[],
): Promise<{ model: string; vectors: number[][] }> {
  const res = await fetch("/api/embed", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ texts, kind: "document" }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    model?: string;
    vectors?: number[][];
    error?: string;
  };
  if (!res.ok || !body.model || !body.vectors)
    throw new Error(body.error ?? `Request failed (${res.status})`);
  return { model: body.model, vectors: body.vectors };
}

export async function ocrPage(
  provider: string,
  model: string,
  pngBase64: string,
): Promise<string> {
  const res = await fetch("/api/ocr", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ provider, model, pngBase64 }),
  });
  const body = (await res.json().catch(() => ({}))) as {
    text?: string;
    error?: string;
  };
  if (!res.ok) throw new Error(body.error ?? `Request failed (${res.status})`);
  return body.text ?? "";
}
