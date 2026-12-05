import { splitIntoPassages } from "../shared/sources.ts";
import type { Source } from "../shared/types.ts";
import { fetchUrl } from "./api.ts";
import { newId } from "./store.ts";

/** Turn a file the person picked into a source. PDFs are read in the browser with pdf.js. */
export async function sourceFromFile(file: File): Promise<Source> {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  const text = isPdf ? await pdfText(file) : await file.text();
  const kind: Source["kind"] = isPdf
    ? "pdf"
    : /\.(md|markdown)$/i.test(file.name)
      ? "markdown"
      : "text";
  return makeSource(file.name.replace(/\.[^.]+$/, ""), file.name, kind, text);
}

/** Fetch a web page through the local server and turn it into a source. */
export async function sourceFromUrl(url: string): Promise<Source> {
  const page = await fetchUrl(url);
  return makeSource(page.title, url, "url", page.text);
}

function makeSource(
  title: string,
  origin: string,
  kind: Source["kind"],
  text: string,
): Source {
  const id = newId("src");
  const passages = splitIntoPassages(id, text);
  if (passages.length === 0)
    throw new Error(
      kind === "pdf"
        ? "No text found in that PDF. It may be a scan, which needs OCR first."
        : "No text found.",
    );
  return {
    id,
    title: title || origin,
    origin,
    kind,
    addedAt: Date.now(),
    passages,
  };
}

async function pdfText(file: File): Promise<string> {
  // Loaded on demand so the PDF reader only downloads when someone adds a PDF.
  const pdfjs = await import("pdfjs-dist");
  const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  const task = pdfjs.getDocument({ data: await file.arrayBuffer() });
  const doc = await task.promise;
  try {
    const pages: string[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      const content = await page.getTextContent();
      let text = "";
      for (const item of content.items) {
        if (!("str" in item)) continue;
        text += item.str + (item.hasEOL ? "\n" : "");
      }
      pages.push(text.trim());
    }
    return pages.filter(Boolean).join("\n\n");
  } finally {
    await task.destroy();
  }
}
