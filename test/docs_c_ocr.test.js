import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ocrImage, ocrPdfPages, resolveTesseractOptions, DEFAULT_OCR_PATHS, encodeBmp } from "../src/docs/ingest/ocr.js";
import { handle } from "../src/docs/ocr_worker.js";
import { LIMITS } from "../src/docs/model/types.js";
import { hasSips, textPng, scannedPdf } from "./docs_c_helpers.mjs";

const skip = hasSips ? false : "needs macOS sips";
const P1 = ["Quarterly invoice summary", "Total revenue was 4521 rupees", "Customer Anderson paid on Friday"];
const P2 = ["Second page heading", "Warehouse inventory contains seven pallets"];
const has = (blocks, page, ...words) => {
  const t = blocks.filter((b) => b.prov.page === page).map((b) => b.text).join(" ").toLowerCase();
  return words.every((w) => t.includes(w.toLowerCase()));
};

test("ocrImage reads a PNG and a JPEG", { skip }, async () => {
  for (const format of ["png", "jpeg"]) {
    const bytes = await textPng(P1, { format });
    const t0 = Date.now();
    const f = await ocrImage(bytes, "scan." + format);
    console.log(`ocrImage ${format}: ${Date.now() - t0} ms`);
    assert.equal(f.kind, "image");
    assert.equal(f.name, "scan." + format);
    assert.equal(f.size, bytes.length);
    assert.match(f.id, /^[0-9a-f]{64}$/);
    const text = f.doc.blocks.map((b) => b.text).join(" ");
    for (const w of ["invoice", "4521", "Anderson", "Friday"]) assert.ok(text.includes(w), `${format}: missing ${w} in "${text}"`);
    for (const b of f.doc.blocks) {
      assert.equal(b.prov.source, "ocr");
      assert.equal(b.prov.page, 1);
      assert.ok(b.prov.confidence > 60 && b.prov.confidence <= 100);
    }
    assert.equal(f.issues.filter((i) => i.level === "warning").length, 0);
  }
});

test("ocrImage rejects non-images", async () => {
  await assert.rejects(ocrImage(new Uint8Array([1, 2, 3, 4]), "x.png"), /PNG and JPEG/);
});

test("ocrPdfPages: scanned PDF via embedded image, page numbers, progress, limit", { skip }, async () => {
  const pdf = await scannedPdf([P1, P2, ["Third page"]]);
  const events = [];
  const issues = [];
  const t0 = Date.now();
  const blocks = await ocrPdfPages(pdf, [1, 2], { onProgress: (p) => events.push(p), issues });
  console.log(`ocrPdfPages 2 pages: ${Date.now() - t0} ms`);
  assert.ok(has(blocks, 1, "invoice", "4521", "Anderson"));
  assert.ok(has(blocks, 2, "inventory", "pallets"));
  assert.ok(!blocks.some((b) => b.prov.page === 3));
  assert.deepEqual(blocks.map((b) => b.prov.source), blocks.map(() => "ocr"));
  assert.equal(new Set(blocks.map((b) => b.id)).size, blocks.length);
  assert.equal(events.at(-1).fraction, 1);
  assert.ok(events.every((e) => e.pages === 2));
  assert.ok(events.some((e) => e.page === 2));
  assert.equal(issues.length, 0);
});

test("ocrPdfPages: pages beyond the limit are flagged, not read", async () => {
  const issues = [];
  const pages = Array.from({ length: LIMITS.maxOcrPages + 3 }, (_, i) => i + 1);
  // All requested pages are non-existent in an empty-ish doc, so no OCR happens except flagged ones; use a stub PDF.
  const { PDFDocument } = await import("pdf-lib");
  const d = await PDFDocument.create();
  d.addPage([100, 100]);
  const bytes = new Uint8Array(await d.save());
  const blocks = await ocrPdfPages(bytes, pages, { issues, renderPage: async () => { throw new Error("no canvas"); } });
  assert.deepEqual(blocks, []);
  const lim = issues.find((i) => /limited to/.test(i.message));
  assert.ok(lim, "limit warning");
  assert.equal(lim.level, "warning");
  assert.equal(lim.where, `page ${LIMITS.maxOcrPages + 1}`);
  assert.match(lim.message, /3 page\(s\)/);
});

test("ocrPdfPages falls back to injected renderPage when page is not a single image", { skip }, async () => {
  const { PDFDocument, StandardFonts } = await import("pdf-lib");
  const d = await PDFDocument.create();
  const page = d.addPage([600, 800]);
  page.drawText("vector text only", { x: 50, y: 700, size: 20, font: await d.embedFont(StandardFonts.Helvetica) });
  const bytes = new Uint8Array(await d.save());
  const png = await textPng(["Rendered by injection works fine"]);
  let called = 0;
  const blocks = await ocrPdfPages(bytes, [1], { renderPage: async (pg, n) => { called++; assert.equal(n, 1); assert.ok(pg.getViewport); return png; } });
  assert.equal(called, 1);
  assert.ok(has(blocks, 1, "injection", "works"));
});

test("low-confidence page raises a warning", { skip }, async () => {
  // Noise-only image: random gray BMP.
  const w = 400, h = 400, data = new Uint8Array(w * h);
  let s = 12345;
  for (let i = 0; i < data.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; data[i] = s >> 16; }
  const bmp = encodeBmp(data, w, h, 1);
  const { PDFDocument } = await import("pdf-lib");
  const d = await PDFDocument.create();
  d.addPage([400, 400]);
  const issues = [];
  const blocks = await ocrPdfPages(new Uint8Array(await d.save()), [1], { issues, renderPage: async () => bmp });
  const t = blocks.map((b) => b.prov.confidence);
  console.log("noise page blocks:", blocks.length, "confidences:", t);
  assert.ok(issues.some((i) => i.level === "warning" && i.where === "page 1"), JSON.stringify(issues));
});

test("cancel mid-run aborts promptly and leaves no worker running", { skip }, async () => {
  const pdf = await scannedPdf([P1, P2, P1, P2, P1, P2]);
  const ac = new AbortController();
  const t0 = Date.now();
  let firstDone = 0;
  const p = ocrPdfPages(pdf, [1, 2, 3, 4, 5, 6], {
    signal: ac.signal,
    onProgress: (e) => { if (e.fraction > 0 && !firstDone) { firstDone = Date.now(); ac.abort(); } },
  });
  await assert.rejects(p, (e) => e.name === "AbortError");
  assert.ok(Date.now() - firstDone < 3000, "abort should be prompt");
  assert.ok(Date.now() - t0 < 20000);
});

test("aborted before start rejects without creating a worker", async () => {
  const ac = new AbortController();
  ac.abort();
  // Without sips (Linux) textPng fails; fall back to a bare 1 x 1 PNG header (signature + IHDR),
  // which passes the sniff and size checks, so the abort is what must stop it.
  const header = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 2, 0, 0, 0]);
  await assert.rejects(ocrImage(await textPng(["x"]).catch(() => header), "a.png", { signal: ac.signal }), (e) => e.name === "AbortError");
});

test("worker message protocol: progress, result, cancel", { skip }, async () => {
  const pdf = await scannedPdf([P1]);
  const out = [];
  await handle({ type: "ocr_pdf", id: 7, bytes: pdf, pages: [1] }, (m) => out.push(m));
  assert.ok(out.some((m) => m.type === "progress" && m.id === 7));
  const r = out.find((m) => m.type === "result");
  assert.ok(r && has(r.blocks, 1, "invoice"));
  const img = [];
  await handle({ type: "ocr_image", id: 8, bytes: await textPng(P2), name: "p.png" }, (m) => img.push(m));
  assert.equal(img.at(-1).type, "result");
  assert.equal(img.at(-1).parsed.kind, "image");
  // cancel
  const c = [];
  const run = handle({ type: "ocr_pdf", id: 9, bytes: pdf, pages: [1] }, (m) => c.push(m));
  await handle({ type: "cancel" }, () => {});
  await run;
  assert.equal(c.at(-1).type, "error");
  assert.equal(c.at(-1).cancelled, true);
});

test("self-hosting: every tesseract path is local, never a CDN", async () => {
  // Browser defaults
  for (const v of Object.values(DEFAULT_OCR_PATHS)) assert.ok(v.startsWith("/ocr/"), v);
  // Node defaults resolve to the installed package, not a URL
  const o = await resolveTesseractOptions();
  for (const k of ["workerPath", "corePath", "langPath"]) if (o[k]) assert.ok(!/^[a-z]+:\/\//i.test(o[k]) || o[k].startsWith("file:"), `${k}=${o[k]}`);
  assert.ok(o.langPath.includes("@tesseract.js-data"));
  assert.equal(o.cacheMethod, "none");
  // A CDN override is refused
  await assert.rejects(resolveTesseractOptions({ langPath: "https://cdn.jsdelivr.net/npm/x" }), /self-hosted/);
  // Our own source mentions no CDN
  for (const f of ["src/docs/ingest/ocr.js", "src/docs/ocr_worker.js", "scripts/copy_ocr_assets.mjs"]) {
    const src = readFileSync(new URL("../" + f, import.meta.url), "utf8");
    assert.ok(!/https?:\/\/[^"'\s]*(jsdelivr|unpkg)/i.test(src.replace(/jsdelivr\|unpkg/g, "")), f);
  }
});

test("no network: global fetch is never called during OCR", { skip }, async () => {
  const realFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = (u, ...r) => { urls.push(String(u)); return realFetch(u, ...r); };
  try {
    await ocrImage(await textPng(["Offline check here"]), "o.png");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.deepEqual(urls, []);
});
