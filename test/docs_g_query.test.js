// Lane G: runner, run(), formula-backed queries, cards, text helpers, dates, cache.
import test from "node:test";
import assert from "node:assert/strict";
import { run, cardsFor, getIndex, clearCache, setCacheCap, cacheSize, cacheStats, jsBackend } from "../src/docs/query/index.js";
import { stem, canon, numbersIn, parseLooseNumber, termSim, tokenize } from "../src/docs/query/text.js";
import { datePhrase, serialToISO, isoToSerial, monthNumber } from "../src/docs/query/dates.js";
import { compactRanges } from "../src/docs/query/runner.js";
import { demoWorkbook, parsedFrom, sheetFrom } from "./docs_g_helpers.js";

const wb = demoWorkbook();
const T = "Orders!A1:E11";
const tq = (extra) => ({ kind: "table", file: wb.id, table: T, ...extra });
const val = (r) => r.rows[0][0];

test("table detection on the demo ledger is what the tests assume", () => {
  const t = getIndex(wb).tables.find((x) => x.sheet === "Orders");
  assert.equal(t.id, T);
  assert.equal(t.columns.map((c) => c.name).join(","), "Date,Region,Product,Qty,Amount");
  assert.ok(t.totalRows.has(11));
});

// ---- filters
test("filter =, !=, in, contains (case and space insensitive)", () => {
  assert.equal(val(run([wb], tq({ filter: [{ col: "region", op: "=", value: "EAST" }], agg: [{ fn: "count" }] }))), 4);
  assert.equal(val(run([wb], tq({ filter: [{ col: "Region", op: "!=", value: "East" }], agg: [{ fn: "count" }] }))), 5);
  assert.equal(val(run([wb], tq({ filter: [{ col: "Region", op: "in", value: ["North", "West"] }], agg: [{ fn: "count" }] }))), 5);
  assert.equal(val(run([wb], tq({ filter: [{ col: "Product", op: "contains", value: "oo" }], agg: [{ fn: "count" }] }))), 3);
});

test("filter numeric comparisons and between", () => {
  const c = (op, value) => val(run([wb], tq({ filter: [{ col: "Amount", op, value }], agg: [{ fn: "count" }] })));
  assert.equal(c(">", 1000), 3); // 1200, 1400 (text), 1600
  assert.equal(c(">=", 1000), 4);
  assert.equal(c("<", 500), 2);
  assert.equal(c("<=", 500), 3);
  assert.equal(c("between", [500, 1000]), 4);
});

test("date filters take ISO strings and serials; dates come back as ISO", () => {
  const r = run([wb], tq({ filter: [{ col: "Date", op: "between", value: ["2025-02-01", "2025-03-31"] }], agg: [{ fn: "sum", col: "Amount" }] }));
  assert.equal(val(r), 800 + 1200 + 300 + 1400);
  const r2 = run([wb], tq({ agg: [{ fn: "min", col: "Date" }, { fn: "max", col: "Date" }] }));
  assert.deepEqual(r2.rows[0], ["2025-01-10", "2025-06-30"]);
  assert.equal(r2.columns[0].type, "date");
  assert.equal(val(run([wb], tq({ filter: [{ col: "Date", op: ">=", value: isoToSerial("2025-06-01") }], agg: [{ fn: "count" }] }))), 1);
});

// ---- aggregates
test("every aggregate; empty cells skipped; text numbers read as numbers with a note", () => {
  const a = (fn, col) => run([wb], tq({ agg: [{ fn, col }] }));
  assert.equal(val(a("sum", "Amount")), 1000 + 500 + 800 + 1200 + 300 + 1400 + 200 + 1600 + 600);
  assert.equal(val(a("avg", "Qty")), (10 + 5 + 2 + 3 + 7 + 1 + 4 + 6) / 8); // the empty Qty is skipped, not zero
  assert.equal(val(a("count", "Qty")), 8);
  assert.equal(val(run([wb], tq({ agg: [{ fn: "count" }] }))), 9);
  assert.equal(val(a("min", "Amount")), 200);
  assert.equal(val(a("max", "Amount")), 1600);
  assert.equal(val(a("count_distinct", "Product")), 3);
  assert.equal(val(a("median", "Amount")), 800);
  assert.ok(a("sum", "Amount").notes.some((n) => /stored as text/.test(n)));
});

test("the Total row is left out of aggregates and says so", () => {
  const r = run([wb], tq({ agg: [{ fn: "sum", col: "Qty" }] }));
  assert.equal(val(r), 38);
  assert.ok(r.notes.some((n) => /total row/i.test(n)));
});

test("group_by with sort and limit; date granularity", () => {
  const r = run([wb], tq({ group_by: ["Region"], agg: [{ fn: "sum", col: "Amount" }], sort: { by: "sum(Amount)", desc: true }, limit: 2 }));
  assert.deepEqual(r.rows[0], ["East", 3800]);
  assert.equal(r.rows[1][1], 1900);
  assert.equal(r.totalRows, 3);
  assert.ok(r.notes.some((n) => /Showing 2 of 3/.test(n)));
  const m = run([wb], tq({ group_by: ["Date:month"], agg: [{ fn: "count" }] }));
  assert.deepEqual(m.rows.slice(0, 2), [["2025-01", 2], ["2025-02", 2]]);
  const multi = run([wb], tq({ group_by: ["Region", "Product"], agg: [{ fn: "sum", col: "Qty" }, { fn: "count" }] }));
  assert.equal(multi.columns.map((c) => c.name).join("|"), "Region|Product|sum(Qty)|count");
});

test("plain rows with sort and limit", () => {
  const r = run([wb], tq({ sort: { by: "Amount", desc: true }, limit: 2 }));
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[0][4], 1600);
  assert.equal(r.rows[0][0], "2025-05-09");
});

test("limit is capped at 200 and defaults to 20", () => {
  const rows = [["id", "v"]];
  for (let i = 1; i <= 300; i++) rows.push([`k${i}`, i]);
  const big = parsedFrom("big1", "big.xlsx", [sheetFrom("S", rows)]);
  const q = { kind: "table", file: "big1", table: "S!A1:B301" };
  assert.equal(run([big], q).rows.length, 20);
  assert.equal(run([big], { ...q, limit: 9999 }).rows.length, 200);
  assert.equal(run([big], { ...q, limit: 9999 }).totalRows, 300);
});

// ---- sources
test("sources are compact ranges of the columns and rows used", () => {
  const r = run([wb], tq({ filter: [{ col: "Region", op: "=", value: "East" }], agg: [{ fn: "sum", col: "Amount" }] }));
  const refs = r.sources.map((s) => s.ref);
  assert.ok(refs.some((x) => x === "Orders!B2:B10"), refs.join(" ")); // the filter column: every data row was read (not the total row)
  assert.ok(refs.some((x) => x.startsWith("Orders!E")), refs.join(" ")); // the measure: matched rows only
  assert.ok(!refs.some((x) => /11$/.test(x)), "the total row is not cited");
  assert.equal(r.sources[0].file, wb.id);
  assert.equal(r.sources[0].name, "demo.xlsx");
});

test("compactRanges merges adjacent columns with the same rows and falls back to a bounding range", () => {
  const rows = (a, b) => new Set(Array.from({ length: b - a + 1 }, (_, i) => a + i));
  assert.deepEqual(compactRanges("S", new Map([[2, rows(4, 303)], [3, rows(4, 303)], [6, rows(4, 303)]])), ["S!B4:C303", "S!F4:F303"]);
  const scattered = new Set([4, 6, 8, 10, 12, 14, 16, 18, 20]);
  assert.deepEqual(compactRanges("S", new Map([[1, scattered]])), ["S!A4:A20"]);
  assert.deepEqual(compactRanges("S", new Map([[1, new Set([5])]])), ["S!A5"]);
});

// ---- errors
test("bad queries return an error result instead of throwing", () => {
  assert.match(run([wb], tq({ filter: [{ col: "Nope", op: "=", value: 1 }] })).error, /unknown column "Nope"/);
  assert.match(run([wb], { kind: "table", file: wb.id, table: "Nope!A1:B2" }).error, /unknown table/);
  assert.match(run([wb], tq({ agg: [{ fn: "sum", col: "Region" }] })).error, /text/);
  assert.match(run([wb], tq({ agg: [{ fn: "sum" }] })).error, /needs a column/);
  assert.match(run([wb], tq({ filter: [{ col: "Amount", op: "~", value: 1 }] })).error, /unknown filter op/);
  assert.match(run([wb], { kind: "table", file: "zzz", table: T }).error ?? "x", /./);
  assert.match(run([wb], { kind: "bogus" }).error, /unknown query kind/);
});

test("search queries are not run here", () => {
  const r = run([wb], { kind: "search", q: "hello" });
  assert.match(r.error, /search/);
  assert.equal(r.kind, "search");
});

test("a QueryBackend is pluggable", () => {
  const seen = [];
  const backend = { name: "fake", run: (table, q) => { seen.push(table.info.id); return { columns: [{ name: "x", type: "number" }], rows: [[42]], totalRows: 1, used: new Map(), notes: [], stats: null }; } };
  const r = run([wb], tq({ agg: [{ fn: "count" }] }), { backend });
  assert.deepEqual(seen, [T]);
  assert.equal(val(r), 42);
  assert.equal(jsBackend.name, "js");
});

// ---- cell / explain / whatif
test("cell queries: a cell, a defined name, a range", () => {
  const c = run([wb], { kind: "cell", file: wb.id, ref: "Inputs!B4" });
  assert.equal(val(c), 110);
  assert.match(c.summary, /Price with tax \(Inputs!B4\) = 110/);
  assert.match(c.summary, /=B2\*\(1\+B3\)/);
  const n = run([wb], { kind: "cell", file: wb.id, ref: "TaxRate" });
  assert.equal(val(n), 0.1);
  const rg = run([wb], { kind: "cell", file: wb.id, ref: "Orders!A2:C3" });
  assert.deepEqual(rg.rows[0], ["2025-01-10", "East", "Pen"]);
  assert.match(run([wb], { kind: "cell", file: wb.id, ref: "Nowhere!A1" }).error, /unknown reference/);
});

test("explain lists the formula and labelled precedents", () => {
  const r = run([wb], { kind: "explain", file: wb.id, ref: "Inputs!B4" });
  assert.match(r.summary, /calculated as =B2\*\(1\+B3\)/);
  assert.match(r.summary, /Unit price/);
  assert.match(r.summary, /Tax rate/);
  assert.equal(r.explain.formula, "B2*(1+B3)");
  assert.ok(r.sources.some((s) => s.ref === "Inputs!B2"));
});

test("whatif fills Result.whatif and a code-written summary", () => {
  const r = run([wb], { kind: "whatif", file: wb.id, set: { TaxRate: 0.2 }, watch: ["Inputs!B4"] });
  assert.match(r.summary, /If Tax rate \(Inputs!B3\) = 0.2 \(was 0.1\)/);
  assert.match(r.summary, /Price with tax \(Inputs!B4\) goes from 110 to 120/);
  assert.ok(Math.abs(r.whatif.before["Inputs!B4"].v - 110) < 1e-9);
  assert.ok(Math.abs(r.whatif.after["Inputs!B4"].v - 120) < 1e-9);
  assert.ok(Array.isArray(r.whatif.cannotRecalc));
  // the stored workbook is untouched
  assert.equal(val(run([wb], { kind: "cell", file: wb.id, ref: "Inputs!B4" })), 110);
  assert.match(run([wb], { kind: "whatif", file: wb.id, set: { Bogus: 1 }, watch: [] }).error, /unknown cell/);
});

test("whatif with nothing to watch follows the cells that change", () => {
  const r = run([wb], { kind: "whatif", file: wb.id, set: { "Inputs!B2": 200 }, watch: [] });
  assert.match(r.summary, /Price with tax/);
  assert.ok(r.notes.some((n) => /No output cell was named/.test(n)));
});

test("workbooks with no saved values are recalculated and noted", () => {
  const r = run([wb], { kind: "cell", file: wb.id, ref: "Inputs!B4" });
  assert.ok(r.notes.some((n) => /recalculated/.test(n)));
});

// ---- cards
test("cards: one per table, at most ~600 characters, with columns, samples and distinct values", () => {
  const cards = cardsFor(wb);
  assert.ok(cards.length >= 2);
  for (const c of cards) { assert.ok(c.text.length <= 600, `${c.text.length}: ${c.text}`); assert.equal(c.file, wb.id); assert.equal(c.name, "demo.xlsx"); }
  const orders = cards.find((c) => c.table === T);
  assert.match(orders.text, /10 rows/);
  assert.match(orders.text, /Region \(text: East\/West\/North\)/);
  assert.match(orders.text, /Amount \(currency INR\)/);
  assert.match(orders.text, /Sample: 2025-01-10\|East\|Pen\|10\|1,000/);
  assert.ok(cards.some((c) => /label\/value list/.test(c.text) && /Tax rate = 0.1/.test(c.text)));
  assert.ok(cards.some((c) => /defined names: TaxRate=Inputs!B3/.test(c.text)));
});

test("cards stay within the budget for a very wide table", () => {
  const head = Array.from({ length: 40 }, (_, i) => `Some long column name ${i}`);
  const rows = [head, ...Array.from({ length: 5 }, (_, r) => head.map((_, c) => (c % 3 ? r * 1000 + c : `value ${r} ${c} with some text`)))];
  const card = cardsFor(parsedFrom("wide1", "wide.xlsx", [sheetFrom("W", rows)]))[0];
  assert.ok(card.text.length <= 600, String(card.text.length));
});

test("documents get one outline card", () => {
  const doc = { version: 1, id: "d1", name: "terms.docx", kind: "docx", size: 1, parsedAt: 1, issues: [], doc: { blocks: [
    { id: "b1", kind: "heading", level: 1, text: "Service terms", prov: {} },
    { id: "b2", kind: "paragraph", text: "Payment is due in 30 days.", prov: {} },
    { id: "b3", kind: "heading", level: 2, text: "Refunds", prov: {} },
  ] } };
  const cards = cardsFor(doc);
  assert.equal(cards.length, 1);
  assert.match(cards[0].text, /Headings: Service terms; · Refunds/);
  assert.ok(cards[0].text.length <= 600);
  assert.equal(cards[0].table, undefined);
});

// ---- text and dates
test("stems, synonyms, numbers", () => {
  assert.equal(stem("products"), stem("product"));
  assert.equal(stem("reordering"), stem("reorder"));
  assert.equal(canon("sales"), canon("revenue"));
  assert.equal(canon("expenses"), canon("cost"));
  assert.equal(canon("qty"), canon("units"));
  assert.ok(termSim("revenu", "revenue") > 0 && termSim("thingamjig", "thingamajig") >= 0.7);
  assert.deepEqual(tokenize("EMI to income, 9%").slice(-2), ["9", "%"]);
  const n = numbersIn("borrow 60 lakh at 9% for 20 years");
  assert.deepEqual(n.map((x) => [x.value, x.percent, x.unit]), [[6000000, false, null], [9, true, null], [20, false, "year"]]);
  assert.equal(parseLooseNumber("₹1,23,456.50"), 123456.5);
  assert.equal(parseLooseNumber("12%"), 0.12);
  assert.equal(parseLooseNumber("(300)"), -300);
  assert.equal(parseLooseNumber("abc"), null);
});

test("date phrases: month, quarter, ranges, relative to the data", () => {
  const span = { min: isoToSerial("2025-01-01"), max: isoToSerial("2025-12-31") };
  const iso = (p) => [serialToISO(p.from), serialToISO(p.to)];
  assert.deepEqual(iso(datePhrase("units in July", span)), ["2025-07-01", "2025-07-31"]);
  assert.deepEqual(iso(datePhrase("sales in Q3", span)), ["2025-07-01", "2025-09-30"]);
  assert.deepEqual(iso(datePhrase("first quarter of 2024", span)), ["2024-01-01", "2024-03-31"]);
  assert.deepEqual(iso(datePhrase("from April to June", span)), ["2025-04-01", "2025-06-30"]);
  assert.deepEqual(datePhrase("April to June", span).months, [4, 5, 6]);
  assert.deepEqual(iso(datePhrase("the last 3 months", span)), ["2025-10-01", "2025-12-31"]);
  assert.deepEqual(iso(datePhrase("in 2025", span)), ["2025-01-01", "2025-12-31"]);
  assert.deepEqual(iso(datePhrase("February 2024", span)), ["2024-02-01", "2024-02-29"]);
  assert.equal(datePhrase("what may happen", span), null); // "may" the verb
  assert.equal(datePhrase("total revenue", span), null);
  assert.equal(monthNumber("Sept"), 9);
  assert.equal(serialToISO(45930), "2025-09-30");
});

// ---- the cache
test("the formula graph is cached per file id, in a size-capped Map", () => {
  clearCache();
  setCacheCap(2);
  const mk = (i) => demoWorkbook(`cache${i}`);
  const a = mk(1), b = mk(2), c = mk(3);
  const before = { ...cacheStats };
  const ia = getIndex(a);
  assert.equal(getIndex(a), ia, "second call returns the same index (and graph)");
  assert.equal(cacheStats.builds - before.builds, 1);
  assert.equal(cacheStats.hits - before.hits, 1);
  getIndex(b); getIndex(c);
  assert.equal(cacheSize(), 2, "capped");
  getIndex(a); // evicted earlier, built again
  assert.equal(cacheStats.builds - before.builds, 4);
  // many runs on one file build the graph once
  clearCache();
  const base = cacheStats.builds;
  for (let i = 0; i < 5; i++) run([a], { kind: "cell", file: a.id, ref: "Inputs!B4" });
  assert.equal(cacheStats.builds - base, 1);
  setCacheCap(8);
});
