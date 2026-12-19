import test from "node:test";
import assert from "node:assert/strict";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { parsePdf } from "../src/docs/ingest/pdf.js";
import { LIMITS } from "../src/docs/model/types.js";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const LOREM = "The quick brown fox jumps over the lazy dog and keeps running through the green field";

/** Draw `text` wrapped to `width` at (x, top) going down; returns last y. */
function wrap(page, font, text, x, top, width, size, lead = size * 1.3) {
  let line = "", y = top;
  for (const w of text.split(" ")) {
    const t = line ? line + " " + w : w;
    if (font.widthOfTextAtSize(t, size) > width) { page.drawText(line, { x, y, size, font }); y -= lead; line = w; }
    else line = t;
  }
  if (line) { page.drawText(line, { x, y, size, font }); y -= lead; }
  return y;
}

async function build() {
  const doc = await PDFDocument.create();
  const font = await doc.embedStandardFont(StandardFonts.Helvetica);
  const bold = await doc.embedStandardFont(StandardFonts.HelveticaBold);

  // page 1: heading + two paragraphs + subheading + paragraph
  let p = doc.addPage([595, 842]);
  p.drawText("Quarterly Review", { x: 50, y: 780, size: 24, font: bold });
  let y = wrap(p, font, LOREM + ". " + LOREM + ".", 50, 740, 495, 11);
  y -= 10;
  y = wrap(p, font, "Second paragraph is separate. " + LOREM + ".", 50, y, 495, 11);
  y -= 14;
  p.drawText("Details", { x: 50, y, size: 16, font: bold });
  wrap(p, font, "Details paragraph text goes right here for the section.", 50, y - 24, 495, 11);

  // page 2: two columns with a full-width heading
  p = doc.addPage([595, 842]);
  p.drawText("Two Column Page", { x: 50, y: 790, size: 20, font: bold });
  const left = Array.from({ length: 4 }, (_, i) => `LEFT sentence ${i + 1} stays in the left column of the page.`).join(" ");
  const right = Array.from({ length: 4 }, (_, i) => `RIGHT sentence ${i + 1} stays in the right column of the page.`).join(" ");
  wrap(p, font, left, 50, 740, 230, 11);
  wrap(p, font, right, 320, 740, 230, 11);

  // page 3: hyphenated line break
  p = doc.addPage([595, 842]);
  p.drawText("The configuration of the infra-", { x: 50, y: 700, size: 11, font });
  p.drawText("structure was completed on time.", { x: 50, y: 686, size: 11, font });

  // page 4: blank
  doc.addPage([595, 842]);

  // page 5: image only
  p = doc.addPage([595, 842]);
  const img = await doc.embedPng(PNG);
  p.drawImage(img, { x: 100, y: 400, width: 200, height: 200 });

  return new Uint8Array(await doc.save());
}

test("parsePdf: reading order, paragraphs, headings, columns, hyphens, empty pages", async () => {
  const r = await parsePdf(await build(), "r.pdf");
  assert.equal(r.kind, "pdf");
  assert.equal(r.doc.pages, 5);
  assert.deepEqual(r.doc.pagesWithoutText, [4, 5]);
  const b = r.doc.blocks;
  const page = (n) => b.filter((x) => x.prov.page === n);

  const p1 = page(1);
  assert.deepEqual(p1.map((x) => x.kind), ["heading", "paragraph", "paragraph", "heading", "paragraph"]);
  assert.equal(p1[0].text, "Quarterly Review");
  assert.equal(p1[0].level, 1);
  assert.equal(p1[3].text, "Details");
  assert.equal(p1[3].level, 2);
  assert.ok(p1[1].text.startsWith("The quick brown fox") && p1[1].text.includes("lazy dog and keeps"));
  assert.ok(!p1[1].text.includes("\n"));
  assert.ok(p1[2].text.startsWith("Second paragraph is separate."));
  assert.deepEqual(p1[4].prov.headings, ["Quarterly Review", "Details"]);
  assert.equal(p1[0].prov.source, "text");
  assert.equal(p1[1].id, "p1-b2");

  const p2 = page(2);
  assert.equal(p2[0].kind, "heading");
  const all2 = p2.slice(1).map((x) => x.text).join(" ");
  assert.ok(all2.indexOf("LEFT sentence 4") < all2.indexOf("RIGHT sentence 1"), "left column is read fully before the right");
  assert.ok(!all2.slice(0, all2.indexOf("RIGHT")).includes("RIGHT"));
  assert.ok(r.issues.some((i) => /Two-column/.test(i.message) && i.where === "page 2"));
  assert.ok(!r.issues.some((i) => /Two-column/.test(i.message) && i.where === "page 1"));

  const p3 = page(3);
  assert.equal(p3.length, 1);
  assert.equal(p3[0].text, "The configuration of the infrastructure was completed on time.");

  assert.equal(page(4).length, 0);
  assert.equal(page(5).length, 0);
  assert.ok(r.issues.some((i) => /no text layer/.test(i.message) && i.where === "page 4, 5"));
});

test("parsePdf: page limit", async () => {
  const doc = await PDFDocument.create();
  for (let i = 0; i < LIMITS.maxPdfPages + 1; i++) doc.addPage([100, 100]);
  const bytes = new Uint8Array(await doc.save());
  await assert.rejects(parsePdf(bytes, "big.pdf"), (e) => e.name === "ParseError" && e.code === "too_large");
});

test("parsePdf: password-protected PDFs map to 'encrypted'", async () => {
  const pdfjs = { getDocument: () => ({ promise: Promise.reject(Object.assign(new Error("No password given"), { name: "PasswordException" })) }) };
  await assert.rejects(parsePdf(new Uint8Array(10), "e.pdf", { pdfjs }), (e) => e.code === "encrypted");
});

test("parsePdf: garbage is 'unsupported'", async () => {
  await assert.rejects(parsePdf(new TextEncoder().encode("definitely not a pdf"), "x.pdf"), (e) => e.code === "unsupported");
});
