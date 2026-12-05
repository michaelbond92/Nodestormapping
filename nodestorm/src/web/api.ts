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
