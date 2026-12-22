import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { audit, tokenize, relativeForm, findingsToIssues } from "../src/docs/formula/audit.js";
import { buildGraph } from "../src/docs/formula/index.js";
import { parseWorkbook } from "../src/docs/ingest/xlsx.js";
import { createDocsWorker, handle } from "../src/docs/worker.js";
import { openStore } from "../src/docs/store/index.js";
import { createClient } from "../src/docs/client.js";
import { makeWorkbook } from "./docs_d_helpers.js";

const DIR = new URL("./fixtures/docs/audit/", import.meta.url).pathname;
const run = (sheets, names, opts) => {
  const wb = makeWorkbook(sheets, names);
  return audit(buildGraph(wb), wb, opts);
};
const only = (fs_, check) => fs_.filter((f) => f.check === check);

// ---- tokenizer -------------------------------------------------------------------------------------------------
test("tokenizer: strings, cell refs, function names and sheet prefixes are not numbers", () => {
  const nums = (f) => tokenize(f).filter((t) => t.t === "num").map((t) => t.s);
  assert.deepEqual(nums('B5*1.18'), ["1.18"]);
  assert.deepEqual(nums('"rate 18%"&B5'), []);
  assert.deepEqual(nums("LOG10(B5)+A1"), []);
  assert.deepEqual(nums("'Sheet 2'!B7*$C$3"), []);
  assert.deepEqual(nums("Sheet1!A1+2.5e3"), ["2.5e3"]);
  assert.deepEqual(nums("B5*18%"), ["18%"]);
  assert.deepEqual(nums('IF(B5>0,"a""b 99",7)'), ["0", "7"]);
  assert.deepEqual(nums("SUM(5:5)"), []);
  assert.equal(tokenize("[1]Sheet1!A1")[0].t, "ext");
});

test("relativeForm: copying a formula does not change its form", () => {
  const f = (txt, r, c) => relativeForm(tokenize(txt), r, c);
  assert.equal(f("B2*C2", 2, 4), f("B3*C3", 3, 4));
  assert.notEqual(f("B2*C2", 2, 4), f("B3*C2", 3, 4));
  assert.equal(f("B2*$F$1", 2, 4), f("B3*$F$1", 3, 4));
  assert.notEqual(f("B2*$F$1", 2, 4), f("B3*$F$2", 3, 4));
});

// ---- 1 circular ---------------------------------------------------------------------------------------------------
test("circular: cells on the cycle are errors, cells merely downstream are warnings", () => {
  const f = only(run({ S: { A1: "=B1+1", B1: "=A1+1", C1: "=A1*2", D1: "=C1+1", E1: "=E1+1", F1: 4, G1: "=F1+1" } }), "circular");
  const on = f.find((x) => x.severity === "error");
  const down = f.find((x) => x.severity === "warning");
  assert.deepEqual(on.cells, ["A1", "B1", "E1"]);
  assert.deepEqual(down.cells, ["C1", "D1"]);
});

// ---- 2 external ---------------------------------------------------------------------------------------------------
test("external links: per-cell list and the target when the file's links are known", () => {
  const wb = makeWorkbook({ S: { A1: 1, B1: "=[1]Sheet1!A1*2", B2: "='[Plan.xlsx]X'!B2", B3: "=A1" } });
  wb.externalLinks = [{ index: 1, target: "C:\\Finance\\Budget.xlsx" }];
  const f = only(audit(buildGraph(wb), wb), "external-link");
  assert.equal(f.length, 1);
  assert.deepEqual(f[0].cells, ["B1", "B2"]);
  assert.match(f[0].message, /Budget\.xlsx/);
  assert.equal(f[0].evidence.targets["[1]"], "C:\\Finance\\Budget.xlsx");
  const wb2 = makeWorkbook({ S: { B1: "=[1]Sheet1!A1" } });
  assert.match(only(audit(buildGraph(wb2), wb2), "external-link")[0].evidence.note, /could not be read/);
});

// ---- 3 #REF! -------------------------------------------------------------------------------------------------------
test("#REF!: literal in formula, cached error, and missing sheets", () => {
  const wb = makeWorkbook({ S: { A1: 1, B1: "=#REF!+A1", B2: "=Gone!A1", B3: "=SUM('Old Sheet'!A1:A3)", B4: "=Other!A1" }, Other: { A1: 1 } });
  wb.sheets[0].cells.push({ a: "C1", t: "error", v: "#REF!" });
  const f = only(audit(buildGraph(wb), wb), "ref-error");
  const cells = (k) => f.find((x) => x.evidence.kind === k)?.cells;
  assert.deepEqual(cells("formula-text"), ["B1"]);
  assert.deepEqual(cells("missing-sheet"), ["B2", "B3"]);
  assert.deepEqual(cells("cached-error"), ["C1"]);
  assert.ok(f.every((x) => !x.cells.includes("B4")));
});

// ---- 4 hard-coded ---------------------------------------------------------------------------------------------------
test("hard-coded numbers: flags rates and amounts, ignores safe constants, strings and function names", () => {
  const sheets = { S: { A1: 100, B1: "=A1*1.18", B2: "=A1+500", B3: "=A1*12", B4: "=ROUND(A1/3,2)", B5: '="x 1.18"&A1', B6: "=LOG10(A1)", B7: "=VLOOKUP(A1,A1:B5,2,FALSE)", B8: "=A1^2", B9: "=IF(A1>0,1,0)", B10: "=A1/100", B11: "=DATE(2024,1,31)+A1", B12: "=A1*18%", B13: "=A1*0.5", B14: "=A1*1", B15: "=-A1*-1" } };
  const f = only(run(sheets), "hard-coded");
  const cells = f.flatMap((x) => x.cells).sort();
  assert.deepEqual(cells, ["B1", "B12", "B2"]);
});

test("hard-coded numbers: a typed number inside a block of identical formulas", () => {
  const s = { A1: 1 };
  for (const c of ["A", "B", "D", "E"]) { s[`${c}3`] = 2; s[`${c}4`] = 3; s[`${c}5`] = `=${c}3+${c}4`; }
  s.C5 = 99;
  const f = only(run({ S: s }), "hard-coded");
  assert.deepEqual(f.flatMap((x) => x.cells), ["C5"]);
  assert.equal(f[0].evidence.kind, "constant-in-formula-block");
  // inputs next to a couple of formulas are not a block
  const g = only(run({ S: { A1: "=B2+1", B1: 5, C1: "=B2+1", A2: 1, B2: 2 } }), "hard-coded");
  assert.equal(g.length, 0);
});

// ---- 5 pattern ----------------------------------------------------------------------------------------------------
test("pattern break: one odd formula in a column is flagged, totals at the end are not", () => {
  const s = {};
  for (let r = 1; r <= 8; r++) { s[`A${r}`] = r; s[`B${r}`] = r + 1; s[`C${r}`] = `=A${r}*B${r}`; }
  s.C4 = "=A4+B4";
  s.C9 = "=SUM(C1:C8)";
  const f = only(run({ S: s }), "pattern-break");
  assert.deepEqual(f.flatMap((x) => x.cells), ["C4"]);
  s.C4 = "=A4*B4";
  assert.equal(only(run({ S: s }), "pattern-break").length, 0);
});

test("pattern break: an odd cell that matches the pattern of the other direction is left alone", () => {
  // column C differs from its row neighbours, but is consistent down the column: a column pattern, not a slip
  const s = { G1: 1, G2: 2 };
  for (let r = 1; r <= 5; r++) for (const c of ["A", "B", "C", "D", "E"]) s[`${c}${r}`] = c === "C" ? "=$G$2" : "=$G$1";
  assert.equal(only(run({ S: s }), "pattern-break").length, 0);
  s.C3 = "=$G$1"; // now only C3 follows the row; C2/C4 differ from it vertically and it is a lone break the other way
  assert.equal(only(run({ S: s }), "pattern-break").length, 0, "C3 matches its row neighbours: nothing odd in the row");
});

// ---- 6 totals -------------------------------------------------------------------------------------------------------
test("totals: stops short, skipped row, double-counted subtotal; clean totals stay quiet", () => {
  const col = (vals) => Object.fromEntries(vals.map((v, i) => [`A${i + 2}`, v]));
  const short = only(run({ S: { ...col([1, 2, 3, 4, 5]), A7: "=SUM(A2:A5)" } }), "total-range");
  assert.equal(short.length, 1);
  assert.equal(short[0].evidence.notIncluded, "A6");
  const ok = only(run({ S: { A1: "Amount", ...col([1, 2, 3, 4, 5]), A7: "=SUM(A2:A6)" } }), "total-range");
  assert.equal(ok.length, 0);
  const skip = only(run({ S: { ...col([1, 2, 3, 4, 5, 6]), A9: "=SUM(A2:A4)+SUM(A6:A7)" } }), "total-range");
  assert.equal(skip[0].evidence.kind, "skips-row");
  assert.equal(skip[0].evidence.notIncluded, "A5");
  const dbl = only(run({ S: { A2: 1, A3: 2, A4: "=SUM(A2:A3)", A5: 4, A6: "=SUM(A2:A5)" } }), "total-range");
  assert.equal(dbl[0].severity, "error");
  assert.deepEqual(dbl[0].evidence.subtotals, ["A4"]);
  // a subtotal outside the range, a year header above the range, a formula-free gap: no findings
  const quiet = only(run({ S: { A1: 2024, ...col([1, 2, 3]), A5: "=SUM(A2:A4)", A7: 9, A8: "=SUM(A7:A7)+A5" } }), "total-range");
  assert.equal(quiet.length, 0);
});

// ---- 7 hidden -------------------------------------------------------------------------------------------------------
test("hidden sheets and rows referenced by formulas; names pointing at missing sheets", () => {
  const wb = makeWorkbook({ S: { A1: 1, A2: 2, A3: 3, B1: "=Hid!A1+1", B2: "=SUM(A1:A3)", B3: "=SUBTOTAL(9,A1:A3)" }, Hid: { A1: 5 } },
    [{ name: "Gone", ref: "Missing!$A$1" }, { name: "Fine", ref: "S!$A$1" }, { name: "Broke", ref: "#REF!" }]);
  wb.sheets[1].hidden = true;
  wb.sheets[0].hiddenRows = [2];
  const f = only(audit(buildGraph(wb), wb), "hidden");
  assert.ok(f.some((x) => x.evidence.hiddenSheet === "Hid" && x.cells.join() === "B1"));
  assert.ok(f.some((x) => x.evidence.hiddenRows && x.cells.join() === "B2"));
  const names = f.filter((x) => x.evidence.name).map((x) => x.evidence.name).sort();
  assert.deepEqual(names, ["Broke", "Gone"]);
});

// ---- bounds ---------------------------------------------------------------------------------------------------------
test("huge sheets are bounded and say so", () => {
  const s = { A1: 1 };
  for (let r = 2; r <= 300; r++) s[`A${r}`] = `=A${r - 1}+1`;
  const f = run({ S: s }, [], { maxFormulas: 100 });
  const t = f.find((x) => x.check === "truncated");
  assert.equal(t.severity, "info");
  assert.match(t.message, /^Audit truncated/);
  assert.equal(run({ S: s }).some((x) => x.check === "truncated"), false);
});

test("cells lists are capped", () => {
  const s = { A1: 5 };
  for (let r = 2; r <= 120; r++) s[`B${r}`] = `=A1*${r}.5`;
  const f = only(run({ S: s }), "hard-coded");
  assert.ok(f.every((x) => x.cells.length <= 50));
});

// ---- fixture workbooks: precision / recall -------------------------------------------------------------------------
async function auditFile(file) {
  const parsed = await parseWorkbook(new Uint8Array(fs.readFileSync(DIR + file)), file);
  return { parsed, findings: audit(buildGraph(parsed.workbook), parsed.workbook) };
}

test("fixtures: clean workbooks produce zero findings", async () => {
  const manifest = JSON.parse(fs.readFileSync(DIR + "manifest.json", "utf8"));
  for (const m of manifest.filter((x) => x.clean)) {
    const { findings } = await auditFile(m.file);
    assert.deepEqual(findings, [], `${m.file} should be clean`);
  }
});

test("fixtures: planted faults are found, precision >= 90%", async () => {
  const manifest = JSON.parse(fs.readFileSync(DIR + "manifest.json", "utf8"));
  let tp = 0, fp = 0, found = 0, planted = 0;
  const misses = [], falses = [];
  for (const m of manifest) {
    const { findings } = await auditFile(m.file);
    const want = new Set(m.expected.map((e) => `${e.check}|${e.sheet}|${e.cell}`));
    const ok = new Set([...want, ...m.acceptable.map((e) => `${e.check}|${e.sheet}|${e.cell}`)]);
    const got = new Set();
    for (const f of findings) {
      const units = f.cells.length ? f.cells : [`name:${f.evidence.name}`];
      for (const c of units) got.add(`${f.check}|${f.sheet}|${c}`);
    }
    for (const g of got) {
      if (ok.has(g)) tp++;
      else { fp++; falses.push(`${m.file}: ${g}`); }
    }
    for (const w of want) { planted++; if (got.has(w)) found++; else misses.push(`${m.file}: ${w}`); }
  }
  const precision = tp / (tp + fp), recall = found / planted;
  console.log(`audit fixtures: ${manifest.length} workbooks, ${planted} planted faults; precision ${(precision * 100).toFixed(1)}% (${tp} true / ${fp} false flagged cells), recall ${(recall * 100).toFixed(1)}% (${found}/${planted})`);
  if (falses.length) console.log("false:", falses);
  if (misses.length) console.log("missed:", misses);
  assert.ok(precision >= 0.9, `precision ${precision}`);
  assert.ok(recall >= 0.9, `recall ${recall}`);
});

// ---- worker + client ------------------------------------------------------------------------------------------------
test("worker audit: findings come back and are added to the file's issues; client exposes pocagiDocs.audit", async () => {
  const dbName = `a1-${Math.random()}`;
  const core = createDocsWorker({ embedder: null, openStore: () => openStore({ dbName }), loadQuery: async () => ({ cardsFor: () => [], resolve: () => ({}), run: () => ({}) }) });
  const w = { postMessage(msg) { if (msg.method === "configure") return queueMicrotask(() => w.onmessage({ data: { id: msg.id, ok: true, result: true } })); handle(core, msg, (r) => queueMicrotask(() => w.onmessage({ data: r }))); }, terminate() {} };
  const client = createClient({ makeWorker: () => w, config: {} });
  const id = await client.add("fault_totals.xlsx", new Uint8Array(fs.readFileSync(DIR + "fault_totals.xlsx")));
  await core.idle();
  const res = JSON.parse(await client.audit(id));
  assert.ok(res.findings.some((f) => f.check === "total-range"));
  const st = JSON.parse(await client.list())[0];
  assert.ok(st.issues.error >= 1 && st.issueList[0].audit === true);
  // running again replaces, not duplicates
  await client.audit(id);
  const st2 = JSON.parse(await client.list())[0];
  assert.equal(st2.issues.error, st.issues.error);
  assert.equal(st2.issues.warning, st.issues.warning);
  await assert.rejects(client.audit("nope"), /not ready/);
});

test("findingsToIssues keeps severity and points at the first cell", () => {
  const i = findingsToIssues([{ check: "x", severity: "warning", sheet: "S", cells: ["B2", "B3"], message: "m", evidence: { totalCells: 2 } }]);
  assert.deepEqual(i[0], { level: "warning", message: "m", where: "S!B2 (+1 more)", audit: true, check: "x" });
});
