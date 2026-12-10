import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import { fetchPage } from "../server/fetchUrl.ts";
import {
  isAllowedHost,
  isAllowedOrigin,
  refuseReason,
} from "../server/requestGuard.ts";
import {
  checkUrl,
  guardedLookup,
  isBlockedAddress,
} from "../server/safeFetch.ts";

const req = (
  headers: Record<string, string>,
  method = "POST",
): IncomingMessage => ({ method, headers }) as unknown as IncomingMessage;

describe("request guard", () => {
  it("accepts the app's own requests", () => {
    expect(
      refuseReason(
        req({
          host: "localhost:8787",
          origin: "http://localhost:5173",
          "content-type": "application/json",
        }),
      ),
    ).toBeNull();
    expect(refuseReason(req({ host: "127.0.0.1:8787" }, "GET"))).toBeNull();
  });

  it("refuses DNS rebinding hosts", () => {
    expect(isAllowedHost("evil.example:8787")).toBe(false);
    expect(isAllowedHost(undefined)).toBe(false);
    expect(isAllowedHost("[::1]:8787")).toBe(true);
  });

  it("refuses other sites", () => {
    expect(isAllowedOrigin("https://evil.example")).toBe(false);
    expect(isAllowedOrigin("null")).toBe(false);
    expect(
      refuseReason(
        req({
          host: "localhost:8787",
          "sec-fetch-site": "cross-site",
          "content-type": "application/json",
        }),
      ),
    ).toMatch(/Cross-site/);
  });

  it("refuses form-style POSTs that skip a CORS preflight", () => {
    expect(
      refuseReason(req({ host: "localhost:8787", "content-type": "text/plain" })),
    ).toMatch(/application\/json/);
  });
});

describe("source fetch guard", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.20.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::ffff:127.0.0.1",
    "fd00::1",
    "fe80::1",
  ])("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));

  it.each(["93.184.215.14", "2606:4700::6810:84e5"])("allows %s", (ip) =>
    expect(isBlockedAddress(ip)).toBe(false),
  );

  it("refuses local names, odd ports and credentials", () => {
    expect(() => checkUrl(new URL("http://localhost/"))).toThrow();
    expect(() => checkUrl(new URL("http://printer.local/"))).toThrow();
    expect(() => checkUrl(new URL("https://example.com:8443/"))).toThrow();
    expect(() => checkUrl(new URL("https://u:p@example.com/"))).toThrow();
    expect(() => checkUrl(new URL("http://[::1]/"))).toThrow();
    expect(() => checkUrl(new URL("https://example.com/page"))).not.toThrow();
  });

  it("fetchPage refuses metadata and loopback URLs before any request", async () => {
    let called = false;
    const spy = (async () => {
      called = true;
      return new Response("x");
    }) as unknown as typeof fetch;
    await expect(
      fetchPage("http://169.254.169.254/latest/meta-data/", spy),
    ).rejects.toThrow(/private/);
    await expect(fetchPage("http://127.0.0.1/", spy)).rejects.toThrow();
    expect(called).toBe(false);
  });

  it("refuses at connect time when a name resolves to a private address", async () => {
    const err = await new Promise<Error | null>((resolve) =>
      guardedLookup("localhost", {}, (e) => resolve(e)),
    );
    expect(err?.message).toMatch(/private/);
  });
});
