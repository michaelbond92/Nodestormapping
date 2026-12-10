import type { IncomingMessage } from "node:http";

/**
 * Blocks requests that do not come from the app itself.
 *
 * Both servers listen on 127.0.0.1, but any web page you visit can still try
 * to send requests to localhost (cross-site request forgery) or point its own
 * domain at 127.0.0.1 to read the answers (DNS rebinding). This guard stops
 * both:
 *
 * - The Host header must name a loopback host (localhost, 127.0.0.1, [::1]),
 *   or one listed in BRANCHMAP_ALLOWED_HOSTS. A rebinding domain fails here.
 * - A browser's Origin header, when present, must be a loopback origin or one
 *   listed in BRANCHMAP_ALLOWED_ORIGINS. A request from another site fails here.
 * - Sec-Fetch-Site "cross-site" is refused outright.
 * - POST bodies must be application/json, which a plain HTML form or a
 *   "simple" cross-site fetch cannot send without a CORS preflight. The
 *   servers never answer preflights, so those requests never arrive.
 */

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function listFromEnv(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/** The hostname part of a Host header, without the port. */
function hostnameOf(host: string): string {
  const h = host.trim().toLowerCase();
  if (h.startsWith("[")) return h.slice(0, h.indexOf("]") + 1);
  return h.split(":")[0] ?? "";
}

export function isAllowedHost(host: string | undefined): boolean {
  if (!host) return false;
  const name = hostnameOf(host);
  return LOOPBACK.has(name) || listFromEnv("BRANCHMAP_ALLOWED_HOSTS").includes(name);
}

export function isAllowedOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true; // not a browser, or same-origin GET
  if (listFromEnv("BRANCHMAP_ALLOWED_ORIGINS").includes(origin.toLowerCase()))
    return true;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false; // includes the literal "null" origin from sandboxed frames
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  return LOOPBACK.has(url.hostname.toLowerCase());
}

/** Null when the request may proceed, otherwise the reason it was refused. */
export function refuseReason(req: IncomingMessage): string | null {
  if (!isAllowedHost(req.headers.host)) return "Host not allowed.";
  const origin = req.headers.origin;
  if (!isAllowedOrigin(Array.isArray(origin) ? origin[0] : origin))
    return "Origin not allowed.";
  if (req.headers["sec-fetch-site"] === "cross-site")
    return "Cross-site requests are not allowed.";
  if (req.method === "POST") {
    const type = (req.headers["content-type"] ?? "").toLowerCase();
    if (!type.startsWith("application/json"))
      return "POST bodies must be application/json.";
  }
  if (req.method !== "GET" && req.method !== "POST" && req.method !== "HEAD")
    return "Method not allowed.";
  return null;
}
