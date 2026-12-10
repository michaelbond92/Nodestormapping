import { getNodesBounds, getViewportForBounds, type Node } from "@xyflow/react";
import {
  AlignmentType,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  TextRun,
} from "docx";
import { toPng } from "html-to-image";
import { jsPDF } from "jspdf";
import { passageLabels, walkMap } from "./exporters.ts";
import type { SavedMap } from "./store.ts";

/**
 * Image, PDF and Word export. Loaded on demand from the toolbar, so these
 * libraries stay out of the main bundle.
 */

const PADDING = 40;
/** Pixels per map unit in the image. 2 keeps text sharp when zoomed or printed. */
const SCALE = 2;
/** Browsers refuse canvases much larger than this on a side. */
const MAX_SIDE = 16_000;

/** Render every node and edge to a PNG data URL, whatever is on screen now. */
export async function mapToPng(
  nodes: Node[],
): Promise<{ dataUrl: string; width: number; height: number }> {
  const viewport = document.querySelector<HTMLElement>(".react-flow__viewport");
  if (!viewport || nodes.length === 0) throw new Error("The canvas is empty.");
  const bounds = getNodesBounds(nodes);
  let scale = SCALE;
  const side = Math.max(bounds.width, bounds.height) + PADDING * 2;
  if (side * scale > MAX_SIDE) scale = MAX_SIDE / side;
  const width = Math.ceil((bounds.width + PADDING * 2) * scale);
  const height = Math.ceil((bounds.height + PADDING * 2) * scale);
  const { x, y, zoom } = getViewportForBounds(
    bounds,
    width,
    height,
    0.01,
    4,
    PADDING * scale,
  );
  // html-to-image drops the CSS that colors edge paths, so copy it onto them while rendering.
  const paths = [
    ...viewport.querySelectorAll<SVGPathElement>(".react-flow__edge-path"),
  ];
  for (const p of paths) {
    const cs = getComputedStyle(p);
    p.setAttribute("stroke", cs.stroke);
    p.setAttribute("stroke-width", cs.strokeWidth);
  }
  try {
    const dataUrl = await toPng(viewport, {
      backgroundColor: "#f6f7f9",
      width,
      height,
      style: {
        width: `${width}px`,
        height: `${height}px`,
        transform: `translate(${x}px, ${y}px) scale(${zoom})`,
      },
    });
    return { dataUrl, width, height };
  } finally {
    for (const p of paths) {
      p.removeAttribute("stroke");
      p.removeAttribute("stroke-width");
    }
  }
}

export async function pngBlob(nodes: Node[]): Promise<Blob> {
  const { dataUrl } = await mapToPng(nodes);
  return (await fetch(dataUrl)).blob();
}

/**
 * The map as a PDF: a first page with the whole map scaled to fit, then the
 * map tiled across A4 landscape pages at readable size, in reading order.
 */
export async function pdfBlob(nodes: Node[]): Promise<Blob> {
  const { dataUrl, width, height } = await mapToPng(nodes);
  const pdf = new jsPDF({ orientation: "landscape", unit: "pt", format: "a4" });
  const pageW = pdf.internal.pageSize.getWidth();
  const pageH = pdf.internal.pageSize.getHeight();
  const margin = 24;
  const boxW = pageW - margin * 2;
  const boxH = pageH - margin * 2;

  const img = new Image();
  img.src = dataUrl;
  await img.decode();
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;
  /** Draw part of the map onto the canvas and return it as a JPEG, which keeps the PDF small. */
  const jpeg = (sx: number, sy: number, w: number, h: number, scale = 1) => {
    canvas.width = Math.ceil(w * scale);
    canvas.height = Math.ceil(h * scale);
    ctx.fillStyle = "#f6f7f9";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, sx, sy, w, h, 0, 0, w * scale, h * scale);
    return canvas.toDataURL("image/jpeg", 0.85);
  };

  // Overview page, drawn at about the page's own print resolution.
  const fit = Math.min(boxW / width, boxH / height);
  pdf.addImage(
    jpeg(0, 0, width, height, Math.min(1, fit * 3)),
    "JPEG",
    margin,
    margin,
    width * fit,
    height * fit,
  );

  // Tiles, only when the overview shrinks the map too far to read: about
  // 900 image pixels (450 map units at scale 2) across each page.
  const tile = Math.min(1, boxW / 900);
  if (fit >= tile * 0.6) return pdf.output("blob");
  const tileW = boxW / tile;
  const tileH = boxH / tile;
  const cols = Math.ceil(width / tileW);
  const rows = Math.ceil(height / tileH);
  if (cols * rows > 1) {
    for (let r = 0; r < rows; r++)
      for (let c = 0; c < cols; c++) {
        pdf.addPage();
        pdf.addImage(
          jpeg(c * tileW, r * tileH, tileW, tileH),
          "JPEG",
          margin,
          margin,
          boxW,
          boxH,
        );
        pdf.setFontSize(8);
        pdf.text(
          `Row ${r + 1} of ${rows}, column ${c + 1} of ${cols}`,
          margin,
          pageH - 8,
        );
      }
  }
  return pdf.output("blob");
}

const HEADINGS = [
  HeadingLevel.HEADING_1,
  HeadingLevel.HEADING_2,
  HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4,
  HeadingLevel.HEADING_5,
  HeadingLevel.HEADING_6,
];

/** Turn **bold** in a line into runs. Other markdown stays as text. */
function runs(line: string): TextRun[] {
  return line
    .split(/(\*\*[^*]+\*\*)/)
    .filter(Boolean)
    .map((part) =>
      part.startsWith("**") && part.endsWith("**")
        ? new TextRun({ text: part.slice(2, -2), bold: true })
        : new TextRun(part),
    );
}

/** The map as a Word outline: one heading per node, nested by depth, with notes and citations. */
export async function docxBlob(map: SavedMap): Promise<Blob> {
  const passages = passageLabels(map);
  const children: Paragraph[] = [];
  walkMap(map, (n, depth) => {
    children.push(
      new Paragraph({
        heading: HEADINGS[Math.min(depth, HEADINGS.length - 1)],
        children: [
          new TextRun(n.title || "Untitled"),
          ...(n.pinned
            ? [new TextRun({ text: "  (pinned)", italics: true })]
            : []),
        ],
      }),
    );
    for (const line of n.body
      .trim()
      .split("\n")
      .filter((l) => l.trim())) {
      const bullet = /^\s*[-*]\s+/.test(line);
      children.push(
        new Paragraph({
          children: runs(line.replace(/^\s*[-*]\s+/, "").replace(/^#+\s+/, "")),
          ...(bullet ? { bullet: { level: 0 } } : {}),
        }),
      );
    }
    for (const c of n.citations ?? [])
      children.push(
        new Paragraph({
          indent: { left: 360 },
          children: [
            new TextRun({ text: `“${c.quote}”`, italics: true }),
            new TextRun(` (${passages.get(c.passageId) ?? "removed source"})`),
          ],
        }),
      );
  });
  const doc = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            alignment: AlignmentType.LEFT,
            heading: HeadingLevel.TITLE,
            children: [new TextRun("Branchmap map")],
          }),
          ...children,
        ],
      },
    ],
  });
  return Packer.toBlob(doc);
}
