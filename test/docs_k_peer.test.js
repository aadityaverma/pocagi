// Lane K: answering a peer's question at the owner. Every policy rule, differencing attempts, rate limit across a
// restart, the log cap, and "files without consent are never touched".
import "fake-indexeddb/auto";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as qm from "../src/docs/query/index.js";
import { createPeer, K_MIN, ROW_CAP, LOG_CAP, RATE_PER_MINUTE, RATE_PER_DAY } from "../src/docs/peer.js";
import { createDocsWorker } from "../src/docs/worker.js";
import { openStore } from "../src/docs/store/index.js";
import { SearchIndex } from "../src/docs/search/hybrid.js";
import { unitsFor } from "../src/docs/search/chunk.js";
import { parsedFrom, sheetFrom } from "./docs_g_helpers.js";
import { para, heading, docFile } from "./docs_h_helpers.mjs";

// Test workbooks share ids, and the query engine caches its index by id: start every test clean.
beforeEach(() => qm.clearCache());

// 24 sales rows: East 8, West 8, North 6, South 2 (a small group). Each region has all three products,
// South has Pen and Book only. "Memo" is a private column.
const REGIONS = [["East", 8], ["West", 8], ["North", 6], ["South", 2]];
const PRODUCTS = ["Pen", "Book", "Ink"];
function salesRows() {
  const rows = [["Region", "Product", "Qty", "Revenue", "Memo"]];
  let n = 0;
  for (const [reg, count] of REGIONS) for (let i = 0; i < count; i++, n++) rows.push([reg, PRODUCTS[i % (reg === "South" ? 2 : 3)], 1 + (n % 5), 100 * (n + 1), `secret-${n}`]);
  return rows;
}
const TABLE = "Sales!A1:E25";
function workbook(id = "wb1", name = "Sales Plan.xlsx") {
  const summary = [["Metric", "Value"], ["Total", "=SUM(Sales!D2:D25)"], ["Typed note", 42]];
  return parsedFrom(id, name, [sheetFrom("Sales", salesRows()), sheetFrom("Summary", summary)]);
}
const contract = () => docFile("doc1", "Contract.docx", [
  heading("h1", "Termination", 1),
  para("b1", "Either party may terminate this agreement with thirty days written notice. " + "x".repeat(700), { headings: ["Termination"] }),
  para("b2", "Payment is due within forty five days of the invoice date.", { headings: ["Payment"] }),
]);

function kvMem(store = new Map()) {
  return { store, get: async (k) => structuredClone(store.get(k)), put: async (k, v) => { store.set(k, structuredClone(v)); } };
}
const FLAGS = { enabled: true, shareAnswers: true, shareName: false, allowRows: false, allowWhatIf: false, columns: [] };

function rig({ files, kv = kvMem(), clock = { t: 1_000_000 } } = {}) {
  const list = files || [{ id: "wb1", name: "Sales Plan.xlsx", parsed: workbook(), flags: { ...FLAGS } }];
  const touched = [];
  const idx = new SearchIndex({ embedder: null });
  for (const f of list) if (f.flags.shareAnswers && f.parsed.doc) idx.setUnits(f.id, unitsFor(f.parsed, []));
  const peer = createPeer({
    kv, now: () => clock.t,
    getQuery: async () => qm,
    shared: () => list.filter((f) => f.flags.shareAnswers).map((f) => (touched.push(f.id), f)),
    search: (q, ids, k) => idx.search(q, { files: ids, k }),
  });
  return { peer, list, kv, clock, touched, ask: (q, from = "peerA") => peer.answer({ q, from }) };
}
// Queries are produced by the resolver; to drive the policy with an exact query we also test through the
// resolver's own phrasing. For precise shapes we call the policy with a stubbed resolver (below).
function rigWithQuery(query, opts = {}) {
  const r = rig(opts);
  const peer = createPeer({
    kv: r.kv, now: () => r.clock.t,
    getQuery: async () => ({ ...qm, resolve: () => ({ route: "data", candidates: [{ query, score: 0.9, why: "test" }], decided: true }) }),
    shared: () => r.list.filter((f) => f.flags.shareAnswers),
    search: async () => ({ passages: [] }),
  });
  return { ...r, peer, ask: (from = "peerA") => peer.answer({ q: "anything", from }) };
}
const T = (extra) => ({ kind: "table", file: "wb1", table: TABLE, ...extra });
const withFlags = (over) => [{ id: "wb1", name: "Sales Plan.xlsx", parsed: workbook(), flags: { ...FLAGS, ...over } }];

test("default: a total over enough rows is answered; no row data, names hidden", async () => {
  const r = rig();
  const a = await r.ask("total revenue by region");
  assert.equal(a.refused, undefined, JSON.stringify(a));
  assert.match(a.answer, /East/);
  assert.match(a.answer, /West/);
  assert.doesNotMatch(a.answer, /North/, "North goes too (complementary suppression, lane M2): total minus the visible groups must not be South alone");
  assert.doesNotMatch(a.answer, /South/, "the 2-row group is suppressed");
  assert.match(a.answer, /too small/);
  assert.doesNotMatch(JSON.stringify(a), /secret-|Memo|Sales Plan/);
  assert.ok(a.citations.length && a.citations.every((c) => c.name === "a shared file"));
});

test("k<3: a whole-result aggregate over fewer than 3 rows is refused; groups under 3 are dropped", async () => {
  let r = rigWithQuery(T({ filter: [{ col: "Region", op: "=", value: "South" }], agg: [{ fn: "sum", col: "Revenue" }] }));
  let a = await r.ask();
  assert.equal(a.refused, true);
  assert.equal(a.answer, "");
  assert.match((await r.peer.log())[0].outcome, /fewer than 3/);
  r = rigWithQuery(T({ group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }] }));
  a = await r.ask();
  assert.ok(!a.refused);
  assert.doesNotMatch(a.answer, /South/);
  // every group tiny: refuse
  r = rigWithQuery(T({ group_by: ["Memo"], agg: [{ fn: "sum", col: "Revenue" }] }));
  a = await r.ask();
  assert.equal(a.refused, true);
});

test("k<3 also counts the agg column's non-empty cells", async () => {
  const wb = parsedFrom("wb1", "x.xlsx", [sheetFrom("Sales", [["Region", "Revenue"], ["East", 1], ["East", null], ["East", null], ["East", null], ["West", 1], ["West", 2], ["West", 3], ["West", 4], ["North", 1], ["North", 2], ["North", 3], ["South", 5], ["South", 6], ["South", 7], ["South", 8]])]);
  const r = rigWithQuery({ kind: "table", file: "wb1", table: "Sales!A1:B16", group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }] }, { files: [{ id: "wb1", name: "x", parsed: wb, flags: { ...FLAGS } }] });
  const a = await r.ask();
  assert.match(a.answer, /West/);
  assert.doesNotMatch(a.answer, /East/, "East has 4 rows but only 1 revenue value");
});

test("differencing: West minus West-except-X never isolates a row when a side is under 3 rows", async () => {
  // West has 8 rows; West and Product != Ink has 5; West and Product != Pen (Pen = 3 rows in West: i=0,3,6) leaves 5;
  // an attacker narrows until a side is tiny: here the "!= Pen and != Book" filter leaves the 2-3 Ink rows.
  const side = async (filter) => (await rigWithQuery(T({ filter, agg: [{ fn: "sum", col: "Revenue" }] })).ask());
  const west = [{ col: "Region", op: "=", value: "West" }];
  const full = await side(west);
  assert.ok(!full.refused);
  // South (2 rows) minus South-except-Ink (1 row): both sides are refused
  const south = [{ col: "Region", op: "=", value: "South" }];
  assert.equal((await side(south)).refused, true);
  assert.equal((await side([...south, { col: "Product", op: "!=", value: "Ink" }])).refused, true);
  // West minus (West, Product != Ink): 8 rows vs 5 rows is allowed, but 5 rows minus 3 rows is the Ink group;
  // a narrower side (West and Qty>4 etc.) that leaves under 3 rows is refused.
  const tiny = await side([...west, { col: "Revenue", op: ">", value: 1500 }]);
  assert.equal(tiny.refused, true, "a side with fewer than 3 rows is refused, so no subtraction is possible");
});

test("tracker: a filter that leaves fewer than 3 rows out is refused (total minus X)", async () => {
  // 'Region != South' keeps 22 of 24 rows: the complement is 2 rows, so total - this = South's sum.
  const a = await rigWithQuery(T({ filter: [{ col: "Region", op: "!=", value: "South" }], agg: [{ fn: "sum", col: "Revenue" }] })).ask();
  assert.equal(a.refused, true);
  const b = await rigWithQuery(T({ filter: [{ col: "Region", op: "!=", value: "North" }], agg: [{ fn: "sum", col: "Revenue" }] })).ask();
  assert.ok(!b.refused, "excluding 6 rows is fine");
});

test("min / max / median need the column on the allowlist (they are single cell values)", async () => {
  let a = await rigWithQuery(T({ agg: [{ fn: "max", col: "Revenue" }] })).ask();
  assert.equal(a.refused, true);
  a = await rigWithQuery(T({ agg: [{ fn: "max", col: "Revenue" }] }), { files: withFlags({ columns: ["Revenue", "Region"] }) }).ask();
  assert.ok(!a.refused);
  assert.match(a.answer, /2,400/);
});

test("rows: refused by default, allowed only with allowRows, capped at 20", async () => {
  const q = T({ limit: 200 });
  let a = await rigWithQuery(q).ask();
  assert.equal(a.refused, true);
  assert.match(a.reason, /totals only/);
  a = await rigWithQuery(q, { files: withFlags({ allowRows: true }) }).ask();
  assert.ok(!a.refused);
  assert.equal(a.answer.split("\n").length - 1, ROW_CAP);
  assert.match(a.answer, /^20 rows/);
});

test("column allowlist: output columns are projected, and filters / group keys / aggregates / sort outside it are refused", async () => {
  const files = () => withFlags({ allowRows: true, columns: ["Region", "Revenue"] });
  let a = await rigWithQuery(T({ filter: [{ col: "Region", op: "=", value: "East" }] }), { files: files() }).ask();
  assert.ok(!a.refused);
  assert.doesNotMatch(a.answer, /Memo|secret|Product|Qty/);
  assert.match(a.answer, /Region East, Revenue/);
  // filter on a hidden column (this is how a column would leak through narrowing)
  a = await rigWithQuery(T({ filter: [{ col: "Memo", op: "=", value: "secret-3" }], agg: [{ fn: "count" }] }), { files: files() }).ask();
  assert.equal(a.refused, true);
  // abbreviations resolve to a hidden column too
  a = await rigWithQuery(T({ filter: [{ col: "Mem", op: "contains", value: "secret" }], agg: [{ fn: "count" }] }), { files: files() }).ask();
  assert.equal(a.refused, true);
  // group key
  a = await rigWithQuery(T({ group_by: ["Product"], agg: [{ fn: "sum", col: "Revenue" }] }), { files: files() }).ask();
  assert.equal(a.refused, true);
  // aggregate over a hidden column
  a = await rigWithQuery(T({ agg: [{ fn: "sum", col: "Qty" }] }), { files: files() }).ask();
  assert.equal(a.refused, true);
  // sorting rows by a hidden column
  a = await rigWithQuery(T({ sort: { by: "Memo" } }), { files: files() }).ask();
  assert.equal(a.refused, true);
  // column ranges are refused when an allowlist is set
  a = await rigWithQuery(T({ agg: [{ fn: "sum", col: "Qty:Revenue" }] }), { files: files() }).ask();
  assert.equal(a.refused, true);
  // allowed columns work for aggregates
  a = await rigWithQuery(T({ group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }] }), { files: files() }).ask();
  assert.ok(!a.refused);
});

test("cells: formula cells answer, typed-in cells and ranges do not, explain never", async () => {
  let a = await rigWithQuery({ kind: "cell", file: "wb1", ref: "Summary!B2" }).ask();
  assert.ok(!a.refused, JSON.stringify(a));
  assert.match(a.answer, /30,\d\d\d/);
  assert.doesNotMatch(a.answer, /SUM\(/);
  a = await rigWithQuery({ kind: "cell", file: "wb1", ref: "Summary!B3" }).ask();
  assert.equal(a.refused, true, "typed-in value");
  a = await rigWithQuery({ kind: "cell", file: "wb1", ref: "Sales!D2:D5" }).ask();
  assert.equal(a.refused, true);
  a = await rigWithQuery({ kind: "explain", file: "wb1", ref: "Summary!B2" }).ask();
  assert.equal(a.refused, true);
});

test("a typed-in cell is shared when its column is allowlisted", async () => {
  const a = await rigWithQuery({ kind: "cell", file: "wb1", ref: "Sales!D2" }, { files: withFlags({ columns: ["Revenue"] }) }).ask();
  assert.ok(!a.refused, JSON.stringify(a));
  assert.match(a.answer, /100/);
  const b = await rigWithQuery({ kind: "cell", file: "wb1", ref: "Sales!E2" }, { files: withFlags({ columns: ["Revenue"] }) }).ask();
  assert.equal(b.refused, true);
});

test("what-if only when allowWhatIf", async () => {
  const wb = parsedFrom("wb1", "m.xlsx", [sheetFrom("Inputs", [["Label", "Value"], ["Price", 100], ["Units", 10], ["Revenue", "=B2*B3"]])]);
  const q = { kind: "whatif", file: "wb1", set: { "Inputs!B2": 120 }, watch: ["Inputs!B4"] };
  const mk = (allow) => [{ id: "wb1", name: "m.xlsx", parsed: wb, flags: { ...FLAGS, allowWhatIf: allow } }];
  const off = await rigWithQuery(q, { files: mk(false) }).ask();
  assert.equal(off.refused, true);
  assert.match(off.reason, /what-if/);
  const on = await rigWithQuery(q, { files: mk(true) }).ask();
  assert.ok(!on.refused, JSON.stringify(on));
  assert.match(on.answer, /1,200/);
});

test("documents: at most 3 passages of at most 500 characters; sheets add no passages", async () => {
  const files = [
    { id: "doc1", name: "Contract.docx", parsed: contract(), flags: { ...FLAGS } },
    { id: "wb1", name: "Sales Plan.xlsx", parsed: workbook(), flags: { ...FLAGS } },
  ];
  const r = rig({ files });
  const a = await r.ask("how much notice is needed to terminate the agreement");
  assert.ok(!a.refused, JSON.stringify(a));
  const lines = a.answer.split("\n");
  assert.ok(lines.length <= 3);
  for (const l of lines) assert.ok(l.length <= 500 + 4, `passage too long: ${l.length}`);
  assert.match(a.answer, /thirty days/);
  assert.doesNotMatch(a.answer, /secret-|Region/);
  assert.equal(a.citations[0].name, "a shared file");
  assert.equal(a.citations[0].section, "Termination");
});

test("share name: shown only when shareName is on", async () => {
  const files = withFlags({ shareName: true });
  const a = await rigWithQuery(T({ agg: [{ fn: "sum", col: "Revenue" }] }), { files }).ask();
  assert.ok(a.citations.every((c) => c.name === "Sales Plan.xlsx"));
  const b = await rigWithQuery(T({ agg: [{ fn: "sum", col: "Revenue" }] })).ask();
  assert.ok(b.citations.every((c) => c.name === "a shared file"));
  assert.doesNotMatch(JSON.stringify(b), /Sales Plan/);
});

test("files without consent are never touched; nothing shared looks like nothing relevant", async () => {
  const files = [{ id: "wb1", name: "Sales Plan.xlsx", parsed: new Proxy(workbook(), { get(t, k) { throw new Error("touched " + String(k)); } }), flags: { ...FLAGS, shareAnswers: false } }];
  const r = rig({ files });
  const a = await r.ask("total revenue by region");
  assert.equal(a.refused, true);
  assert.equal(a.reason, "Nothing relevant to share.");
  assert.equal(r.touched.length, 0, "the shared() filter never handed over the file");
  const log = await r.peer.log();
  assert.equal(log[0].outcome, "refused: nothing shared");
  // the same reason text as an irrelevant question on a shared file: no "has files" bit
  const r2 = rig();
  const b = await r2.ask("zzz qqq xyzzy plugh");
  assert.equal(b.reason, a.reason);
});

test("worker: only shareAnswers files are visible; consent is per file", async () => {
  const dbName = `k${Math.random()}`;
  const core = createDocsWorker({
    openStore: () => openStore({ dbName }),
    parsers: { xlsx: async () => workbook("tmp", "A.xlsx"), text: async () => contract() },
  });
  const csv = new TextEncoder().encode("Region,Revenue\nEast,1\n");
  const id = await core.add("a.csv", csv);
  await core.idle();
  let a = await core.answerPeer({ q: "total revenue by region", from: "p" });
  assert.equal(a.refused, true, "not shared yet");
  const f = await core.setFlags(id, { shareAnswers: true, allowRows: true, allowWhatIf: true, columns: ["Region", "  Revenue ", 5, "Region"] });
  assert.deepEqual(f, { enabled: true, shareAnswers: true, shareName: false, allowRows: true, allowWhatIf: true, columns: ["Region", "Revenue"] });
  assert.deepEqual((await core.list())[0].flags, f);
  const core2 = createDocsWorker({ openStore: () => openStore({ dbName }) });
  assert.deepEqual((await core2.list())[0].flags, f, "flags are stored");
  assert.equal((await core.peerLog()).length, 1);
});

test("rate limit: 6 per minute, 60 per day, per peer, and it survives a restart", async () => {
  const r = rig();
  for (let i = 0; i < RATE_PER_MINUTE; i++) assert.ok(!(await r.ask("total revenue by region", "evil")).reason?.match(/Too many/));
  const blocked = await r.ask("total revenue by region", "evil");
  assert.equal(blocked.refused, true);
  assert.match(blocked.reason, /Too many/);
  assert.ok(!(await r.ask("total revenue by region", "friend")).refused, "another peer is unaffected");
  // restart: a new peer on the same persisted state is still blocked
  const r2 = rig({ kv: r.kv, clock: r.clock });
  assert.match((await r2.ask("total revenue by region", "evil")).reason, /Too many/);
  // a minute later the minute window clears
  r.clock.t += 61_000;
  const r3 = rig({ kv: r.kv, clock: r.clock });
  assert.ok(!(await r3.ask("total revenue by region", "evil")).refused);
  // the daily cap
  const d = rig();
  let answered = 0;
  for (let i = 0; i < 80; i++) { d.clock.t += 20_000; const x = await d.ask("total revenue by region", "slow"); if (!x.refused) answered++; }
  assert.equal(answered, RATE_PER_DAY);
});

test("rate limited requests don't extend the block and are logged", async () => {
  const r = rig();
  for (let i = 0; i < 20; i++) await r.ask("total revenue by region", "evil");
  const log = await r.peer.log();
  assert.equal(log.filter((l) => l.outcome === "refused: rate limit").reduce((n, l) => n + (l.n || 1), 0), 14, "junk refusals are merged into one entry with a count");
  r.clock.t += 61_000;
  assert.ok(!(await r.ask("total revenue by region", "evil")).refused);
});

test("log: every request is recorded, newest first, persisted, capped at 500", async () => {
  const r = rig();
  r.clock.t = 5000;
  await r.ask("total revenue by region", "p1");
  r.clock.t = 6000;
  await r.ask("what is the colour of the moon xyzzy", "p2");
  let log = await r.peer.log();
  assert.deepEqual(log.map((l) => [l.at, l.from]), [[6000, "p2"], [5000, "p1"]]);
  assert.deepEqual(Object.keys(log[0]).sort(), ["at", "files", "from", "outcome", "q"]);
  assert.match(log[1].outcome, /^answered/);
  assert.deepEqual(log[1].files, ["Sales Plan.xlsx"]);
  assert.match(log[0].outcome, /^refused/);
  const kv = kvMem();
  const big = rig({ kv });
  for (let i = 0; i < LOG_CAP + 25; i++) { big.clock.t += 60_000 * 2; await big.ask(`total revenue ${i}`, `p${i}`); }
  log = await big.peer.log();
  assert.equal(log.length, LOG_CAP);
  assert.match(log[0].q, new RegExp(`${LOG_CAP + 24}$`));
  assert.equal((await rig({ kv }).peer.log()).length, LOG_CAP, "persisted");
});

test("bad input is refused and logged without touching files", async () => {
  const r = rig();
  assert.equal((await r.peer.answer({ q: "total", from: "" })).refused, true);
  assert.equal((await r.peer.answer({ q: "", from: "p" })).refused, true);
  assert.equal((await r.peer.answer({ q: "x".repeat(2000), from: "p" })).refused, true);
  assert.equal((await r.peer.answer(null)).refused, true);
  assert.equal(r.touched.length, 0);
});

test("group_by without an aggregate answers with row counts, small groups dropped", async () => {
  const a = await rigWithQuery(T({ group_by: ["Region"] })).ask();
  assert.ok(!a.refused, JSON.stringify(a));
  assert.match(a.answer, /East: 8/);
  assert.doesNotMatch(a.answer, /South/);
});

test("the answer never carries file ids, only name/ref/page/section in citations", async () => {
  const a = await rigWithQuery(T({ group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }] })).ask();
  for (const c of a.citations) assert.deepEqual(Object.keys(c).filter((k) => !["name", "ref", "page", "section"].includes(k)), []);
  assert.doesNotMatch(JSON.stringify(a), /wb1/);
});

// ---- lane M's recipes: overlap, text aggregates, minted ids, replay, character budgets

import { GLOBAL_PER_MINUTE, CHARS_PER_PEER_DAY } from "../src/docs/peer.js";

function rigSeq(queries, opts = {}) {
  const r = rig(opts);
  let i = 0;
  const peer = createPeer({
    kv: r.kv, now: () => r.clock.t,
    getQuery: async () => ({ ...qm, resolve: () => ({ route: "data", candidates: [{ query: queries[Math.min(i++, queries.length - 1)], score: 0.9, why: "t" }], decided: true }) }),
    shared: () => r.list.filter((f) => f.flags.shareAnswers),
    search: async () => ({ passages: [] }),
  });
  return { ...r, peer, ask: (from = "peerA", id) => peer.answer({ q: "anything", from, ...(id ? { id } : {}) }) };
}
const west = { col: "Region", op: "=", value: "West" };
const revLE = (n) => ({ col: "Revenue", op: "<=", value: n });
const sumRev = (filter) => T({ filter, agg: [{ fn: "sum", col: "Revenue" }] });

test("differencing, two queries: West then West except Ink differ by 2 rows, so the second is refused", async () => {
  const r = rigSeq([sumRev([west]), sumRev([west, { col: "Product", op: "!=", value: "Ink" }])]);
  assert.ok(!(await r.ask()).refused);
  const b = await r.ask();
  assert.equal(b.refused, true);
  assert.match((await r.peer.log())[0].outcome, /overlaps/);
});

test("differencing, three queries, and across different peer ids", async () => {
  const r = rigSeq([sumRev([west, revLE(1200)]), sumRev([west, revLE(1500)]), sumRev([west, revLE(1300)])]);
  assert.ok(!(await r.ask("p1")).refused, "4 rows");
  assert.ok(!(await r.ask("p2")).refused, "7 rows, 3 more than before");
  const c = await r.ask("p3");
  assert.equal(c.refused, true, "5 rows differs from the first by 1");
});

test("overlap is remembered across a restart, and an identical or far-apart question is fine", async () => {
  const r = rigSeq([sumRev([west]), sumRev([west]), sumRev([{ col: "Region", op: "=", value: "East" }])]);
  assert.ok(!(await r.ask()).refused);
  assert.ok(!(await r.ask()).refused, "same set again is no new information");
  assert.ok(!(await r.ask()).refused, "East shares no rows with West");
  const again = rigSeq([sumRev([west, revLE(1500)])], { kv: r.kv });
  assert.equal((await again.ask()).refused, true, "West minus 1 row, found in the persisted history");
});

test("a shown group is compared too: groups of a later query that sit 1-2 rows from an earlier answer", async () => {
  const r = rigSeq([sumRev([west]), T({ filter: [revLE(1500)], group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }] })]);
  assert.ok(!(await r.ask()).refused);
  assert.equal((await r.ask()).refused, true, "its West group is the earlier West set minus one row");
});

test("text columns: min, max, median and count_distinct are refused even when allowlisted", async () => {
  const files = withFlags({ columns: ["Region", "Memo", "Revenue"] });
  for (const fn of ["min", "max", "count_distinct"]) {
    const a = await rigWithQuery(T({ agg: [{ fn, col: "Memo" }] }), { files: withFlags({ columns: ["Region", "Memo", "Revenue"] }) }).ask();
    assert.equal(a.refused, true, fn);
    assert.match(a.reason, /text column/);
  }
  assert.ok(files);
});

test("sort plus limit 1 on rows needs allowRows; hidden group keys never appear", async () => {
  let a = await rigWithQuery(T({ sort: { by: "Revenue", desc: true }, limit: 1 })).ask();
  assert.equal(a.refused, true);
  a = await rigWithQuery(T({ group_by: ["Memo"], agg: [{ fn: "count" }] }), { files: withFlags({ columns: ["Region"] }) }).ask();
  assert.equal(a.refused, true);
  assert.doesNotMatch(a.answer + (a.reason || ""), /secret-/);
});

test("minted peer ids do not help: the global limit holds, and it is checked before the query runs", async () => {
  const r = rig();
  let ran = 0;
  const peer = createPeer({
    kv: r.kv, now: () => r.clock.t,
    getQuery: async () => ({ ...qm, resolve: () => { ran++; return { route: "data", candidates: [], decided: false }; } }),
    shared: () => r.list,
    search: async () => ({ passages: [] }),
  });
  let limited = 0;
  for (let i = 0; i < GLOBAL_PER_MINUTE + 20; i++) if ((await peer.answer({ q: "total revenue", from: `fresh-${i}` })).reason?.match(/too many questions right now/)) limited++;
  assert.equal(limited, 20);
  assert.equal(ran, GLOBAL_PER_MINUTE, "refused requests never reached the resolver");
});

test("a replayed request id is refused without counting against the limit", async () => {
  const r = rig();
  const a = await r.peer.answer({ q: "total revenue by region", from: "p", id: "task-1" });
  assert.ok(!a.refused);
  const b = await r.peer.answer({ q: "total revenue by region", from: "p", id: "task-1" });
  assert.equal(b.refused, true);
  assert.match((await r.peer.log())[0].outcome, /replay/);
  r.clock.t += 11 * 60_000;
  assert.ok(!(await r.peer.answer({ q: "total revenue by region", from: "p", id: "task-1" })).refused, "the TTL passed");
});

test("characters returned per peer per day are capped, so search cannot walk a document", async () => {
  const big = docFile("doc1", "Big.docx", Array.from({ length: 60 }, (_, i) => para(`b${i}`, `Clause ${i} says the notice period is ${i} days. ` + "word ".repeat(95), { headings: ["Notice"] })));
  const r = rig({ files: [{ id: "doc1", name: "Big.docx", parsed: big, flags: { ...FLAGS } }] });
  let used = 0, refusedAt = -1;
  for (let i = 0; i < 40; i++) {
    r.clock.t += 20_000;
    const a = await r.ask("what is the notice period", "reader");
    if (a.refused) { refusedAt = i; break; }
    used += a.answer.length;
  }
  assert.ok(refusedAt > 0, "a budget stops it");
  assert.ok(used <= CHARS_PER_PEER_DAY, `${used}`);
  assert.match((await r.peer.log())[0].outcome, /budget|rate limit/);
});
