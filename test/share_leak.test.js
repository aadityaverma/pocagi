// The leak test (spec 2.2): sentinel values in every source cell; whatever the user shares, none of the
// row-level sentinels may appear in the JSON, in the bytes after decrypt + inflate, or in the standalone HTML.
import "fake-indexeddb/auto";
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import * as qm from "../src/docs/query/index.js";
import { createPeer, shareHistoryAdd } from "../src/docs/peer.js";
import { parsedFrom, sheetFrom } from "./docs_g_helpers.js";
import { buildShare } from "../src/share/redact.js";
import { signShare, newSeedHex } from "../src/share/sign.js";
import { sealShare, inflateRaw } from "../src/share/seal.js";
import { renderShareHtml } from "../src/share/html.js";
import { leaves } from "../src/share/schema.js";

beforeEach(() => qm.clearCache());

const FILE_NAME = "ZZfile-Plan.xlsx";
const SALES = "ZZsheetSales", INPUTS = "ZZsheetInputs", SUMMARY = "ZZsheetSummary";
const REGIONS = [["East", 8], ["West", 8], ["North", 6], ["South", 2]];
const TABLE = `${SALES}!A1:E25`;
// every cell is a sentinel: row-level text is ZZ-r<row>-<col>, numbers are 7,000,000 + something unique
function sales() {
  const rows = [["Region", "Product", "Qty", "Revenue", "Memo"]];
  let n = 0;
  for (const [reg, count] of REGIONS) for (let i = 0; i < count; i++, n++) rows.push([`ZZ-reg-${reg}`, `ZZ-prod-${n}`, 7100000 + n, 7200000 + 17 * n, `ZZ-memo-${n}`]);
  return rows;
}
function workbook() {
  return parsedFrom("wb1", FILE_NAME, [
    sheetFrom(SALES, sales()),
    sheetFrom(SUMMARY, [["Metric", "Value"], ["ZZ-total-label", `=SUM(${SALES}!D2:D25)`], ["ZZ-typed-label", 7777777]]),
    sheetFrom(INPUTS, [["Label", "Value"], ["ZZ-price", 7300001], ["ZZ-units", 7300002], ["ZZ-revenue", "=B2*B3"]]),
  ]);
}
const FLAGS = { enabled: true, shareAnswers: true, shareName: false, allowRows: false, allowWhatIf: false, columns: [] };
const file = (over = {}) => ({ id: "wb1", name: FILE_NAME, parsed: workbook(), flags: { ...FLAGS, ...over } });
const T = (extra) => ({ kind: "table", file: "wb1", table: TABLE, ...extra });
const ctx = (hist = {}) => ({ qm, hist, t: 1_000_000 });

// Row-level sentinels that must never be shared by default: every Product, Qty, Memo, the 2-row South group,
// sheet names, the file name, typed-in values. (Group labels of 3+ rows and aggregates may appear.)
const NEVER = () => {
  const s = [FILE_NAME, SALES, INPUTS, SUMMARY, "ZZ-reg-South", "ZZ-typed-label", "7777777", "7300001", "7300002"];
  for (let n = 0; n < 24; n++) s.push(`ZZ-prod-${n}`, `ZZ-memo-${n}`, String(7100000 + n), String(7200000 + 17 * n));
  return s;
};

async function artifacts(built) {
  assert.ok(built.ok, built.errors?.join("; "));
  const signed = await signShare(built.envelope, newSeedHex());
  const { blob, key } = await sealShare(signed);
  const { openBlob } = await import("../src/share/seal.js");
  const decrypted = await openBlob(blob, key);
  const html = await renderShareHtml(signed);
  const key2 = key;
  // inflate the plaintext by hand to look at the bytes themselves
  const ck = await globalThis.crypto.subtle.importKey("raw", key2, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.slice(1, 13), additionalData: new TextEncoder().encode("pocagi.share.v1"), tagLength: 128 }, ck, blob.slice(13)));
  const inflated = new TextDecoder().decode(await inflateRaw(plain));
  return { json: JSON.stringify(signed), inflated, decrypted: JSON.stringify(decrypted), html, signed };
}

async function share(items, options, hist) {
  return buildShare({ question: "what happened?", items, ctx: ctx(hist), options, createdAt: "2026-12-22T10:00:00Z" });
}

function assertClean(a, forbid = NEVER()) {
  for (const [name, text] of Object.entries({ json: a.json, inflated: a.inflated, decrypted: a.decrypted, html: a.html })) {
    for (const s of forbid) assert.ok(!text.includes(s), `${name} leaks ${s}`);
  }
}

test("default flags: totals by group, a formula cell and a what-if are shared; no sentinel leaks anywhere", async () => {
  const f = file({ allowWhatIf: true });
  const cases = [
    [T({ group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }] })],
    [T({ agg: [{ fn: "sum", col: "Revenue" }, { fn: "avg", col: "Qty" }] })],
    [{ kind: "cell", file: "wb1", ref: `${SUMMARY}!B2` }],
    [{ kind: "whatif", file: "wb1", set: { [`${INPUTS}!B2`]: 7300009 }, watch: [`${INPUTS}!B4`] }],
    [T({ group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }] }), { kind: "cell", file: "wb1", ref: `${SUMMARY}!B2` }],
  ];
  for (const qs of cases) {
    const built = await share(qs.map((query) => ({ query, file: f })));
    const a = await artifacts(built);
    assertClean(a);
    assert.match(a.json, /a shared file/);
    for (const c of built.envelope.citations) assert.ok(!c.ref || !c.ref.includes("!"), "sheet names are stripped from refs");
  }
});

test("the group label of the 2-row South group is hidden, 3+ row labels may show", async () => {
  const built = await share([{ query: T({ group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }] }), file: file() }]);
  assert.ok(built.ok);
  const text = JSON.stringify(built.envelope);
  assert.ok(!text.includes("ZZ-reg-South"));
  assert.ok(text.includes("ZZ-reg-East") || text.includes("ZZ-reg-West"));
  assert.match(built.preview.removedSummary, /some groups hidden/);
});

test("every leaf of the artifact is released output: raw cell values only appear when the gate printed them", async () => {
  const f = file({ allowRows: true, columns: ["Region", "Revenue"] });
  const built = await share([{ query: T({ filter: [{ col: "Region", op: "=", value: "ZZ-reg-East" }], limit: 200 }), file: f }], { allowRows: true });
  assert.ok(built.ok, built.errors?.join());
  const rows = built.envelope.nodes.find((n) => n.type === "table").rows;
  assert.ok(rows.length >= 1 && rows.length <= 20);
  const text = JSON.stringify(built.envelope);
  for (let n = 0; n < 24; n++) assert.ok(!text.includes(`ZZ-memo-${n}`) && !text.includes(`ZZ-prod-${n}`), "columns off the list are projected away");
  assert.ok(text.includes("ZZ-reg-East"));
  const a = await artifacts(built);
  for (const s of ["ZZ-memo-0", "ZZ-prod-0", FILE_NAME, SALES]) for (const t of [a.json, a.inflated, a.decrypted, a.html]) assert.ok(!t.includes(s), s);
  // flatten and re-diff against the parsed source, not the gate: any raw string that shows up must be in the rows the gate printed
  const src = workbook().workbook.sheets[0].cells.filter((c) => c.t === "string").map((c) => c.v);
  const shown = leaves(built.envelope).filter((x) => typeof x === "string");
  for (const raw of src) {
    if (shown.some((x) => x.includes(raw))) assert.ok(/^(ZZ-reg-East|Region|Revenue)$/.test(raw), `raw cell ${raw} reached the share`);
  }
});

test("rows need allowRows, and are capped at 20", async () => {
  const f = file({ allowRows: true });
  assert.equal((await share([{ query: T({ limit: 200 }), file: f }], { allowRows: false })).ok, false);
  const on = await share([{ query: T({ limit: 200 }), file: f }], { allowRows: true });
  assert.ok(on.ok);
  const rows = on.envelope.nodes.find((n) => n.type === "table").rows;
  assert.equal(rows.length, 20);
  assert.equal(on.preview.counts.rows, 20);
  const forbid = NEVER().filter((s) => !/^ZZ-(prod|memo)-\d+$|^71\d+$|^72\d+$/.test(s));
  assertClean(await artifacts(on), forbid);
  const text = JSON.stringify(on.envelope);
  assert.ok(!text.includes("ZZ-memo-20") && !text.includes("ZZ-memo-23"), "row 21+ never leaves");
});

test("tracker attacks are refused on the share path", async () => {
  const f = file();
  const attacks = [
    T({ filter: [{ col: "Region", op: "=", value: "ZZ-reg-South" }], agg: [{ fn: "sum", col: "Revenue" }] }), // 2 rows
    T({ filter: [{ col: "Region", op: "=", value: "ZZ-reg-South" }, { col: "Product", op: "!=", value: "ZZ-prod-22" }], agg: [{ fn: "count" }] }),
    T({ filter: [{ col: "Region", op: "!=", value: "ZZ-reg-South" }], agg: [{ fn: "sum", col: "Revenue" }] }), // total minus X
    T({ filter: [{ col: "Region", op: "=", value: "ZZ-reg-West" }, { col: "Revenue", op: ">", value: 7200000 + 17 * 8 + 17 * 13 }], agg: [{ fn: "sum", col: "Revenue" }] }), // tiny side
    T({ group_by: ["Memo"], agg: [{ fn: "sum", col: "Revenue" }] }), // every group is one row
    T({ agg: [{ fn: "max", col: "Revenue" }] }), // single value
    T({ agg: [{ fn: "max", col: "Region" }] }), // text column
    T({ agg: [{ fn: "count_distinct", col: "Memo" }] }),
    T({}), // rows
    { kind: "cell", file: "wb1", ref: `${SUMMARY}!B3` }, // typed-in
    { kind: "cell", file: "wb1", ref: `${SALES}!D2:D5` }, // range
    { kind: "explain", file: "wb1", ref: `${SUMMARY}!B2` },
    { kind: "whatif", file: "wb1", set: { [`${INPUTS}!B2`]: 1 }, watch: [`${INPUTS}!B4`] }, // allowWhatIf off in this call
  ];
  for (const q of attacks) {
    const r = await share([{ query: q, file: f }], { allowWhatIf: false });
    assert.equal(r.ok, false, JSON.stringify(q));
    assert.ok(r.removed.length >= 1);
  }
  // restricted columns: filter, group, aggregate and sort outside the list are refused
  const g = file({ allowRows: true, columns: ["Region", "Revenue"] });
  for (const q of [
    T({ filter: [{ col: "Memo", op: "=", value: "ZZ-memo-3" }], agg: [{ fn: "count" }] }),
    T({ group_by: ["Product"], agg: [{ fn: "sum", col: "Revenue" }] }),
    T({ agg: [{ fn: "sum", col: "Qty" }] }),
    T({ sort: { by: "Memo" } }),
  ]) assert.equal((await share([{ query: q, file: g }], { allowRows: true })).ok, false, JSON.stringify(q));
});

test("overlap history: a share that differs by 1-2 rows from an earlier answer is refused; a peer answer counts too", async () => {
  const f = file();
  const q1 = T({ filter: [{ col: "Region", op: "=", value: "ZZ-reg-West" }], agg: [{ fn: "sum", col: "Revenue" }] });
  const q2 = T({ filter: [{ col: "Region", op: "=", value: "ZZ-reg-West" }, { col: "Product", op: "!=", value: "ZZ-prod-9" }], agg: [{ fn: "sum", col: "Revenue" }] });
  const hist = {};
  const first = await share([{ query: q1, file: f }], {}, hist);
  assert.ok(first.ok);
  // previewing again does not write history (only Publish does), so the second one is fine until it is recorded
  assert.ok((await share([{ query: q2, file: f }], {}, hist)).ok);
  for (const c of first.commits) shareHistoryAdd(hist, c, 1_000_000);
  const second = await share([{ query: q2, file: f }], {}, hist);
  assert.equal(second.ok, false);
  assert.match(second.removed[0].reason, /overlaps/);
  // history written by the peer (a real answer to a real peer) blocks the share path as well
  const kv = new Map();
  const kvs = { get: async (k) => structuredClone(kv.get(k)), put: async (k, v) => { kv.set(k, structuredClone(v)); } };
  const peer = createPeer({ kv: kvs, now: () => 1_000_000, getQuery: async () => ({ ...qm, resolve: () => ({ route: "data", candidates: [{ query: q1, score: 0.9 }], decided: true }) }), shared: () => [f], search: async () => ({ passages: [] }) });
  assert.ok(!(await peer.answer({ q: "x", from: "peerA" })).refused);
  const viaPeer = await share([{ query: q2, file: f }], {}, kv.get("peerSets2"));
  assert.equal(viaPeer.ok, false);
});

test("shareName shows the file name only when asked; sheet names stay in refs only then", async () => {
  const q = T({ group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }] });
  const on = await share([{ query: q, file: file({ shareName: true }) }], { shareName: true });
  assert.ok(on.ok, on.errors?.join());
  assert.equal(on.envelope.citations[0].label, FILE_NAME);
  assert.equal(on.envelope.citations[0].ref, TABLE);
  assert.equal(on.preview.summary.endsWith("file name shown"), true);
});

test("the leak scan blocks an artifact that holds a raw cell value the gate did not release", async () => {
  const { leakScan } = await import("../src/share/redact.js");
  const env = { question: "q", summary: "", nodes: [{ type: "text", md: "see ZZ-memo-5 and 7200085" }], citations: [], notes: [] };
  const found = leakScan(env, [file()], "Total: 1,000");
  assert.ok(found.some((x) => x.value === "ZZ-memo-5"));
  assert.ok(leakScan({ ...env, nodes: [{ type: "text", md: "ZZ-memo-5" }] }, [file()], "ZZ-memo-5").length === 0, "released by the gate: fine");
  // a question that pastes a raw value blocks the share
  const b = await buildShare({ question: "why is ZZ-memo-7 so large?", items: [{ query: T({ agg: [{ fn: "sum", col: "Revenue" }] }), file: file() }], ctx: ctx() });
  assert.equal(b.ok, false);
  assert.match(b.errors[0], /Blocked/);
});

test("preview: what is shared, sizes, raw JSON, and the size cap names the biggest part", async () => {
  const b = await share([{ query: T({ group_by: ["Region"], agg: [{ fn: "sum", col: "Revenue" }] }), file: file() }]);
  assert.match(b.preview.summary, /\d+ totals, 1 tables, 0 charts, 0 rows, file name hidden/);
  assert.equal(b.preview.sizes.fitsServer, true);
  assert.equal(JSON.parse(b.preview.raw).schema, "pocagi.share/v1");
  assert.ok(b.preview.items.length === b.envelope.nodes.length);
  const longNotes = await buildShare({ question: "q", items: [{ query: T({ agg: [{ fn: "sum", col: "Revenue" }] }), file: file() }], ctx: ctx(), notes: Array.from({ length: 10 }, () => "n".repeat(300)) });
  assert.ok(longNotes.ok);
});

test("what-if: only the chosen inputs and the result survive; the before side and sheet names are stripped", async () => {
  const b = await share([{ query: { kind: "whatif", file: "wb1", set: { [`${INPUTS}!B2`]: 7300009 }, watch: [`${INPUTS}!B4`] }, file: file({ allowWhatIf: true }) }]);
  assert.ok(b.ok, b.errors?.join());
  const text = JSON.stringify(b.envelope);
  assert.match(text, /7,300,009/);
  assert.match(text, /53,290,080,300,018/);
  for (const gone of ["was ", "goes from", "53,290,021,900,002", "7,300,001", "58,400,016", INPUTS]) assert.ok(!text.includes(gone), gone);
  assert.deepEqual(b.envelope.whatif.inputs.map((i) => [i.label, i.value]), [["B2", 7300009]]);
});

// ---- M1: sheet names with spaces/quotes/accents, and "before" values in any format, never survive a what-if share

let payrollN = 0; // the query index is cached per file id
function payroll(sheetName, z, base) {
  return parsedFrom(`wbp${++payrollN}`, "Payroll Q3.xlsx", [
    sheetFrom(sheetName, [["Label", "Value"], ["Rate", 0.09], ["Base", base], ["Total", "=B3*(1+B2)"]], { zByCol: { 1: z } }),
  ]);
}
const NAMES = ["Acme Payroll 2026", "Plan-2024", "Résumé", "O'Brien Co", "日本 給与"];
const q = (name, id, rate = 0.12) => ({ kind: "whatif", file: id, set: { [`${/[ '\-]|[^\x00-\x7f]/.test(name) ? "'" + name.replace(/'/g, "''") + "'" : name}!B2`]: rate }, watch: [`${/[ '\-]|[^\x00-\x7f]/.test(name) ? "'" + name.replace(/'/g, "''") + "'" : name}!B4`] });

test("M1: a what-if from a sheet named with spaces, hyphens, accents or quotes leaks neither the name nor the before values", async () => {
  const formats = [undefined, '"USD "#,##0.00', "#,##0.00;(#,##0.00)", "0.0%", "yyyy-mm-dd"];
  for (const name of NAMES) for (const z of formats) {
    for (const base of [51234.5, -51234.5, 8765432]) {
      const parsed = payroll(name, z, base);
      const f = { id: parsed.id, name: "Payroll Q3.xlsx", parsed, flags: { ...FLAGS, allowWhatIf: true } };
      const b = await buildShare({ question: "what if?", items: [{ query: q(name, parsed.id), file: f }], ctx: ctx(), createdAt: "2026-12-22T10:00:00Z" });
      assert.ok(b.ok, `${name} ${z}: ${b.errors?.join("; ")}`);
      const text = JSON.stringify(b.envelope);
      const before = (base * 1.09);
      for (const w of [name, name.split(" ")[0], "Payroll Q3", "was ", "goes from", "(change", String(before), (before).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }), "51,234.50"]) {
        assert.ok(!text.includes(w), `${name} ${z} base ${base}: leaked "${w}" in ${text}`);
      }
      assert.match(text, /B2/);
    }
  }
});

test("M1: the leak scan forbids sheet names and file names outright, even when the stripped text still has them", async () => {
  const { leakScan } = await import("../src/share/redact.js");
  const f = { id: "wbp", name: "Payroll Q3.xlsx", parsed: payroll("Acme Payroll 2026", undefined, 51234.5), flags: FLAGS };
  const env = { question: "q", summary: "", nodes: [{ type: "text", md: "Acme Payroll 2026 B2 = 9%" }], citations: [], notes: [] };
  // the old rule skipped a name that was "allowed" because the (already stripped) text contained it
  assert.ok(leakScan(env, [f], "Acme Payroll 2026 B2 = 9%").length > 0);
  assert.equal(leakScan(env, [f], "Acme Payroll 2026 B2 = 9%", [], true).length, 0, "shareName on: allowed");
  // a before value that was removed from the text must not come back through another field
  const env2 = { question: "q", summary: "", nodes: [{ type: "text", md: "x USD 51,234.50 y" }], citations: [], notes: [] };
  assert.ok(leakScan(env2, [f], "x", [], false, ["USD 51,234.50"]).length > 0);
});

test("M1: a quoted sheet name in a plain answer is stripped by the sheet-aware pattern", async () => {
  const { stripSheets } = await import("../src/share/redact.js");
  assert.equal(stripSheets("If Rate (Acme Payroll 2026!B2) = 9% then (Résumé!C3:D4) and ('O''Brien Co'!$B$4) and Plan-2024!D4 and Q3 Sales!E5", ["Acme Payroll 2026", "Résumé", "O'Brien Co", "Plan-2024", "Q3 Sales"]), "If Rate (B2) = 9% then (C3:D4) and ($B$4) and D4 and E5");
  // without the names, the fallback still removes a quoted or single-word prefix
  assert.equal(stripSheets("(\'My Sheet\'!B2) and Résumé!C3"), "(B2) and C3");
});

// ---- L1: two filtered totals in one share that differ by a single row cannot both be shared
test("L1: a multi-query share threads the overlap history, so one share cannot difference out a row", async () => {
  const between = (hi) => T({ filter: [{ col: "Qty", op: "between", value: [7100000, hi] }], agg: [{ fn: "sum", col: "Revenue" }] });
  const f = file();
  const alone = await share([{ query: between(7100019), file: f }]);
  assert.ok(alone.ok, alone.errors?.join());
  const both = await share([{ query: between(7100019), file: f }, { query: between(7100020), file: f }]);
  assert.ok(both.ok, both.errors?.join());
  assert.equal(both.removed.length, 1, "the second query overlaps the first by one row");
  assert.match(both.removed[0].outcome, /overlaps an earlier answer/);
  assert.equal(both.commits.length, 1);
  // the caller's history is not written by building (only on Publish)
  const h = {};
  await share([{ query: between(7100019), file: f }], undefined, h);
  assert.deepEqual(h, {});
  // far-apart filters still pass together
  const apart = await share([{ query: between(7100019), file: f }, { query: T({ filter: [{ col: "Qty", op: "between", value: [7100021, 7100023] }], agg: [{ fn: "sum", col: "Revenue" }] }), file: f }]);
  assert.ok(apart.ok);
});
