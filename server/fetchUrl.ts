import { ProviderError } from "./providers/types.ts";
import { BlockedUrlError, checkUrl, safeFetch } from "./safeFetch.ts";

/**
 * Fetch a web page as a source. Runs on the local server because browsers
 * block most cross-site reads. Plain text and Markdown pass through; HTML is
 * reduced to readable text.
 */

const MAX_BYTES = 5 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

export interface FetchedPage {
  title: string;
  text: string;
  kind: "url";
}

/** The default fetcher refuses private and local addresses (see safeFetch.ts). */
const guardedFetch = ((input: string | URL) =>
  safeFetch(input, {
    timeoutMs: TIMEOUT_MS,
    maxBytes: MAX_BYTES,
    headers: { accept: "text/html,text/plain,text/markdown;q=0.9,*/*;q=0.1" },
  })) as unknown as typeof fetch;

export async function fetchPage(
  raw: string,
  fetchImpl: typeof fetch = guardedFetch,
): Promise<FetchedPage> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ProviderError("That is not a valid URL.", 400);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new ProviderError("Only http and https links can be added.", 400);
  try {
    checkUrl(url);
  } catch (err) {
    throw new ProviderError((err as Error).message, 400);
  }

  let res: Response;
  try {
    res = await fetchImpl(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { accept: "text/html,text/plain,text/markdown;q=0.9,*/*;q=0.1" },
    });
  } catch (err) {
    if (err instanceof BlockedUrlError || (err as { cause?: unknown }).cause instanceof BlockedUrlError)
      throw new ProviderError((err as Error).message, 400);
    throw new ProviderError("Could not reach that page.", 502);
  }
  if (!res.ok)
    throw new ProviderError(`The page answered with ${res.status}.`, 502);
  const type = res.headers.get("content-type") ?? "";
  if (/pdf/i.test(type))
    throw new ProviderError(
      "That link is a PDF. Download it and add it as a file instead.",
      415,
    );
  const body = await res.arrayBuffer();
  if (body.byteLength > MAX_BYTES)
    throw new ProviderError("That page is larger than 5 MB.", 413);
  const raw_text = new TextDecoder().decode(body);

  if (/html/i.test(type) || /^\s*<(!doctype|html)/i.test(raw_text)) {
    const { title, text } = htmlToText(raw_text);
    return { title: title || url.hostname, text, kind: "url" };
  }
  return {
    title: url.pathname.split("/").pop() || url.hostname,
    text: raw_text,
    kind: "url",
  };
}

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "-",
  ndash: "-",
  hellip: "...",
  rsquo: "'",
  lsquo: "'",
  rdquo: '"',
  ldquo: '"',
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code: string) => {
    if (code[0] === "#") {
      const n =
        code[1]?.toLowerCase() === "x"
          ? parseInt(code.slice(2), 16)
          : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000
        ? String.fromCodePoint(n)
        : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

/** Readable text from HTML: drops scripts, styles and page chrome, keeps paragraph breaks. */
export function htmlToText(html: string): { title: string; text: string } {
  const title = decodeEntities(
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? "",
  ).replace(/\s+/g, " ");
  // Prefer the main content when the page marks it.
  const main =
    html.match(/<article[\s\S]*?<\/article>/i)?.[0] ??
    html.match(/<main[\s\S]*?<\/main>/i)?.[0] ??
    html;
  const text = decodeEntities(
    main
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(
        /<(script|style|noscript|svg|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi,
        " ",
      )
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|section|li|h[1-6]|tr|blockquote|pre)>/gi, "\n\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t\f\v ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { title, text };
}
