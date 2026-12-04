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
