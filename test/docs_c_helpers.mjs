// Test helpers for lane C: make real "scanned" pages without a canvas library.
// Text is drawn with pdf-lib, rasterised with macOS `sips`, then embedded as an image-only PDF page.
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const hasSips = (() => { try { execFileSync("sips", ["--help"], { stdio: "ignore" }); return true; } catch { return false; } })();

/** PNG bytes of a 1200x1600 page with the given lines of text. */
export async function textPng(lines, { format = "png" } = {}) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([1200, 1600]);
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  lines.forEach((l, i) => page.drawText(l, { x: 80, y: 1480 - i * 70, size: 34, font, color: rgb(0, 0, 0) }));
  const dir = mkdtempSync(join(tmpdir(), "ocrfx-"));
  try {
    writeFileSync(join(dir, "t.pdf"), await pdf.save());
    execFileSync("sips", ["-s", "format", format, join(dir, "t.pdf"), "--out", join(dir, "t." + format)], { stdio: "ignore" });
    return new Uint8Array(readFileSync(join(dir, "t." + format)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A PDF whose pages are each a single embedded PNG (a typical scan). */
export async function scannedPdf(pagesOfLines) {
  const pdf = await PDFDocument.create();
  for (const lines of pagesOfLines) {
    const png = await pdf.embedPng(await textPng(lines));
    const page = pdf.addPage([600, 800]);
    page.drawImage(png, { x: 0, y: 0, width: 600, height: 800 });
  }
  return new Uint8Array(await pdf.save());
}
