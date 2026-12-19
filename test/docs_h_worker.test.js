import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openDB } from "idb";
import { createDocsWorker, handle, mergeOcr, PREVIEW_MAX_ROWS, PREVIEW_MAX_COLS } from "../src/docs/worker.js";
import { openStore } from "../src/docs/store/index.js";
import { ParseError, MODEL_VERSION, contentId } from "../src/docs/model/types.js";
import { ocrPdfPages } from "../src/docs/ingest/ocr.js";
import { fakeEmbedder, para, heading, docFile } from "./docs_h_helpers.mjs";

const FX = new URL("./fixtures/docs/", import.meta.url).pathname;
const fx = (n) => new Uint8Array(readFileSync(FX + n));
let n = 0;
const dbn = () => `h${++n}-${Math.random().toString(36).slice(2)}`;
const mk = (over = {}) => {
  const dbName = over.dbName || dbn();
  const core = createDocsWorker({
    openStore: () => openStore({ dbName }),
    loadQuery: async () => ({ cardsFor: () => [], resolve: () => ({ route: "doc", candidates: [], decided: false }), run: (files, q) => ({ kind: q.kind, rows: [], files: files.length }) }),
    ...over,
  });
  core.dbName = dbName;
  return core;
};
const one = async (core, id) => (await core.list()).find((f) => f.id === id);
const gate = () => { let go; const p = new Promise((r) => (go = r)); return { p, go }; };

test("pipeline: queued -> parsing -> ocr -> indexing -> embedding -> ready, with progress details", async () => {
  const seen = [];
  const pGate = gate(), oGate = gate();
  let core;
  const emb = fakeEmbedder({ delay: 20 });
  core = mk({
    embedder: emb,
    parsers: {
      pdf: async (bytes, name) => {
        seen.push((await one(core, id0)).stage);
        await pGate.p;
        return { version: MODEL_VERSION, id: "x", name, kind: "pdf", size: bytes.length, parsedAt: 1, doc: { pages: 2, pagesWithoutText: [2], blocks: [{ id: "p1-b1", kind: "paragraph", text: "Page one has text about service levels.", prov: { page: 1, source: "text" } }] }, issues: [] };
      },
    },
    ocr: {
      async pdf(bytes, pages, { onProgress }) {
        seen.push((await one(core, id0)).stage);
        onProgress({ page: 2, pages: 1, fraction: 0.5 });
        seen.push((await one(core, id0)).detail);
        await oGate.p;
        return { blocks: [{ id: "p2-b1", kind: "paragraph", text: "Scanned page two: invoice total 1,250.00", prov: { page: 2, source: "ocr", confidence: 91 } }], issues: [{ level: "warning", message: "odd glyphs", where: "page 2" }] };
      },
      cancel() {},
    },
  });
  const bytes = fx("service_terms.pdf");
  const id0 = await contentId(bytes);
  const id = await core.add("scan.pdf", bytes);
  assert.equal(id, id0);
  const first = await one(core, id);
  assert.ok(["queued", "parsing"].includes(first.stage));
  assert.equal(first.flags.enabled, true);
  assert.equal(first.flags.shareAnswers, false);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await one(core, id)).stage, "parsing");
  pGate.go();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await one(core, id)).stage, "ocr");
  assert.equal(seen[1], "ocr");
  assert.match(seen[2], /OCR page 1 of 1/);
  oGate.go();
  // after OCR the file is searchable while embedding goes on in the background
  let s;
  for (let i = 0; i < 100; i++) { s = await one(core, id); if (s.stage === "embedding") break; await new Promise((r) => setTimeout(r, 2)); }
  assert.equal(s.stage, "embedding");
  assert.equal(s.semantic, false);
  assert.match(s.detail, /embedding \d+\/\d+|loading|waiting/);
  const mid = await core.search({ q: "invoice total" });
  assert.equal(mid.semantic, false);
  assert.equal(mid.passages[0].prov.source, "ocr");
  assert.equal(mid.passages[0].prov.page, 2);
  await core.idle();
  s = await one(core, id);
  assert.equal(s.stage, "ready");
  assert.equal(s.semantic, true);
  assert.equal(s.document.ocrPages, 1);
  assert.equal(s.document.pages, 2);
  assert.equal(s.issues.warning, 1);
  assert.equal(s.issues.info, 1);
  assert.ok(s.issueList.some((i) => i.message === "odd glyphs"));
  assert.ok(s.timing.embedMs >= 0 && s.timing.embedUnits >= 2);
  assert.equal((await core.search({ q: "invoice total" })).semantic, true);
});

test("real parsers on the fixtures: docx, pdf, csv, txt, and sniffing beats the file name", async () => {
  const core = mk({ embedder: null });
  const csv = new TextEncoder().encode("Region,Revenue\nWest,10\nEast,20\n");
  const ids = {
    docx: await core.add("terms.docx", fx("service_terms.docx")),
    pdf: await core.add("terms.pdf", fx("service_terms.pdf")),
    csv: await core.add("sales.csv", csv),
    txt: await core.add("note.txt", new TextEncoder().encode("First paragraph.\n\nSecond one about refunds.")),
    renamed: await core.add("meeting.dat", fx("meeting_notes.docx")),
  };
  await core.idle();
  const by = Object.fromEntries((await core.list()).map((f) => [f.id, f]));
  assert.equal(by[ids.docx].kind, "docx");
  assert.equal(by[ids.pdf].kind, "pdf");
  assert.equal(by[ids.csv].kind, "csv");
  assert.equal(by[ids.csv].workbook.tables >= 1, true);
  assert.equal(by[ids.txt].kind, "text");
  assert.equal(by[ids.renamed].kind, "docx");
  for (const f of Object.values(by)) { assert.equal(f.stage, "ready", f.name + " " + JSON.stringify(f.issueList)); assert.equal(f.progress, 1); }
  const r = await core.search({ q: "refunds" });
  assert.equal(r.passages[0].name, "note.txt");
});

test("OCR on the scanned invoice, merged in page order (real tesseract in Node)", { timeout: 60000 }, async () => {
  const core = mk({
    embedder: null,
    ocr: {
      async pdf(bytes, pages, { onProgress }) { const issues = []; const blocks = await ocrPdfPages(bytes, pages, { onProgress, issues }); return { blocks, issues }; },
      cancel() {},
    },
  });
  const id = await core.add("scanned_invoice.pdf", fx("scanned_invoice.pdf"));
  await core.idle();
  const f = await one(core, id);
  assert.equal(f.stage, "ready", JSON.stringify(f.issueList));
  assert.ok(f.document.ocrPages >= 1);
  const pv = await core.preview({ id, page: 1 });
  assert.equal(pv.kind, "text");
  assert.ok(pv.blocks.length > 0 && pv.blocks[0].confidence > 50);
  const hit = await core.search({ q: "invoice" });
  assert.ok(hit.passages.length > 0);
  assert.equal(hit.passages[0].prov.source, "ocr");
});

test("OCR failure is a warning, not an error: the text layer is still searchable", async () => {
  const core = mk({
    embedder: null,
    parsers: { pdf: async (b, name) => ({ version: MODEL_VERSION, id: "x", name, kind: "pdf", size: 1, parsedAt: 1, doc: { pages: 2, pagesWithoutText: [2], blocks: [{ id: "p1-b1", kind: "paragraph", text: "Readable text on page one.", prov: { page: 1, source: "text" } }] }, issues: [] }) },
    ocr: { async pdf() { throw new Error("OCR files not found"); }, cancel() {} },
  });
  const id = await core.add("a.pdf", fx("service_terms.pdf"));
  await core.idle();
  const f = await one(core, id);
  assert.equal(f.stage, "ready");
  assert.equal(f.issues.warning, 1);
  assert.match(f.issueList[0].message, /could not be read: OCR files not found/);
  assert.equal((await core.search({ q: "readable" })).passages.length, 1);
});

test("images go through OCR", async () => {
  const core = mk({
    embedder: null,
    ocr: { async image(bytes, name) { return { version: MODEL_VERSION, id: "x", name, kind: "image", size: bytes.length, parsedAt: 1, doc: { pages: 1, blocks: [{ id: "p1-b1", kind: "paragraph", text: "Quarterly operations report", prov: { page: 1, source: "ocr", confidence: 88 } }] }, issues: [] }; }, cancel() {} },
  });
  const id = await core.add("shot.png", fx("ops_report_p2.png"));
  await core.idle();
  const f = await one(core, id);
  assert.equal(f.kind, "image");
  assert.equal(f.stage, "ready");
  assert.equal(f.document.ocrPages, 1);
});

test("failures become an error status with a readable message, and are not stored", async () => {
  const core = mk({
    embedder: null,
    parsers: { text: async () => { throw new ParseError("This file is too big to read.", "too_large"); } },
  });
  const bad = await core.add("x.txt", new TextEncoder().encode("hi"));
  const unknown = await core.add("blob.bin", new Uint8Array([1, 2, 3, 4, 5]));
  const garbage = await core.add("broken.docx", new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0, 0]));
  await core.idle();
  for (const id of [bad, unknown, garbage]) {
    const f = await one(core, id);
    assert.equal(f.stage, "error");
    assert.equal(f.issues.error, 1);
    assert.ok(f.issueList[0].message.length > 10);
  }
  assert.equal((await one(core, bad)).issueList[0].message, "This file is too big to read.");
  assert.match((await one(core, unknown)).issueList[0].message, /not supported/);
  const store = await openStore({ dbName: core.dbName });
  assert.equal((await store.list()).length, 0);
  // an errored file can be added again
  const again = await core.add("x.txt", new TextEncoder().encode("hi"));
  assert.equal(again, bad);
});

test("adding the same bytes twice keeps one entry", async () => {
  const core = mk({ embedder: null });
  const a = await core.add("a.txt", new TextEncoder().encode("same words here"));
  const b = await core.add("copy.txt", new TextEncoder().encode("same words here"));
  assert.equal(a, b);
  await core.idle();
  assert.equal((await core.list()).length, 1);
});

test("flags: default enabled, switch off removes the file from search/cards/resolve/run; remove deletes everything", async () => {
  const core = mk({ embedder: null });
  const id = await core.add("a.txt", new TextEncoder().encode("The warranty lasts two years."));
  await core.idle();
  assert.equal((await core.search({ q: "warranty" })).passages.length, 1);
  assert.deepEqual(await core.setFlags(id, { enabled: false, shareName: true }), { enabled: false, shareAnswers: false, shareName: true, allowRows: false, allowWhatIf: false, columns: [] });
  assert.equal((await core.search({ q: "warranty" })).passages.length, 0);
  assert.equal((await core.run({ kind: "search", q: "warranty" })).passages.length, 0);
  assert.equal((await core.resolve({ q: "x" })).route, "doc");
  assert.equal((await core.run({ kind: "cell", file: id, ref: "A1" })).error.length > 0, true);
  assert.equal((await one(core, id)).flags.shareName, true);
  await core.setFlags(id, { enabled: true });
  assert.equal((await core.search({ q: "warranty", files: [id] })).passages.length, 1);
  assert.equal((await core.search({ q: "warranty", files: ["nope"] })).passages.length, 0);
  assert.equal(await core.remove(id), "");
  assert.equal((await core.list()).length, 0);
  assert.equal((await core.search({ q: "warranty" })).passages.length, 0);
  const store = await openStore({ dbName: core.dbName });
  assert.equal((await store.list()).length, 0);
  await assert.rejects(core.setFlags(id, { enabled: true }), /No file/);
});

test("run(search) returns passages with citations; other kinds go to the query engine with enabled files", async () => {
  const seen = [];
  const core = mk({ embedder: null, loadQuery: async () => ({ cardsFor: () => [], run: (files, q, ctx) => { seen.push([files.map((f) => f.name), q.kind, typeof ctx.graph]); return { kind: q.kind, rows: [] }; } }) });
  await core.add("a.docx", fx("service_terms.docx"));
  await core.idle();
  const r = await core.run({ kind: "search", q: "payment terms" });
  assert.equal(r.kind, "search");
  assert.equal(r.totalRows, r.passages.length);
  assert.equal(r.sources.length, r.passages.length);
  assert.ok(r.sources[0].name === "a.docx" && r.sources[0].block);
  await core.run({ kind: "cell", file: (await core.list())[0].id, ref: "A1" });
  assert.deepEqual(seen, [[["a.docx"], "cell", "function"]]);
});

test("workbook: summary counts, cards searchable, preview grid capped at 200x30", async () => {
  const cells = [];
  const { colLetters } = await import("../src/docs/model/types.js");
  for (let r = 1; r <= 300; r++) for (let c = 1; c <= 40; c++) cells.push({ a: colLetters(c) + r, t: "number", v: r * c, ...(r === 2 && c === 1 ? { f: "A1*2", w: "2.00" } : {}) });
  const wb = {
    version: MODEL_VERSION, id: "x", name: "big.xlsx", kind: "xlsx", size: 5, parsedAt: 1, issues: [],
    workbook: { sheets: [{ name: "Data", hidden: false, range: "A1:AN300", cells, merges: [], tables: [{ id: "Data!A1:AN300", sheet: "Data", range: "A1:AN300", headerRow: 1, rows: 299, columns: [{ name: "Revenue", col: "A", type: "currency", nonEmpty: 299 }] }] }, { name: "Notes", hidden: true, range: null, cells: [], merges: [], tables: [] }], names: [] },
  };
  const core = mk({
    embedder: null,
    parsers: { xlsx: async () => wb },
    loadFormula: async () => ({ buildGraph: () => ({}), matchReport: () => ({ matchRate: 0.99 }) }),
    loadQuery: async () => ({ cardsFor: (p) => [{ table: "Data!A1:AN300", text: "Sales ledger: revenue per quarter" }] }),
  });
  const id = await core.add("big.xlsx", fx("excel-a/sales.xlsx"));
  await core.idle();
  const f = await one(core, id);
  assert.deepEqual({ ...f.workbook, columns: undefined }, { sheets: 2, tables: 1, formulas: 1, matchRate: 0.99, columns: undefined });
  assert.ok(Array.isArray(f.workbook.columns) && f.workbook.columns.length > 0);
  const s = await core.search({ q: "revenue per quarter" });
  assert.equal(s.cards[0].table, "Data!A1:AN300");
  assert.equal(s.cards[0].name, "big.xlsx");
  const p = await core.preview({ id });
  assert.equal(p.kind, "grid");
  assert.equal(p.sheet, "Data");
  assert.deepEqual(p.sheets, ["Data", "Notes"]);
  assert.equal(p.grid.length, PREVIEW_MAX_ROWS);
  assert.equal(p.grid[0].length, PREVIEW_MAX_COLS);
  assert.equal(p.range, "A1:AD200");
  assert.deepEqual(p.grid[1][0], { a: "A2", v: 2, t: "number", w: "2.00", f: "A1*2" });
  const q = await core.preview({ id, sheet: "Data", range: "B5:D7" });
  assert.equal(q.range, "B5:D7");
  assert.equal(q.grid.length, 3);
  assert.equal(q.grid[0][0].v, 10);
  const e = await core.preview({ id, sheet: "Notes" });
  assert.equal(e.grid.length, 1);
  assert.equal(e.grid[0][0].t, "empty");
  const far = await core.preview({ id, range: "A250:AN300" });
  assert.equal(far.range, "A250:AD300");
  // A defined name opens its sheet near the cell and says what to highlight.
  wb.workbook.names = [{ name: "TaxRate", ref: "Data!$C$40" }, { name: "Notes Area", ref: "'Notes'!$A$1:$B$2" }];
  const nm = await core.preview({ id, name: "taxrate" });
  assert.equal(nm.highlight, "C40");
  assert.equal(nm.sheet, "Data");
  assert.equal(nm.range, "A37:L136");
  const nm2 = await core.preview({ id, name: "Notes Area" });
  assert.equal(nm2.sheet, "Notes");
  assert.equal(nm2.highlight, "A1:B2");
  assert.equal((await core.preview({ id, name: "Nope" })).highlight, undefined);
});

test("preview of documents: PDF page text, and paging for documents without pages", async () => {
  const blocks = Array.from({ length: 250 }, (_, i) => para(`b${i}`, `Paragraph ${i}`, {}));
  blocks.unshift(heading("h", "Intro", 1, { headings: ["Intro"] }));
  const core = mk({ embedder: null, parsers: { docx: async () => docFile("x", "long.docx", blocks), pdf: async (b, name) => ({ version: MODEL_VERSION, id: "x", name, kind: "pdf", size: 1, parsedAt: 1, doc: { pages: 3, blocks: [{ id: "p1-b1", kind: "paragraph", text: "one", prov: { page: 1 } }, { id: "p2-b1", kind: "paragraph", text: "two", prov: { page: 2, source: "ocr", confidence: 77 } }] }, issues: [] }) } });
  const d = await core.add("long.docx", fx("service_terms.docx"));
  const p = await core.add("a.pdf", fx("service_terms.pdf"));
  await core.idle();
  const d1 = await core.preview({ id: d });
  assert.equal(d1.kind, "text");
  assert.equal(d1.pages, 3);
  assert.equal(d1.blocks.length, 100);
  assert.equal(d1.blocks[0].source, "Intro");
  assert.equal((await core.preview({ id: d, page: 3 })).blocks.length, 51);
  const p2 = await core.preview({ id: p, page: 2 });
  assert.equal(p2.page, 2);
  assert.equal(p2.pages, 3);
  assert.deepEqual(p2.blocks.map((b) => [b.text, b.confidence]), [["two", 77]]);
  assert.equal((await core.preview({ id: p, page: 3 })).blocks.length, 0);
  await assert.rejects(core.preview({ id: "nope" }), /not ready/);
  // A citation to a block finds its page: docx pages are 100 blocks, so b150 (index 151) is on page 2.
  assert.equal((await core.preview({ id: d, block: "b150" })).page, 2);
  assert.equal((await core.preview({ id: p, block: "p2-b1" })).page, 2);
  assert.equal((await core.preview({ id: d, block: "missing" })).page, 1);
});

test("reload: a new worker on the same database lists the files, searches them, and reuses stored vectors", async () => {
  const emb = fakeEmbedder({ groups: [["cancel", "terminate"], ["contract", "agreement"]] });
  const a = mk({ embedder: emb });
  const id = await a.add("terms.docx", fx("service_terms.docx"));
  await a.setFlags(id, { shareAnswers: true });
  await a.idle();
  assert.equal((await one(a, id)).semantic, true);
  const callsBefore = emb.calls;
  const hits = (await a.search({ q: "payment" })).passages.map((p) => p.block);

  const emb2 = fakeEmbedder({ groups: [["cancel", "terminate"], ["contract", "agreement"]] });
  const b = mk({ embedder: emb2, dbName: a.dbName, loadQuery: undefined });
  await b.ready();
  const f = await one(b, id);
  assert.equal(f.name, "terms.docx");
  assert.equal(f.flags.enabled, true);
  assert.equal(f.flags.shareAnswers, true);
  await b.idle();
  assert.equal((await one(b, id)).stage, "ready");
  assert.equal((await one(b, id)).semantic, true);
  assert.equal(emb2.calls, 0, "stored vectors were reused, nothing re-embedded");
  assert.deepEqual((await b.search({ q: "payment" })).passages.map((p) => p.block), hits);
  assert.ok(callsBefore > 0);
  // vectors for changed units are not reused
  const store = await openStore({ dbName: a.dbName });
  const v = await store.getVectors(id);
  await store.putVectors(id, { ...v, sig: "stale" });
  const c = mk({ embedder: fakeEmbedder(), dbName: a.dbName });
  await c.idle();
  assert.equal((await one(c, id)).semantic, true);
  assert.ok((await store.getVectors(id)).sig !== "stale");
});

test("reload re-parses stored originals whose model version is old", async () => {
  const dbName = dbn();
  const store = await openStore({ dbName });
  const bytes = new TextEncoder().encode("Old format paragraph about shipping.");
  const id = await contentId(bytes);
  await store.put({ version: 0, id, name: "old.txt", kind: "text", size: bytes.length, parsedAt: 1, doc: { blocks: [] }, issues: [] }, bytes);
  await store.setFlags(id, { enabled: true, shareAnswers: true });
  store.close();
  const core = mk({ embedder: null, dbName });
  await core.idle();
  const f = await one(core, id);
  assert.equal(f.stage, "ready");
  assert.equal(f.flags.shareAnswers, true, "flags survive a re-parse");
  assert.equal((await core.search({ q: "shipping" })).passages.length, 1);
  const s2 = await openStore({ dbName });
  assert.equal((await s2.get(id)).version, MODEL_VERSION);
});

test("embedding failure leaves the file ready with BM25 and an info issue", async () => {
  const core = mk({ embedder: fakeEmbedder({ failLoad: true }) });
  const id = await core.add("a.txt", new TextEncoder().encode("keyword search still works"));
  await core.idle();
  const f = await one(core, id);
  assert.equal(f.stage, "ready");
  assert.equal(f.semantic, false);
  assert.match(f.issueList.at(-1).message, /Semantic search is unavailable.*model download failed/);
  assert.equal(f.issues.error, 0);
  assert.equal((await core.search({ q: "keyword" })).semantic, false);
});

test("store DB v2 upgrade keeps v1 data and adds the vectors store", async () => {
  const dbName = dbn();
  const v1 = await openDB(dbName, 1, { upgrade(db) { for (const s of ["meta", "bodies", "originals"]) db.createObjectStore(s, { keyPath: "id" }); } });
  const parsed = docFile("old1", "legacy.docx", [para("b1", "legacy content")], { version: MODEL_VERSION });
  await v1.put("meta", { id: "old1", name: "legacy.docx", kind: "docx", size: 1, parsedAt: 1, version: MODEL_VERSION, issues: { info: 0, warning: 0, error: 0 }, enabled: true, shareAnswers: false, shareName: false, bodyBytes: 50, originalBytes: 0, hasOriginal: false, addedAt: 1 });
  await v1.put("bodies", { id: "old1", parsed });
  v1.close();
  const store = await openStore({ dbName });
  assert.deepEqual(await store.get("old1"), parsed);
  assert.equal((await store.list())[0].name, "legacy.docx");
  assert.equal(await store.getVectors("old1"), undefined);
  const rec = { model: "m", dim: 2, count: 1, keys: ["c1"], sig: "s", data: new Int8Array([1, -2]), scales: new Float32Array([0.5]) };
  assert.equal(await store.putVectors("old1", rec), true);
  const back = await store.getVectors("old1");
  assert.deepEqual([...back.data], [1, -2]);
  assert.deepEqual([...back.scales], [0.5]);
  await store.remove("old1");
  assert.equal(await store.getVectors("old1"), undefined);
  store.close();
  const raw = await openDB(dbName);
  assert.equal(raw.version, 2);
  assert.ok(raw.objectStoreNames.contains("vectors"));
  raw.close();
  // and a worker started on the upgraded v1 database loads the old file
  const v1b = dbn();
  const w = await openDB(v1b, 1, { upgrade(db) { for (const s of ["meta", "bodies", "originals"]) db.createObjectStore(s, { keyPath: "id" }); } });
  await w.put("meta", { id: "old1", name: "legacy.docx", kind: "docx", size: 1, parsedAt: 1, version: MODEL_VERSION, issues: { info: 0, warning: 0, error: 0 }, enabled: true, shareAnswers: false, shareName: false, bodyBytes: 50, originalBytes: 0, hasOriginal: false, addedAt: 1 });
  await w.put("bodies", { id: "old1", parsed });
  w.close();
  const core = mk({ embedder: fakeEmbedder(), dbName: v1b });
  await core.idle();
  assert.equal((await core.search({ q: "legacy" })).passages.length, 1);
  assert.equal((await one(core, "old1")).semantic, true);
});

test("mergeOcr puts OCR blocks in page order and updates pagesWithoutText", () => {
  const parsed = { version: 1, id: "x", name: "n.pdf", kind: "pdf", size: 1, parsedAt: 1, issues: [], doc: { pages: 4, pagesWithoutText: [2, 3], blocks: [{ id: "p1-b1", kind: "paragraph", text: "a", prov: { page: 1 } }, { id: "p4-b1", kind: "paragraph", text: "d", prov: { page: 4 } }] } };
  const m = mergeOcr(parsed, [{ id: "p2-b1", kind: "paragraph", text: "b", prov: { page: 2, source: "ocr" } }], [{ level: "warning", message: "No text found on this page.", where: "page 3" }]);
  assert.deepEqual(m.doc.blocks.map((b) => b.id), ["p1-b1", "p2-b1", "p4-b1"]);
  assert.deepEqual(m.doc.pagesWithoutText, [3]);
  assert.equal(m.issues.length, 2);
  assert.equal(parsed.doc.blocks.length, 2, "input untouched");
});

test("handle(): replies with result or error, and refuses unknown methods", async () => {
  const core = mk({ embedder: null });
  const out = [];
  await handle(core, { id: 1, method: "ready", args: [] }, (m) => out.push(m));
  await handle(core, { id: 2, method: "add", args: ["a.txt", new TextEncoder().encode("hello")] }, (m) => out.push(m));
  await handle(core, { id: 3, method: "nope", args: [] }, (m) => out.push(m));
  await handle(core, { id: 4, method: "preview", args: [{ id: "missing" }] }, (m) => out.push(m));
  assert.deepEqual(out[0], { id: 1, ok: true, result: true });
  assert.equal(out[1].ok, true);
  assert.equal(typeof out[1].result, "string");
  assert.deepEqual(out[2], { id: 3, ok: false, error: "Unknown method nope" });
  assert.equal(out[3].ok, false);
  assert.match(out[3].error, /not ready/);
});

test("workbook without saved formula values: match rate is null with a note, not 0%", async () => {
  const wb = {
    version: MODEL_VERSION, id: "x", name: "gen.xlsx", kind: "xlsx", size: 5, parsedAt: 1, issues: [],
    workbook: { names: [], sheets: [{ name: "S", hidden: false, range: "A1:B3", merges: [], tables: [], cells: [
      { a: "A1", t: "number", v: 1 }, { a: "B1", t: "error", v: "#ERROR!", f: "A1*2" },
      { a: "A2", t: "number", v: 2 }, { a: "B2", t: "error", v: "#ERROR!", f: "A2*2" },
      { a: "B3", t: "number", v: 6, f: "SUM(B1:B2)" } ] }] },
  };
  const core = mk({ embedder: null, parsers: { xlsx: async () => wb },
    loadFormula: async () => ({ buildGraph: () => ({}), matchReport: () => ({ matchRate: 0 }) }) });
  const id = await core.add("gen.xlsx", fx("excel-a/sales.xlsx"));
  await core.idle();
  const f = await one(core, id);
  assert.equal(f.workbook.matchRate, null);
  assert.equal(f.issues.info, 1);
  assert.match(f.issueList.find((i) => i.level === "info").message, /2 of 3 formulas have no saved values/);
});
