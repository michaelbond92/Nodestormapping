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

const IMAGE = /\.(png|jpe?g|webp|gif|bmp)$/i;

/**
 * Turn a file the person picked into a source. PDFs are read in the browser
 * with pdf.js, Word files with mammoth, images by the chosen model.
 */
export async function sourceFromFile(
  file: File,
  choice?: ModelChoice | null,
): Promise<Source> {
  const name = file.name;
  const title = name.replace(/\.[^.]+$/, "");
  if (file.type === "application/pdf" || /\.pdf$/i.test(name)) {
    const pdf = await pdfText(file);
    if (pdf.text.replace(/\s/g, "").length < MIN_CHARS_PER_PAGE * pdf.pages)
      throw new ScannedPdfError(file, pdf.pages);
    return makeSource(title, name, "pdf", pdf.text);
  }
  if (/\.docx$/i.test(name)) {
    const mammoth = await import("mammoth");
    const { value } = await mammoth.extractRawText({
      arrayBuffer: await file.arrayBuffer(),
    });
    return makeSource(title, name, "docx", value);
  }
  if (/\.(csv|tsv)$/i.test(name))
    return makeSource(
      title,
      name,
      "csv",
      csvToText(await file.text(), /\.tsv$/i.test(name) ? "\t" : ","),
    );
  if (file.type.startsWith("image/") || IMAGE.test(name)) {
    if (!choice)
      throw new Error("Pick a provider first: it reads the text in the image.");
    const text = await ocrPage(
      choice.provider,
      choice.model,
      await imageToPng(file),
    );
    return makeSource(title, name, "image", text);
  }
  return makeSource(
    title,
    name,
    /\.(md|markdown)$/i.test(name) ? "markdown" : "text",
    await file.text(),
  );
}

export const ACCEPTED_FILES =
  ".pdf,.docx,.md,.markdown,.txt,.csv,.tsv,.png,.jpg,.jpeg,.webp,.gif,.bmp,application/pdf,text/plain,text/markdown,text/csv,image/*";

/** Split CSV text into rows, honoring quoted fields with commas, quotes and newlines. */
export function parseCsv(text: string, sep = ","): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"' && field === "") quoted = true;
    else if (ch === sep) {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else field += ch;
  }
  if (field || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((f) => f.trim()));
}

/**
 * A table as one line per row, each value labeled with its column, so every
 * passage stays readable and quotable on its own.
 */
export function csvToText(text: string, sep = ","): string {
  const [header, ...rows] = parseCsv(text, sep);
  if (!header) return "";
  return rows
    .map(
      (r, i) =>
        `Row ${i + 1}: ${header
          .map(
            (h, j) =>
              `${h.trim() || `Column ${j + 1}`}: ${(r[j] ?? "").trim()}`,
          )
          .join("; ")}.`,
    )
    .join("\n\n");
}

/** Any image the browser can open, as a PNG no wider or taller than 2000 pixels, base64. */
async function imageToPng(file: File): Promise<string> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas.toDataURL("image/png").split(",")[1]!;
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
        ? "No text found in that PDF."
        : kind === "image"
          ? "No text found in that image."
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
