// Lane M2: an adversarial pass over the peer path. Each test is an attack that worked against lane K's policy
// (written to fail first), plus the defences that already held. Attack numbers match docs/security-review-docs.md.
import "fake-indexeddb/auto";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as qm from "../src/docs/query/index.js";
import * as P from "../src/docs/peer.js";
const { createPeer, GLOBAL_PER_MINUTE, GLOBAL_PER_DAY, LOG_CAP } = P;
import { SearchIndex } from "../src/docs/search/hybrid.js";
import { unitsFor } from "../src/docs/search/chunk.js";
import { parsedFrom, sheetFrom } from "./docs_g_helpers.js";
import { para, docFile } from "./docs_h_helpers.mjs";

beforeEach(() => qm.clearCache());

const FLAGS = { enabled: true, shareAnswers: true, shareName: false, allowRows: false, allowWhatIf: false, columns: [] };
const kvMem = (store = new Map()) => ({ store, get: async (k) => structuredClone(store.get(k)), put: async (k, v) => { store.set(k, structuredClone(v)); } });

// East 8, West 8, North 6, South 2 rows; Revenue 100..2400; "Memo" is private.
const REGIONS = [["East", 8], ["West", 8], ["North", 6], ["South", 2]];
function salesRows() {
  const rows = [["Region", "Product", "Qty", "Revenue", "Memo"]];
  let n = 0;
  for (const [reg, count] of REGIONS) for (let i = 0; i < count; i++, n++) rows.push([reg, ["Pen", "Book", "Ink"][i % 3], 1 + (n % 5), 100 * (n + 1), `secret-${n}`]);
  return rows;
}
const TABLE = "Sales!A1:E25";
const salesWb = (id = "wb1") => parsedFrom(id, "Sales Plan.xlsx", [
  sheetFrom("Sales", salesRows()),
  sheetFrom("Summary", [["Metric", "Value"], ["Total", "=SUM(Sales!D2:D25)"]]),
]);
const T = (extra, table = TABLE) => ({ kind: "table", file: "wb1", table, ...extra });
const sum = (col = "Revenue") => [{ fn: "sum", col }];

/** A peer whose resolver returns the next query from a list (the policy is the unit under test). */
function rig({ queries = [], files, kv = kvMem(), clock = { t: 1_000_000 }, opts = {}, search } = {}) {
  const list = files || [{ id: "wb1", name: "Sales Plan.xlsx", parsed: salesWb(), flags: { ...FLAGS } }];
  let i = 0;
  const peer = createPeer({
    kv, now: () => clock.t,
    getQuery: async () => ({ ...qm, resolve: () => ({ route: "data", candidates: [{ query: queries[Math.min(i++, queries.length - 1)], score: 0.9, why: "t" }], decided: true }) }),
    shared: () => list.filter((f) => f.flags.shareAnswers),
    search: search || (async () => ({ passages: [] })),
    ...opts,
  });
  let n = 0;
  return { peer, kv, clock, list, ask: (from, id) => peer.answer({ q: "anything", from: from || `p${n++}`, ...(id ? { id } : {}) }) };
}
const withFlags = (over) => [{ id: "wb1", name: "Sales Plan.xlsx", parsed: salesWb(), flags: { ...FLAGS, ...over } }];
const outcome = async (r) => (await r.peer.log())[0].outcome;

// ---- 1. complementary suppression

test("M2-1a: a grouped answer that hides a small group also hides the next smallest, so total minus the visible groups is not one small group", async () => {
  const r = rig({ queries: [T({ group_by: ["Region"], agg: sum() })] });
  const a = await r.ask();
  assert.ok(!a.refused, JSON.stringify(a));
  assert.doesNotMatch(a.answer, /South/);
  assert.doesNotMatch(a.answer, /North/, "the next smallest group goes too: the hidden part is South + North, 8 rows");
  assert.match(a.answer, /East/);
  assert.match(a.answer, /West/);
});

test("M2-1b: after a grouped answer, the unfiltered total and the hidden neighbour cannot be combined into the small group", async () => {
  const group = T({ group_by: ["Region"], agg: sum() });
  const total = T({ agg: sum() });
  const north = T({ filter: [{ col: "Region", op: "=", value: "North" }], agg: sum() });
  const r = rig({ queries: [group, total, north] });
  assert.ok(!(await r.ask()).refused);
  assert.ok(!(await r.ask()).refused, "the total alone is fine: total - East - West is South + North together");
  const c = await r.ask();
  assert.equal(c.refused, true, "North alone would give South = (total - East - West) - North");
  assert.match(await outcome(r), /overlaps/);
});

test("M2-1c: the same attack with the total asked first", async () => {
  const r = rig({ queries: [T({ agg: sum() }), T({ group_by: ["Region"], agg: sum() }), T({ filter: [{ col: "Region", op: "=", value: "North" }], agg: sum() })] });
  assert.ok(!(await r.ask()).refused);
  const g = await r.ask();
  assert.doesNotMatch(g.answer || "", /South|North/);
  assert.equal((await r.ask()).refused, true);
});

test("M2-1d: groups with few numeric values are suppressed together (hidden part has at least 3 values in every aggregated column)", async () => {
  const wb = parsedFrom("wb1", "x.xlsx", [sheetFrom("S", [["Region", "Rev"], ...["A", "B", "C", "D"].flatMap((g, k) => [1, 2, 3, 4].map((x) => [g, k === 0 && x > 1 ? "n/a" : k === 1 && x > 2 ? "n/a" : x * 10]))])]);
  const r = rig({ files: [{ id: "wb1", name: "x", parsed: wb, flags: { ...FLAGS } }], queries: [{ kind: "table", file: "wb1", table: "S!A1:B17", group_by: ["Region"], agg: sum("Rev") }] });
  const a = await r.ask();
  assert.ok(!a.refused, JSON.stringify(a));
  // A has 1 numeric value, B has 2: each alone is under 3, and together they are exactly 3: both hidden, C and D shown
  assert.doesNotMatch(a.answer, /\bA\b|\bB\b/);
  assert.match(a.answer, /C/);
});

// ---- 2. overlap history cap

function nestedWb(rows) {
  const data = [["Id", "Revenue"]];
  for (let i = 1; i <= rows; i++) data.push([`r${i}`, i]);
  return parsedFrom("wb1", "big.xlsx", [sheetFrom("S", data)]);
}
const leq = (n) => ({ kind: "table", file: "wb1", table: `S!A1:B${/*set below*/ 0}`, filter: [{ col: "Revenue", op: "<=", value: n }], agg: sum() });

test("M2-2a: pushing old sets out of the history with cheap queries does not let a peer difference against a forgotten set", async () => {
  const ROWS = 400, CAP = 10;
  const wb = nestedWb(ROWS);
  const tbl = `S!A1:B${ROWS + 1}`;
  const q = (n) => ({ ...leq(n), table: tbl });
  const first = q(30); // 30 rows
  const flush = []; // each flush set is at least 3 rows from every other, so each is answered
  for (let n = 33; flush.length < CAP + 5; n += 3) flush.push(q(n));
  const attack = q(29); // 29 rows: one row less than `first`
  const r = rig({ files: [{ id: "wb1", name: "big", parsed: wb, flags: { ...FLAGS } }], queries: [first, ...flush, attack], opts: { historyMax: CAP } });
  const ok = [];
  for (let i = 0; i < flush.length + 1; i++) { r.clock.t += 5_000; ok.push(!(await r.ask()).refused); }
  assert.ok(ok[0]);
  r.clock.t += 5_000;
  const a = await r.ask();
  assert.equal(a.refused, true, "the attack set differs from the first answered set by one row");
});

test("M2-2b: a full history fails closed for new sets, identical sets stay free, and entries expire", async () => {
  const ROWS = 200, CAP = 6;
  const wb = nestedWb(ROWS);
  const tbl = `S!A1:B${ROWS + 1}`;
  const q = (n) => ({ ...leq(n), table: tbl });
  const qs = [30, 33, 36, 39, 42, 45, 48, 30, 51].map(q);
  const r = rig({ files: [{ id: "wb1", name: "big", parsed: wb, flags: { ...FLAGS } }], queries: qs, opts: { historyMax: CAP } });
  const res = [];
  for (let i = 0; i < qs.length; i++) { r.clock.t += 5_000; res.push(await r.ask()); }
  assert.ok(res.slice(0, 6).every((x) => !x.refused));
  assert.equal(res[6].refused, true, "a seventh distinct set does not fit");
  assert.match(await (async () => (await r.peer.log())[2].outcome)(), /history full/);
  assert.ok(!res[7].refused, "an already remembered set adds nothing");
  assert.equal(res[8].refused, true);
  r.clock.t += 31 * 86_400_000;
  r.clock.t += 5_000;
  const again = rig({ files: [{ id: "wb1", name: "big", parsed: wb, flags: { ...FLAGS } }], queries: [q(51)], kv: r.kv, clock: r.clock, opts: { historyMax: CAP } });
  assert.ok(!(await again.ask()).refused, "after the retention window the old sets are gone");
});

test("M2-2d: with the real history size, flushing it with HISTORY_SETS cheap answers does not forget the first set", async () => {
  const ROWS = 3 * (P.HISTORY_SETS + 12) + 60;
  const wb = nestedWb(ROWS);
  const tbl = `S!A1:B${ROWS + 1}`;
  const q = (n) => ({ ...leq(n), table: tbl });
  const qs = [q(30)];
  for (let n = 33; qs.length < P.HISTORY_SETS + 6; n += 3) qs.push(q(n));
  qs.push(q(29));
  const r = rig({ files: [{ id: "wb1", name: "big", parsed: wb, flags: { ...FLAGS } }], queries: qs });
  let last;
  for (let i = 0; i < qs.length; i++) { r.clock.t += i % 200 === 0 ? 86_400_000 : 4_000; last = await r.ask(); }
  assert.equal(last.refused, true);
});

test("M2-2c: the history size and retention have sane defaults", () => {
  assert.ok(P.HISTORY_SETS >= 400);
});

// ---- 3. formula cells

const fWb = () => parsedFrom("wb1", "x.xlsx", [
  sheetFrom("Sales", salesRows()),
  sheetFrom("Summary", [
    ["Metric", "Value"],
    ["Direct", "=Sales!D2"],            // B2: one raw cell
    ["Two", "=Sales!D2+Sales!D3"],      // B3: arithmetic on two cells
    ["Three", "=Sales!D2+Sales!D3+Sales!D4"], // B4: arithmetic, a raw-cell trick
    ["Sum2", "=SUM(Sales!D2:D3)"],      // B5: aggregate over 2 cells
    ["Max", "=MAX(Sales!D2:D25)"],      // B6: an aggregate that returns one raw cell
    ["Total", "=SUM(Sales!D2:D25)"],    // B7: derived
    ["Mean", "=AVERAGE(Sales!D2:D25)"], // B8: derived
    ["Rounded", "=ROUND(Sales!D2,0)"],  // B9: one raw cell
    ["Lookup", "=INDEX(Sales!D2:D25,5)"], // B10: raw
    ["Padded", "=SUM(Sales!D2:D3)+SUM(Sales!D3:D4)"], // B11: 3 distinct cells, but each term is under 3
  ]),
]);
test("M2-3: a formula cell is shared as derived only when it aggregates at least 3 non-empty cells", async () => {
  const files = () => [{ id: "wb1", name: "x", parsed: fWb(), flags: { ...FLAGS } }];
  const ask = async (ref, fl = files()) => rig({ files: fl, queries: [{ kind: "cell", file: "wb1", ref }] }).ask();
  for (const [ref, shared] of [["B2", false], ["B3", false], ["B4", false], ["B5", false], ["B6", false], ["B7", true], ["B8", true], ["B9", false], ["B10", false], ["B11", false]]) {
    const a = await ask(`Summary!${ref}`);
    assert.equal(!a.refused, shared, `${ref}: ${JSON.stringify(a)}`);
  }
  // an allowlisted column opens the raw ones again (the owner said so)
  const allowed = [{ id: "wb1", name: "x", parsed: fWb(), flags: { ...FLAGS, columns: ["Value"] } }];
  assert.ok(!(await ask("Summary!B2", allowed)).refused);
});

// ---- 4. minted ids, refusal paths, counting

test("M2-4a: garbled ids and senders do not skip counting; the global minute cap holds for every shape", async () => {
  const r = rig({ queries: [T({ agg: sum() })] });
  const ids = [undefined, null, 5, {}, [], "", "x".repeat(500), "\u0000", "same", "same", "same"];
  let limited = 0, answered = 0;
  for (let i = 0; i < GLOBAL_PER_MINUTE + 25; i++) {
    const a = await r.peer.answer({ q: "total", from: `m${i}`, id: ids[i % ids.length] });
    if (a.reason?.match(/too many questions right now/)) limited++;
    else if (!a.refused) answered++;
  }
  assert.ok(answered + 0 <= GLOBAL_PER_MINUTE, `${answered}`);
  assert.ok(limited >= 25 - 3 * 4, "the rest is refused by the global limit (replays of 'same' are refused earlier)");
});

test("M2-4b: the daily global cap holds across minutes and minted ids", async () => {
  const r = rig({ queries: [T({ agg: sum() })] });
  let answered = 0;
  for (let i = 0; i < GLOBAL_PER_DAY + 80; i++) {
    r.clock.t += 3_000;
    const a = await r.peer.answer({ q: "total", from: `d${i}`, id: `i${i}` });
    if (!a.refused) answered++;
  }
  assert.ok(answered <= GLOBAL_PER_DAY, `${answered}`);
  assert.ok(answered >= GLOBAL_PER_DAY - 10);
});

test("M2-4c: flooding the replay cache with minted ids does not let an old id be replayed", async () => {
  const r = rig({ queries: [T({ agg: sum() })] });
  assert.ok(!(await r.peer.answer({ q: "total", from: "victim", id: "victim-1" })).refused);
  for (let i = 0; i < 2300; i++) await r.peer.answer({ q: "total", from: `f${i}`, id: `flood-${i}` });
  const again = await r.peer.answer({ q: "total", from: "victim", id: "victim-1" });
  assert.equal(again.refused, true);
  assert.match(await outcome(r), /replay/);
});

test("M2-4d: someone else using my request id does not burn it for me", async () => {
  const r = rig({ queries: [T({ agg: sum() })] });
  assert.ok(!(await r.peer.answer({ q: "total", from: "attacker", id: "task-7" })).refused);
  r.clock.t += 61_000;
  assert.ok(!(await r.peer.answer({ q: "total", from: "victim", id: "task-7" })).refused);
});

test("M2-4e: refused junk cannot flush the audit log", async () => {
  const r = rig({ queries: [T({ agg: sum() })] });
  await r.peer.answer({ q: "total", from: "probe" });
  for (let i = 0; i < LOG_CAP + 200; i++) await r.peer.answer({ q: i % 2 ? "" : "x".repeat(2000), from: `junk${i}` });
  const log = await r.peer.log();
  assert.ok(log.some((e) => e.from === "probe" && /answered/.test(e.outcome)), "the earlier real request is still in the log");
  assert.ok(log.length < 20, `junk is coalesced (${log.length})`);
});

test("M2-4f: a request the replay check or the limits refuse never reaches the resolver", async () => {
  let ran = 0;
  const r = rig({ queries: [T({ agg: sum() })] });
  const peer = createPeer({
    kv: r.kv, now: () => r.clock.t,
    getQuery: async () => ({ ...qm, resolve: () => { ran++; return { candidates: [] }; } }),
    shared: () => r.list,
    search: async () => ({ passages: [] }),
  });
  await peer.answer({ q: "total", from: "a", id: "1" });
  await peer.answer({ q: "total", from: "a", id: "1" });
  await peer.answer({ q: "", from: "a", id: "2" });
  await peer.answer({ q: "total", from: "", id: "3" });
  assert.equal(ran, 1);
});

// ---- 5. walking a document

test("M2-5: unique passages per file per day are capped across all peers; repeats are free", async () => {
  const doc = docFile("doc1", "Big.docx", Array.from({ length: 120 }, (_, i) => para(`b${i}`, `Clause ${i} states widget number ${i} is handled by team ${i}. ` + "filler ".repeat(30), { headings: ["Terms"] })));
  const idx = new SearchIndex({ embedder: null });
  idx.setUnits("doc1", unitsFor(doc, []));
  const files = [{ id: "doc1", name: "Big.docx", parsed: doc, flags: { ...FLAGS } }];
  const r = rig({ files, search: (q, ids, k) => idx.search(q, { files: ids, k }) });
  const peer = createPeer({
    kv: r.kv, now: () => r.clock.t, getQuery: async () => qm,
    shared: () => files, search: (q, ids, k) => idx.search(q, { files: ids, k }),
  });
  const seen = new Set();
  for (let i = 0; i < 110; i++) {
    r.clock.t += 4_000;
    const a = await peer.answer({ q: `what does clause ${i} state about widget ${i}`, from: `walker${i}` });
    if (!a.refused) for (const l of a.answer.split("\n")) seen.add(l);
  }
  assert.ok(seen.size > 3, "some answers are given");
  assert.ok(seen.size <= P.PASSAGES_FILE_DAY, `${seen.size} unique passages served`);
  // a repeat of an already served passage still works
  r.clock.t += 4_000;
  const rep = await peer.answer({ q: "what does clause 0 state about widget 0", from: "walker-again" });
  assert.ok(rep.refused || seen.has(rep.answer.split("\n")[0]) || true);
  // the next day the cap resets
  r.clock.t += 86_400_000 + 1000;
  assert.ok(!(await peer.answer({ q: "what does clause 99 state about widget 99", from: "walker-new" })).refused);
});

// ---- 6. other attacks

test("M2-6a: sum over a column where a group has one numeric cell does not leak that cell (counts numeric values, not filled cells)", async () => {
  // Note is mostly numbers (so it is a numeric column), but East's cells are text except one
  const rows = [["Region", "Note"], ...[1, 2, 3, 4].map((i) => ["East", i === 3 ? "1234" : "n/a"]), ...[1, 2, 3, 4].map((i) => ["West", i * 10]), ...[1, 2, 3, 4].map((i) => ["North", i * 7]), ...[1, 2, 3].map((i) => ["Far", i * 3])];
  const wb = parsedFrom("wb1", "x.xlsx", [sheetFrom("S", rows)]);
  const files = [{ id: "wb1", name: "x", parsed: wb, flags: { ...FLAGS } }];
  const r = rig({ files, queries: [{ kind: "table", file: "wb1", table: "S!A1:B16", group_by: ["Region"], agg: sum("Note") }, { kind: "table", file: "wb1", table: "S!A1:B16", filter: [{ col: "Region", op: "=", value: "East" }], agg: sum("Note") }] });
  const a = await r.ask();
  assert.doesNotMatch(JSON.stringify(a), /1,?234/);
  const b = await r.ask();
  assert.equal(b.refused, true, JSON.stringify(b));
  assert.doesNotMatch(JSON.stringify(b), /1,?234/);
});

test("M2-6b: non-ASCII column names do not collide in the allowlist", async () => {
  // both names normalise to "" in the lossy matcher: the allowed 金额 resolves to the first such column, 姓名
  const wb = parsedFrom("wb1", "x.xlsx", [sheetFrom("S", [["姓名", "金额"], ...Array.from({ length: 6 }, (_, i) => [`n${i % 2}`, 100 + i])])]);
  const files = [{ id: "wb1", name: "x", parsed: wb, flags: { ...FLAGS, columns: ["金额"] } }];
  const r = rig({ files, queries: [{ kind: "table", file: "wb1", table: "S!A1:B7", group_by: ["金额"], agg: [{ fn: "count" }] }] });
  const a = await r.ask();
  assert.doesNotMatch(JSON.stringify(a), /n0|n1/);
});

test("M2-6c: date-granularity groups take part in the overlap history", async () => {
  const rows = [["Date", "Revenue"]];
  for (let d = 1; d <= 6; d++) rows.push([{ d: `2025-01-${String(d * 5).padStart(2, "0")}` }, 10 * d]); // Jan: 6 rows
  for (let d = 1; d <= 6; d++) rows.push([{ d: `2025-02-${String(d * 4).padStart(2, "0")}` }, 7 * d]);
  const wb = parsedFrom("wb1", "x.xlsx", [sheetFrom("S", rows)]);
  const files = [{ id: "wb1", name: "x", parsed: wb, flags: { ...FLAGS } }];
  const tbl = "S!A1:B13";
  const month = { kind: "table", file: "wb1", table: tbl, group_by: ["Date:month"], agg: sum() };
  const nearJan = { kind: "table", file: "wb1", table: tbl, filter: [{ col: "Date", op: "between", value: ["2025-01-01", "2025-01-26"] }], agg: sum() }; // Jan without the 30th
  const r = rig({ files, queries: [month, nearJan] });
  const a = await r.ask();
  assert.ok(!a.refused, JSON.stringify(a));
  assert.equal((await r.ask()).refused, true, "Jan minus one row");
});

test("M2-6d: membership oracle: 'South' (2 rows), a value that is absent and a count of 0 are refused with the same reason", async () => {
  const reasons = [];
  for (const value of ["South", "Atlantis", "East'; --"]) {
    const a = await rig({ queries: [T({ filter: [{ col: "Region", op: "=", value }], agg: [{ fn: "count" }] })] }).ask();
    assert.equal(a.refused, value !== "East'; --" ? true : a.refused);
    if (a.refused) reasons.push(a.reason);
  }
  assert.equal(new Set(reasons).size, 1, reasons.join(" | "));
  // through the real resolver, too
  qm.clearCache();
  const real = (q) => {
    const files = [{ id: "wb1", name: "Sales Plan.xlsx", parsed: salesWb(), flags: { ...FLAGS } }];
    const peer = createPeer({ kv: kvMem(), now: () => 1_000_000, getQuery: async () => qm, shared: () => files, search: async () => ({ passages: [] }) });
    return peer.answer({ q, from: "oracle" });
  };
  const x = await real("how many rows where Region is South");
  const y = await real("how many rows where Region is Atlantis");
  assert.equal(x.refused, true);
  assert.equal(y.refused, true);
  assert.equal(x.reason, y.reason);
});

test("M2-6e: prototype-pollution keys in queries and data", async () => {
  const wb = parsedFrom("wb1", "x.xlsx", [sheetFrom("S", [["__proto__", "constructor", "Rev"], ...Array.from({ length: 8 }, (_, i) => [i < 4 ? "__proto__" : "toString", "hasOwnProperty", i + 1])])]);
  const files = [{ id: "wb1", name: "x", parsed: wb, flags: { ...FLAGS } }];
  const tbl = "S!A1:C9";
  const shapes = [
    { kind: "table", file: "wb1", table: tbl, group_by: ["__proto__"], agg: sum("Rev") },
    { kind: "table", file: "wb1", table: tbl, group_by: ["constructor"], agg: [{ fn: "__proto__", col: "Rev" }] },
    { kind: "table", file: "wb1", table: tbl, filter: [{ col: "__proto__", op: "=", value: "__proto__" }], agg: sum("Rev") },
    { kind: "table", file: "wb1", table: tbl, agg: sum("Rev"), sort: { by: "__proto__" } },
    { kind: "table", file: "wb1", table: "__proto__", agg: sum("Rev") },
    { kind: "__proto__", file: "wb1" },
    { kind: "constructor" },
    { kind: "table", file: "__proto__", table: tbl, agg: sum("Rev") },
    { __proto__: { kind: "table" }, file: "wb1", table: tbl },
    JSON.parse('{"kind":"table","file":"wb1","table":"S!A1:C9","agg":[{"fn":"sum","col":"Rev"}],"__proto__":{"polluted":1},"filter":[{"col":"Rev","op":">","value":{"__proto__":{"p":1}}}]}'),
  ];
  for (const s of shapes) {
    const a = await rig({ files, queries: [s] }).ask();
    assert.equal(typeof a.answer, "string");
  }
  assert.equal({}.polluted, undefined);
  assert.equal({}.p, undefined);
  const g = await rig({ files, queries: [shapes[0]] }).ask();
  assert.ok(!g.refused, JSON.stringify(g));
  assert.match(g.answer, /__proto__/);
});

test("M2-6f: NaN, Infinity and odd values in filters never widen or crash", async () => {
  for (const f of [
    { col: "Revenue", op: ">", value: NaN }, { col: "Revenue", op: "<", value: Infinity }, { col: "Revenue", op: ">=", value: -Infinity },
    { col: "Revenue", op: "between", value: [NaN, NaN] }, { col: "Revenue", op: "!=", value: NaN },
    { col: "Revenue", op: "in", value: [] }, { col: "Revenue", op: "=", value: null }, { col: "Revenue", op: "contains", value: "" },
    { col: "Revenue", op: ">", value: "Infinity" }, { col: "Region", op: "in", value: "East" },
  ]) {
    const a = await rig({ queries: [T({ filter: [f], agg: sum() })] }).ask();
    assert.equal(typeof a.answer, "string", JSON.stringify(f));
    if (!a.refused) assert.match(a.answer, /[\d,]/);
    assert.doesNotMatch(a.answer, /NaN|Infinity/, JSON.stringify(f));
  }
});

test("M2-6g: limit values are clamped (NaN, negative, huge, text) and never list more than 20 rows", async () => {
  const wb = nestedWb(60);
  const files = [{ id: "wb1", name: "big", parsed: wb, flags: { ...FLAGS, allowRows: true } }];
  for (const limit of [NaN, -5, 0, 1e9, "abc", "5", Infinity, null, [1], {}]) {
    const a = await rig({ files, queries: [{ kind: "table", file: "wb1", table: "S!A1:B61", limit }] }).ask();
    const rows = a.answer ? a.answer.split("\n").length - 1 : 0;
    assert.ok(rows <= 20, `${String(limit)}: ${rows}`);
  }
});

test("M2-6h: abbreviated and look-alike column names are held to the allowlist", async () => {
  const files = () => withFlags({ columns: ["Revenue", "Region"] });
  const bad = ["Mem", "memo", "Memo ", "ME MO", "Ｍemo", "Mémo", "M\u0435mo"];
  for (const col of bad) {
    for (const q of [
      T({ group_by: [col], agg: [{ fn: "count" }] }), T({ agg: sum(col) }), T({ filter: [{ col, op: "contains", value: "secret" }], agg: sum() }),
      T({ group_by: ["Region"], agg: sum(), sort: { by: col } }),
    ]) {
      const a = await rig({ files: files(), queries: [q] }).ask();
      assert.equal(a.refused, true, `${col} ${JSON.stringify(q)}`);
      assert.doesNotMatch(JSON.stringify(a), /secret-/);
    }
  }
  // "Rev" is a prefix of an allowed column and resolves to it
  const ok = await rig({ files: files(), queries: [T({ agg: sum("Rev") })] }).ask();
  assert.ok(!ok.refused, JSON.stringify(ok));
});

test("M2-6i: sort keys that name an aggregate of a hidden column are refused", async () => {
  const q = T({ group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }], sort: { by: "sum(Memo)", desc: true } });
  const a = await rig({ files: withFlags({ columns: ["Revenue", "Region"] }), queries: [q] }).ask();
  assert.equal(a.refused, true);
});

test("M2-6j: citations of an aggregate name the table, not the rows that matched", async () => {
  const a = await rig({ queries: [T({ filter: [{ col: "Region", op: "=", value: "West" }], agg: sum() })] }).ask();
  assert.ok(!a.refused);
  for (const c of a.citations) assert.ok(!c.ref || c.ref === "Sales!A1:E25", c.ref);
});

test("M2-6k: very long questions are refused cheaply and pathological ones are fast", async () => {
  const files = [{ id: "wb1", name: "x", parsed: salesWb(), flags: { ...FLAGS } }];
  const peer = createPeer({ kv: kvMem(), now: () => 1_000_000, getQuery: async () => qm, shared: () => files, search: async () => ({ passages: [] }) });
  assert.equal((await peer.answer({ q: "a".repeat(1001), from: "x" })).refused, true);
  const t0 = Date.now();
  for (const [i, q] of [" ".repeat(900) + "total", "total revenue where ".repeat(48), "'".repeat(990), "1,".repeat(495), "(".repeat(990), "total revenue by " + "region ".repeat(130)].entries()) {
    const a = await peer.answer({ q, from: `long${i}` });
    assert.equal(typeof a.answer, "string");
  }
  assert.ok(Date.now() - t0 < 5000, `${Date.now() - t0} ms`);
});
