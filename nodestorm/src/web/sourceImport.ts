import { splitIntoPassages } from "../shared/sources.ts";
import type { Source } from "../shared/types.ts";
import { embedTexts, fetchUrl, getEmbeddingModel, ocrPage } from "./api.ts";
import type { ModelChoice } from "./providers.ts";
import { newId } from "./store.ts";

/** A PDF with no text layer. It can be read page by page with a vision model instead. */
export class ScannedPdfError extends Error {
  constructor(
    readonly file: File,
    readonly pages: number,
  ) {
    super(`“${file.name}” has no text layer, so it looks like a scan.`);
  }
}

/** Most scans have no text at all; a few have stray characters such as page numbers. */
const MIN_CHARS_PER_PAGE = 40;
export const MAX_OCR_PAGES = 100;

/** Turn a file the person picked into a source. PDFs are read in the browser with pdf.js. */
export async function sourceFromFile(file: File): Promise<Source> {
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(file.name);
  let text: string;
  if (isPdf) {
    const pdf = await pdfText(file);
    if (pdf.text.replace(/\s/g, "").length < MIN_CHARS_PER_PAGE * pdf.pages)
      throw new ScannedPdfError(file, pdf.pages);
    text = pdf.text;
  } else text = await file.text();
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
      kind === "pdf" ? "No text found in that PDF." : "No text found.",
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

async function openPdf(file: File) {
  // Loaded on demand so the PDF reader only downloads when someone adds a PDF.
  const pdfjs = await import("pdfjs-dist");
  const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  const task = pdfjs.getDocument({ data: await file.arrayBuffer() });
  return { task, doc: await task.promise };
}

async function pdfText(file: File): Promise<{ text: string; pages: number }> {
  const { task, doc } = await openPdf(file);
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
    return { text: pages.filter(Boolean).join("\n\n"), pages: doc.numPages };
  } finally {
    await task.destroy();
  }
}

/**
 * Read a scanned PDF by rendering each page to an image and asking the chosen
 * model to transcribe it. Stops at MAX_OCR_PAGES.
 */
export async function sourceFromScannedPdf(
  file: File,
  choice: ModelChoice,
  onProgress: (page: number, total: number) => void,
): Promise<Source> {
  const { task, doc } = await openPdf(file);
  try {
    const total = Math.min(doc.numPages, MAX_OCR_PAGES);
    const pages: string[] = [];
    for (let i = 1; i <= total; i++) {
      onProgress(i, total);
      const page = await doc.getPage(i);
      // About 150 dpi: sharp enough to read small print, small enough to upload.
      const viewport = page.getViewport({ scale: 2 });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ canvas, viewport }).promise;
      const png = canvas.toDataURL("image/png").split(",")[1] ?? "";
      pages.push(await ocrPage(choice.provider, choice.model, png));
    }
    return makeSource(
      file.name.replace(/\.[^.]+$/, ""),
      file.name,
      "pdf",
      pages.filter(Boolean).join("\n\n"),
    );
  } finally {
    await task.destroy();
  }
}

/**
 * Add embeddings for meaning-based search, when the server has an embedding
 * key. Returns the source unchanged when it doesn't, so keyword search still works.
 */
export async function withEmbeddings(source: Source): Promise<Source> {
  const model = await getEmbeddingModel();
  if (!model || source.embeddingModel === model) return source;
  const vectors: number[][] = [];
  const texts = source.passages.map((p) => p.text);
  let used = model;
  // Small requests keep each upload well under the server's body limit.
  for (let i = 0; i < texts.length; i += 64) {
    const res = await embedTexts(texts.slice(i, i + 64));
    used = res.model;
    vectors.push(...res.vectors);
  }
  return {
    ...source,
    embeddingModel: used,
    passages: source.passages.map((p, i) => ({ ...p, vector: vectors[i] })),
  };
}
