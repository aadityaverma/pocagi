import test from "node:test";
import assert from "node:assert/strict";
import { chunkDocument, unitsFor, unitsSignature, splitLong, CHUNK_CHARS } from "../src/docs/search/chunk.js";
import { Bm25Index, tokenize } from "../src/docs/search/bm25.js";
import { SearchIndex } from "../src/docs/search/hybrid.js";
import { quantize, packVectors, dotQ, defaultThreads } from "../src/docs/search/embed.js";
import { fakeEmbedder, para, heading, docFile } from "./docs_h_helpers.mjs";

const long = (w, n) => Array.from({ length: n }, (_, i) => `${w}${i} sentence number ${i} about the topic.`).join(" ");

test("chunks stay near 800 chars, carry heading path and page, and never cross a heading or page", () => {
  const f = docFile("f1", "terms.pdf", [
    heading("h1", "Payment", 1, { page: 1 }),
    para("p1", long("pay", 40), { page: 1 }),
    heading("h2", "Late fees", 2, { page: 2 }),
    para("p2", "A late fee of 2% applies after 30 days.", { page: 2 }),
    para("p3", "Fees are waived on request.", { page: 3 }),
  ]);
  const units = chunkDocument(f);
  assert.ok(units.length >= 4);
  for (const u of units) assert.ok(u.text.length <= CHUNK_CHARS * 1.5, `unit too long: ${u.text.length}`);
  const late = units.find((u) => u.text.includes("late fee of 2%"));
  assert.ok(late.prov.headings.includes("Late fees"));
  assert.equal(late.prov.page, 2);
  assert.ok(late.search.startsWith(late.prov.headings.join(" > ")));
  assert.equal(late.kind, "chunk");
  const p3 = units.find((u) => u.text.includes("waived"));
  assert.equal(p3.prov.page, 3, "a chunk does not span pages");
  assert.ok(units.every((u) => u.block && u.blocks.includes(u.block)));
  assert.equal(new Set(units.map((u) => u.key)).size, units.length);
});

test("a heading is kept with the text that follows it", () => {
  const f = docFile("f1", "a.docx", [heading("h1", "Termination"), para("p1", "Either party may end this agreement.")]);
  const [u, ...rest] = chunkDocument(f);
  assert.equal(rest.length, 0);
  assert.ok(u.text.includes("Termination") && u.text.includes("Either party"));
  assert.deepEqual(u.prov.headings, ["Termination"]);
});

test("tables are their own unit; big tables split between rows, header repeated, rows never cut", () => {
  const rows = [["Item", "Qty", "Price"], ...Array.from({ length: 60 }, (_, i) => [`Widget number ${i}`, String(i), `${i * 3}.00`])];
  const table = { id: "t1", kind: "table", text: rows.map((r) => r.join(" | ")).join("\n"), rows, prov: { page: 1 } };
  const f = docFile("f1", "inv.docx", [para("p0", "Intro text."), table, para("p9", "After the table.")]);
  const units = chunkDocument(f);
  const parts = units.filter((u) => u.block === "t1");
  assert.ok(parts.length > 1);
  const allLines = new Set(rows.slice(1).map((r) => r.join(" | ")));
  const seen = new Set();
  for (const u of parts) {
    const lines = u.text.split("\n");
    assert.equal(lines[0], "Item | Qty | Price", "header repeated");
    assert.ok(u.text.length <= CHUNK_CHARS + 100);
    for (const l of lines.slice(1)) { assert.ok(allLines.has(l), `row intact: ${l}`); seen.add(l); }
    assert.equal(u.prov.table, "t1");
  }
  assert.equal(seen.size, 60);
  assert.ok(units.find((u) => u.text.includes("Intro")) && units.find((u) => u.text.includes("After the table")));
  // a small table is one unit
  const small = chunkDocument(docFile("f2", "s", [{ id: "t", kind: "table", text: "a | b\n1 | 2", rows: [["a", "b"], ["1", "2"]], prov: {} }]));
  assert.equal(small.length, 1);
});

test("splitLong prefers sentence ends and never exceeds the limit", () => {
  const parts = splitLong(long("s", 60), 300);
  assert.ok(parts.length > 3);
  for (const p of parts) assert.ok(p.length <= 300);
  assert.equal(splitLong("x".repeat(1000), 300).join("").length, 1000);
});

test("workbook units are one card each, with the sheet as heading", () => {
  const parsed = { id: "w", name: "sales.xlsx", kind: "xlsx", workbook: { sheets: [{ name: "Sales", hidden: false, range: "A1:B3", cells: [], merges: [], tables: [{ id: "Sales!A1:B3", sheet: "Sales", range: "A1:B3", headerRow: 1, rows: 2, columns: [{ name: "Region", col: "A", type: "text", nonEmpty: 2 }, { name: "Revenue", col: "B", type: "currency", unit: "USD", nonEmpty: 2 }] }] }], names: [] }, issues: [] };
  const u = unitsFor(parsed);
  assert.equal(u.length, 1);
  assert.equal(u[0].kind, "card");
  assert.equal(u[0].block, "Sales!A1:B3");
  assert.deepEqual(u[0].prov.headings, ["Sales"]);
  assert.match(u[0].text, /Revenue/);
  const custom = unitsFor(parsed, [{ table: "Sales!A1:B3", text: "custom card" }]);
  assert.equal(custom[0].text, "custom card");
});

test("unitsSignature changes when the text changes", () => {
  const a = chunkDocument(docFile("f", "a", [para("p", "one")]));
  const b = chunkDocument(docFile("f", "a", [para("p", "two")]));
  assert.notEqual(unitsSignature(a), unitsSignature(b));
  assert.equal(unitsSignature(a), unitsSignature(chunkDocument(docFile("f", "a", [para("p", "one")]))));
});

test("BM25: ranks exact words and numbers, stems plurals, ignores stop words", () => {
  const idx = new Bm25Index();
  const mk = (file, texts) => texts.map((t, i) => ({ key: `${file}${i}`, file, kind: "chunk", search: t, text: t, prov: {} }));
  idx.setFile("a", mk("a", ["Invoice 4471 total due 1,250.00", "Payment terms are net 30 days", "Shipping to Mumbai"]));
  idx.setFile("b", mk("b", ["The invoices were paid late", "unrelated cooking recipe"]));
  assert.equal(idx.search("invoice 4471")[0].unit.text.startsWith("Invoice 4471"), true);
  assert.equal(idx.search("1250.00")[0].unit.key, "a0", "thousand separators are normalised");
  assert.ok(idx.search("invoices").some((r) => r.unit.key === "a0"), "plural matches singular");
  assert.deepEqual(tokenize("What is the total?"), ["total"]);
  assert.equal(idx.search("zzz").length, 0);
  idx.removeFile("a");
  assert.ok(idx.search("invoice").every((r) => r.unit.file === "b"));
  assert.equal(idx.search("net 30", { filter: (u) => u.file === "b" }).length, 0);
});

test("int8 quantisation: small error, packed record scores like the float vectors", () => {
  const e = fakeEmbedder({ dim: 32 });
  return e.embed(["alpha beta gamma", "delta epsilon"]).then(([v, w]) => {
    const { q, scale } = quantize(v);
    assert.ok(q instanceof Int8Array && q.length === 32);
    for (let i = 0; i < 32; i++) assert.ok(Math.abs(q[i] * scale - v[i]) <= scale / 2 + 1e-9);
    const rec = packVectors([v, w], { model: "m", keys: ["a", "b"], sig: "s" });
    assert.equal(rec.count, 2);
    assert.equal(rec.data.length, 64);
    const exact = v.reduce((s, x, i) => s + x * w[i], 0);
    assert.ok(Math.abs(dotQ(rec, 1, v) - exact) < 0.02);
    assert.ok(Math.abs(dotQ(rec, 0, v) - 1) < 0.02);
  });
});

test("defaultThreads: half the cores, between 1 and 4", () => {
  assert.equal(defaultThreads(1), 1);
  assert.equal(defaultThreads(4), 2);
  assert.equal(defaultThreads(8), 4);
  assert.equal(defaultThreads(32), 4);
});

async function build(embedder, vectors = true) {
  const ix = new SearchIndex({ embedder, queryTimeoutMs: 200 });
  const a = docFile("a", "terms.docx", [
    heading("h1", "Termination"),
    para("p1", "Either party may terminate this agreement with 30 days written notice."),
    heading("h2", "Payment"),
    para("p2", "Invoices are payable within 45 days of receipt."),
  ]);
  const b = docFile("b", "notes.docx", [para("p1", "The team lunch is on Friday at noon in the cafeteria.")]);
  for (const f of [a, b]) {
    const units = unitsFor(f);
    ix.setUnits(f.id, units);
    if (vectors) {
      const vecs = await embedder.embed(units.map((u) => u.search));
      assert.ok(ix.setVectors(f.id, packVectors(vecs, { model: embedder.model, keys: units.map((u) => u.key), sig: "x" })));
    }
  }
  return ix;
}

test("BM25 alone: semantic false, exact-word hit works, paraphrase misses", async () => {
  const ix = await build(null, false);
  const hit = await ix.search("terminate agreement notice");
  assert.equal(hit.semantic, false);
  assert.equal(hit.passages[0].file, "a");
  assert.equal(hit.passages[0].parts.semantic, undefined);
  const miss = await ix.search("how do I cancel the contract");
  assert.equal(miss.passages.length, 0, "no shared words, BM25 finds nothing");
});

test("hybrid: a paraphrase is found through embeddings and fusion keeps both parts", async () => {
  const emb = fakeEmbedder({ groups: [["terminate", "cancel", "end"], ["agreement", "contract"], ["notice", "warning"]] });
  const ix = await build(emb);
  const r = await ix.search("how do I cancel the contract");
  assert.equal(r.semantic, true);
  assert.equal(r.passages[0].file, "a");
  assert.match(r.passages[0].text, /terminate/);
  assert.ok(r.passages[0].parts.semantic > 0.2);
  const both = await ix.search("terminate agreement notice");
  assert.ok(both.passages[0].parts.bm25 > 0 && both.passages[0].parts.semantic > 0);
  // fused score of a unit in both rankings beats a unit in one
  const [first, second] = both.passages;
  assert.ok(first.score >= second.score);
  assert.deepEqual(first.prov.headings, ["Termination"]);
});

test("file scope: files outside the list are never returned", async () => {
  const ix = await build(fakeEmbedder());
  const r = await ix.search("lunch cafeteria agreement", { files: ["b"] });
  assert.ok(r.passages.every((p) => p.file === "b"));
});

test("vectors that do not match the units are rejected; removing a file drops its vectors", async () => {
  const emb = fakeEmbedder();
  const ix = await build(emb);
  assert.equal(ix.hasVectors("a"), true);
  const units = unitsFor(docFile("c", "c", [para("p", "hello")]));
  ix.setUnits("c", units);
  assert.equal(ix.setVectors("c", packVectors([], { model: "m", keys: [], sig: "" })), false);
  assert.equal(ix.hasVectors("c"), false);
  ix.removeFile("a");
  assert.equal(ix.hasVectors("a"), false);
  assert.ok((await ix.search("terminate")).passages.every((p) => p.file !== "a"));
});

test("embedder failing or slow falls back to BM25 without throwing", async () => {
  const bad = fakeEmbedder({ groups: [["cancel", "terminate"]] });
  const ix = await build(bad);
  bad.loaded = false;
  bad.embed = async () => { throw new Error("boom"); };
  const r = await ix.search("terminate notice");
  assert.equal(r.semantic, false);
  assert.ok(r.passages.length > 0);
  const slow = fakeEmbedder({ loadDelay: 600 });
  const ix2 = await build(slow);
  slow.loaded = false;
  const t0 = Date.now();
  const r2 = await ix2.search("terminate notice");
  assert.ok(Date.now() - t0 < 500);
  assert.equal(r2.semantic, false);
});

test("card hits are returned as cards for workbooks", async () => {
  const ix = new SearchIndex({});
  ix.setUnits("w", [{ key: "t:S!A1:B3", file: "w", name: "s.xlsx", kind: "card", block: "S!A1:B3", blocks: ["S!A1:B3"], text: "Table S!A1:B3: Region, Revenue", search: "Table S!A1:B3: Region, Revenue", prov: {} }]);
  const r = await ix.search("revenue by region");
  assert.equal(r.cards.length, 1);
  assert.equal(r.cards[0].table, "S!A1:B3");
  assert.equal(r.passages[0].block, "S!A1:B3");
});

test("optional: the real bge-small model ranks a paraphrase first", { skip: process.env.DOCS_REAL_EMBED !== "1" }, async () => {
  const { createTransformersEmbedder } = await import("../src/docs/search/embed.js");
  const emb = createTransformersEmbedder({ threads: 2 });
  const ix = await build(emb);
  const r = await ix.search("how do I cancel the contract?");
  assert.equal(r.semantic, true);
  assert.equal(r.passages[0].file, "a");
});
