import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

/**
 * Fetch for user-supplied URLs (the "add a web page as a source" feature).
 *
 * Without this, a pasted link (or one a model suggests) could make the local
 * server read internal pages: your router, cloud metadata at 169.254.169.254,
 * intranet sites, or other services on localhost. So:
 *
 * - Every address the host resolves to is checked at connect time (no gap
 *   between the check and the connection for DNS rebinding to use).
 * - Loopback, private, link-local, carrier-grade NAT, multicast and reserved
 *   ranges are refused, for IPv4 and IPv6.
 * - Redirects are followed by hand, at most 5, and every hop is checked again.
 * - Only http and https, standard ports, no credentials in the URL.
 *
 * Set BRANCHMAP_ALLOW_PRIVATE_URLS=1 only if you need intranet pages and your
 * IT team agrees.
 */

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96],
  ["100::", 64],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["fec0::", 10],
  ["ff00::", 8],
] as const)
  blocked.addSubnet(net, prefix, "ipv6");

export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return blocked.check(address, "ipv4");
  if (family === 6) {
    const lower = address.toLowerCase();
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible forms: check the IPv4 part.
    const mapped = lower.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/)?.[1];
    if (mapped) return blocked.check(mapped, "ipv4");
    if (lower.startsWith("::ffff:")) return true; // hex-form mapped address
    return blocked.check(address, "ipv6");
  }
  return true;
}

const allowPrivate = () => process.env.BRANCHMAP_ALLOW_PRIVATE_URLS === "1";

export class BlockedUrlError extends Error {}

/** A DNS lookup that refuses blocked addresses, used by the socket itself. */
export const guardedLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    const list = addresses as unknown as LookupAddress[];
    const bad = list.find((a) => isBlockedAddress(a.address));
    if (bad && !allowPrivate())
      return callback(
        new BlockedUrlError(`Refusing to fetch a private address (${hostname}).`),
        "",
        0,
      );
    const first = list[0];
    if (!first) return callback(new Error("No address found."), "", 0);
    if ((options as { all?: boolean }).all)
      return (callback as unknown as (e: null, a: LookupAddress[]) => void)(
        null,
        list,
      );
    callback(null, first.address, first.family);
  });
};

export function checkUrl(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new BlockedUrlError("Only http and https links can be added.");
  if (url.username || url.password)
    throw new BlockedUrlError("Links with a user name or password are refused.");
  if (url.port && url.port !== "80" && url.port !== "443" && !allowPrivate())
    throw new BlockedUrlError("Only standard web ports (80, 443) are allowed.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && isBlockedAddress(host) && !allowPrivate())
    throw new BlockedUrlError("Refusing to fetch a private address.");
  if (/^(localhost|.*\.localhost|.*\.local|.*\.internal)$/i.test(host) && !allowPrivate())
    throw new BlockedUrlError("Refusing to fetch a local host name.");
}

interface Options {
  headers?: Record<string, string>;
  timeoutMs: number;
  maxBytes: number;
}

function once(url: URL, opts: Options): Promise<Response> {
  checkUrl(url);
  const request = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: "GET",
        headers: { "user-agent": "branchmap-source-fetch", ...opts.headers },
        lookup: guardedLookup,
        timeout: opts.timeoutMs,
      },
      (res: IncomingMessage) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          size += c.length;
          if (size > opts.maxBytes) {
            reject(new BlockedUrlError("That page is too large."));
            res.destroy();
            req.destroy();
            return;
          }
          chunks.push(c);
        });
        res.on("end", () => {
          if (size > opts.maxBytes) return;
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers))
            if (typeof v === "string") headers.set(k, v);
          const status = res.statusCode ?? 502;
          const nullBody = status === 204 || status === 304 || (status >= 300 && status < 400);
          resolve(
            new Response(nullBody ? null : Buffer.concat(chunks), {
              status,
              headers,
            }),
          );
        });
        res.on("error", reject);
        res.on("aborted", () => reject(new Error("Connection closed.")));
      },
    );
    req.on("timeout", () => req.destroy(new Error("Timed out.")));
    req.on("error", reject);
    req.end();
  });
}

/** GET a user-supplied URL with the checks above. Follows up to 5 redirects. */
export async function safeFetch(raw: string | URL, opts: Options): Promise<Response> {
  let url = new URL(raw);
  for (let hop = 0; hop <= 5; hop++) {
    const res = await once(url, opts);
    const location = res.headers.get("location");
    if (res.status >= 300 && res.status < 400 && location) {
      url = new URL(location, url);
      continue;
    }
    return res;
  }
  throw new BlockedUrlError("Too many redirects.");
}
