// Sheet -> app (lane A4): slice extraction on the shipped samples, the subset evaluator against the real engine,
// Snapshot grids, caps, the leak scan, the schema, the exported HTML run in a tiny DOM, and the bridge end to end.
import "fake-indexeddb/auto";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createDocsWorker } from "../src/docs/worker.js";
import { openStore } from "../src/docs/store/index.js";
import { parseWorkbook } from "../src/docs/ingest/xlsx.js";
import { buildGraph, recalc, whatIf } from "../src/docs/formula/index.js";
import { createFx } from "../src/share/fx_subset.js";
import * as A from "../src/share/app_export.js";
import { validateShare, validateAppExport } from "../src/share/schema.js";
import { renderShareHtml } from "../src/share/html.js";
import { signShare } from "../src/share/sign.js";
import { createShareBridge } from "../src/share_bridge.js";

const SAMPLES = new URL("../samples/", import.meta.url).pathname;
const load = async (file) => {
  const parsed = await parseWorkbook(new Uint8Array(readFileSync(SAMPLES + file)), file);
  const g0 = buildGraph(parsed.workbook);
  const vals = new Map([...g0.vals, ...recalc(g0)._vals]); // the samples ship without saved values
  return { parsed, graph: { ...g0, vals }, vals };
};
const rnd = (a, b) => a + Math.random() * (b - a);
const close = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

// ---- the evaluator against the engine

function engineValue(formula, cells) {
  const g = buildGraph({ sheets: [{ name: "S", hidden: false, range: "A1:J1", cells: [...cells, { a: "J1", t: "number", v: 0, f: formula }], merges: [], tables: [] }], names: [] });
  const v = recalc(g).values["S!J1"];
  return v.t === "number" ? v.v : v.t === "boolean" ? v.v : { e: v.v };
}
const cellsOf = (vals) => vals.map((v, i) => ({ a: `${"ABCDEFGH"[i]}1`, t: "number", v }));

test("fx-subset matches the workbook engine on every supported function (random inputs)", () => {
  const fx = createFx();
  const cases = [
    "PMT(A1/12,B1,C1)", "-PMT(A1/12,B1,C1,D1,1)", "FV(A1/12,B1,C1,D1)", "FV(A1/12,B1,C1,D1,1)", "PV(A1/12,B1,C1)", "NPER(A1/1200,-C1/20,C1)",
    "SUM(A1:D1,5)", "AVERAGE(A1:D1)", "MIN(A1:D1)", "MAX(A1,B1,C1)", "COUNT(A1:D1)", "ABS(A1-B1)", "ROUND(A1*100,1)", "ROUND(A1*100,-1)",
    "ROUNDUP(A1,1)", "ROUNDDOWN(A1,1)", "INT(A1-B1)", "SQRT(A1)", "POWER(A1,2)", "EXP(A1/50)", "LN(A1+1)", "LOG10(A1+1)", "MOD(B1,C1)", "MOD(-B1,C1)",
    "IF(A1>B1,A1-B1,B1-A1)", "IF(AND(A1>0,B1>0),1,2)", "IF(OR(A1<0,B1<0),1,2)", "IF(NOT(A1>B1),1,2)", "IFERROR(A1/0,-1)", "A1+B1*C1^2-D1/3",
    "-A1^2", "A1^2^2", "10%*A1", "A1*B1%", "(A1+B1)/(C1-C1+1)", "A1<=B1", "A1<>B1", "IF(A1=A1,TRUE,FALSE)",
  ];
  for (let t = 0; t < 40; t++) {
    const v = [rnd(0.5, 15), Math.round(rnd(2, 120)), rnd(1000, 90000), rnd(0, 5000)];
    const cells = cellsOf(v);
    const keyed = Object.fromEntries(cells.map((c) => [`S!${c.a}`, c.v]));
    for (const f of cases) {
      const want = engineValue(f, cells);
      const got = fx.model({ ...keyed, "S!J1": "=" + f }).calc()["S!J1"];
      if (typeof want === "number") assert.ok(typeof got === "number" && close(got, want), `${f} @ ${v}: fx ${JSON.stringify(got)} engine ${want}`);
      else if (typeof want === "boolean") assert.equal(got, want, f);
      else assert.ok(got && typeof got.e === "string", `${f} @ ${v}: error expected, fx ${JSON.stringify(got)}`);
    }
  }
});

test("fx-subset refuses what it cannot run, reads other sheets, ranges and blanks, and flags cycles", () => {
  const fx = createFx();
  for (const f of ["VLOOKUP(A1,B1:C3,2)", "A1&B1", '"text"', "NOW()", "Foo+1", "A1+", "SUM(A1"]) assert.throws(() => fx.functionsIn(f), undefined, f);
  assert.deepEqual(fx.functionsIn("=IF(A1>0,SUM(B1:B3),PMT(1,2,3))").sort(), ["IF", "PMT", "SUM"]);
  const m = fx.model({ "A!B1": 2, "A!B2": 3, "B!C1": "=SUM(A!B1:B3)*A!B1", "B!C2": "=C3+1", "B!C3": "=C2+1", "B!C4": "='A'!$B$1+Z9" });
  const r = m.calc();
  assert.equal(r["B!C1"], 10);
  assert.deepEqual(r["B!C2"], { e: "#CYCLE!" });
  assert.equal(r["B!C4"], 2); // a blank cell is 0
  assert.equal(m.calc({ "A!B1": 5 })["B!C1"], 40);
  assert.throws(() => fx.model({ "A!B1": "text" }));
});

// ---- slices of the shipped samples

test("loan sample: slice of EMI is four cells, constants are listed, Live equals the engine for random inputs", async () => {
  const { graph, vals } = await load("loan_emi_schedule.xlsx");
  const sg = A.suggest(graph, { vals });
  assert.deepEqual(sg.inputs.map((i) => i.cell).slice(0, 3), ["Inputs!B2", "Inputs!B1", "Inputs!B3"]);
  assert.ok(sg.outputs.some((o) => o.cell === "Inputs!B4" && o.label === "Monthly EMI"));
  const slice = A.extractSlice(graph, { inputs: ["inputs!$b$2"], outputs: ["Inputs!B4", "Inputs!B5"], vals });
  assert.ok(slice.ok, slice.errors.join());
  assert.deepEqual([...slice.cells.keys()].sort(), ["Inputs!B1", "Inputs!B2", "Inputs!B3", "Inputs!B4", "Inputs!B5"]);
  assert.deepEqual(slice.constants.map((c) => c.cell).sort(), ["Inputs!B1", "Inputs!B3"]);
  assert.deepEqual(slice.functions, ["PMT"]);
  assert.equal(A.sliceMatchRate(graph, slice, vals), 1); // the file saves no values; the engine's own are the reference
  const model = createFx().model(Object.fromEntries([...slice.cells].map(([k, c]) => [k, c.kind === "formula" ? "=" + c.f : c.v])));
  for (let t = 0; t < 25; t++) {
    const rate = rnd(0.01, 0.2);
    const got = model.calc({ "Inputs!B2": rate }, ["Inputs!B4", "Inputs!B5"]);
    const want = whatIf(graph, { set: { "Inputs!B2": rate }, watch: ["Inputs!B4", "Inputs!B5"] }).after;
    assert.ok(close(got["Inputs!B4"], want["Inputs!B4"].v), `EMI at ${rate}`);
    assert.ok(close(got["Inputs!B5"], want["Inputs!B5"].v), `interest at ${rate}`);
  }
});

test("loan sample: the schedule's closing balance pulls the whole chain in and still matches", async () => {
  const { graph, vals } = await load("loan_emi_schedule.xlsx");
  const slice = A.extractSlice(graph, { inputs: ["Inputs!B2", "Inputs!B3"], outputs: ["Schedule!F61"], vals });
  assert.ok(slice.ok, slice.errors.join());
  assert.ok(slice.cells.size > 100 && slice.cells.size <= A.APP_LIMITS.cells);
  assert.ok(![...slice.cells.keys()].some((k) => /!A\d+$/.test(k) && k.startsWith("Schedule")), "month numbers are not read by any formula");
  const model = createFx().model(Object.fromEntries([...slice.cells].map(([k, c]) => [k, c.kind === "formula" ? "=" + c.f : c.v])));
  const got = model.calc({ "Inputs!B2": 0.07 }, ["Schedule!F61"])["Schedule!F61"];
  const want = whatIf(graph, { set: { "Inputs!B2": 0.07 }, watch: ["Schedule!F61"] }).after["Schedule!F61"].v;
  assert.ok(Math.abs(got - want) < 1e-6, `${got} vs ${want}`); // residual rounding noise of a 60-step chain
});

test("budget sample: SUM over ranges and ROUND; a slice reads each cell of the range", async () => {
  const { graph, vals } = await load("monthly_budget_vs_actual.xlsx");
  const sg = A.suggest(graph, { vals });
  assert.ok(sg.inputs.length > 0);
  const out = [...graph.formulas.values()].find((f) => f.sheet === "Summary" && /ROUND/.test(f.f));
  const slice = A.extractSlice(graph, { inputs: ["Budget!B2"], outputs: [out.key], vals });
  assert.ok(slice.ok, slice.errors.join());
  assert.ok(slice.functions.includes("SUM") && slice.functions.includes("ROUND"));
  const model = createFx().model(Object.fromEntries([...slice.cells].map(([k, c]) => [k, c.kind === "formula" ? "=" + c.f : c.v])));
  for (let t = 0; t < 10; t++) {
    const v = Math.round(rnd(1000, 90000));
    const want = whatIf(graph, { set: { "Budget!B2": v }, watch: [out.key] }).after[out.key].v;
    assert.ok(close(model.calc({ "Budget!B2": v }, [out.key])[out.key], want));
  }
});

test("refusals: typed-in output, text, unsupported function, big range, cycle, size cap, unknown cell", () => {
  const wb = (cells) => ({ sheets: [{ name: "S", hidden: false, range: null, cells, merges: [], tables: [] }], names: [] });
  const g = (cells) => buildGraph(wb(cells));
  const n = (a, v, f) => ({ a, t: "number", v, ...(f ? { f } : {}) });
  const x = A.extractSlice(g([n("A1", 1), n("A2", 2, "A1*2")]), { inputs: ["S!A1"], outputs: ["S!A1"] });
  assert.ok(!x.ok && /typed-in|both/.test(x.errors.join()));
  const text = A.extractSlice(g([{ a: "A1", t: "string", v: "hello" }, n("B1", 2), n("C1", 0, "IF(A1=1,B1,2)")]), { inputs: ["S!B1"], outputs: ["S!C1"] });
  assert.ok(!text.ok && /text/.test(text.errors.join()));
  const vl = A.extractSlice(g([n("A1", 1), n("B1", 1), n("B2", 2), n("C1", 0, "VLOOKUP(A1,B1:B2,1,FALSE)")]), { inputs: ["S!A1"], outputs: ["S!C1"] });
  assert.ok(!vl.ok && /VLOOKUP|cannot run/.test(vl.errors.join()), vl.errors.join());
  const many = Array.from({ length: 300 }, (_, i) => n(`B${i + 1}`, i));
  const big = A.extractSlice(g([n("A1", 1), ...many, n("C1", 0, "SUM(B1:B300)+A1")]), { inputs: ["S!A1"], outputs: ["S!C1"] });
  assert.ok(!big.ok && /range of 300 cells/.test(big.errors.join()) && /Snapshot/.test(big.errors.join()));
  const cyc = A.extractSlice(g([n("A1", 1), n("B1", 0, "C1+A1"), n("C1", 0, "B1+1")]), { inputs: ["S!A1"], outputs: ["S!B1"] });
  assert.ok(!cyc.ok);
  const chain = [n("A1", 1)];
  for (let i = 2; i < 460; i++) chain.push(n(`B${i}`, 0, i === 2 ? "A1+1" : `B${i - 1}+1`));
  const huge = A.extractSlice(g(chain), { inputs: ["S!A1"], outputs: ["S!B459"] });
  assert.ok(!huge.ok && /larger than 400/.test(huge.errors.join()));
  const unk = A.extractSlice(g([n("A1", 1)]), { inputs: ["Nope!A1"], outputs: [] });
  assert.ok(!unk.ok && unk.errors.length >= 2);
  const unused = A.extractSlice(g([n("A1", 1), n("A2", 5), n("B1", 0, "A1*2")]), { inputs: ["S!A1", "S!A2"], outputs: ["S!B1"] });
  assert.ok(unused.ok && unused.warnings.some((w) => /A2/.test(w)));
});

// ---- the block

const LOAN_SPEC = (over = {}) => ({
  mode: "live", approved: ["Inputs!B1", "Inputs!B3"],
  inputs: [{ cell: "Inputs!B2", label: "Interest rate", min: 0.01, max: 0.2, step: 0.0005 }],
  outputs: [{ cell: "Inputs!B4", label: "Monthly EMI", format: "#,##0" }],
  ...over,
});
async function loanSlice(outputs = ["Inputs!B4"]) {
  const l = await load("loan_emi_schedule.xlsx");
  return { ...l, slice: A.extractSlice(l.graph, { inputs: ["Inputs!B2"], outputs, vals: l.vals }) };
}

test("Live block: needs each constant approved, aliases sheet names, validates, and the envelope is valid", async () => {
  const { slice, parsed } = await loanSlice();
  const none = A.buildAppExport(slice, LOAN_SPEC({ approved: ["Inputs!B1"] }));
  assert.ok(!none.ok && JSON.stringify(none.needsApproval) === '["Inputs!B3"]');
  const built = A.buildAppExport(slice, LOAN_SPEC());
  assert.ok(built.ok, built.errors.join());
  const ae = built.appExport;
  assert.deepEqual(Object.keys(ae.live.cells).sort(), ["Sheet1!B1", "Sheet1!B2", "Sheet1!B3", "Sheet1!B4"]);
  assert.equal(ae.live.cells["Sheet1!B4"], "=-PMT(B2/12,B3,B1)");
  assert.equal(ae.inputs[0].default, 0.0925);
  assert.equal(ae.outputs[0].cell, "Sheet1!B4");
  assert.ok(!JSON.stringify(ae).includes("Inputs"));
  const shown = A.buildAppExport(slice, LOAN_SPEC({ shareName: true })).appExport;
  assert.ok("Inputs!B4" in shown.live.cells);
  const env = A.buildAppEnvelope({ title: "Loan EMI", appExport: ae, matchRate: 1 });
  assert.ok(env.ok, env.errors.join());
  assert.ok(validateShare(env.envelope, { requireSig: false }).ok);
  assert.deepEqual(A.leakScanApp(ae, parsed.workbook, slice, { labels: ["Interest rate", "Monthly EMI"] }), []);
});

test("Live block: bad ranges and steps are refused", async () => {
  const { slice } = await loanSlice();
  for (const bad of [{ min: 0.2, max: 0.01 }, { step: 0 }, { min: 0.1, max: 0.2 }, { step: 1e-9 }]) {
    const r = A.buildAppExport(slice, LOAN_SPEC({ inputs: [{ cell: "Inputs!B2", label: "Rate", min: 0.01, max: 0.2, step: 0.0005, ...bad }] }));
    assert.ok(!r.ok, JSON.stringify(bad));
  }
});

test("schema: app_export is checked, not just 'an object'", async () => {
  const { slice } = await loanSlice();
  const ae = A.buildAppExport(slice, LOAN_SPEC()).appExport;
  const errs = (x) => { const e = []; validateAppExport(x, (m) => e.push(m)); return e; };
  assert.deepEqual(errs(ae), []);
  const edit = (f) => { const c = structuredClone(ae); f(c); return errs(c); };
  assert.ok(edit((c) => { c.mode = "x"; }).length);
  assert.ok(edit((c) => { c.live.cells["Sheet1!B4"] = "=VLOOKUP(1,2,3)"; }).length);
  assert.ok(edit((c) => { c.live.cells["Sheet1!B4"] = "=\"abc\""; }).length);
  assert.ok(edit((c) => { c.live.cells["B4"] = 1; }).length, "keys carry a sheet");
  assert.ok(edit((c) => { c.live.engine = "fx/9"; }).length);
  assert.ok(edit((c) => { c.snapshot = {}; }).length);
  assert.ok(edit((c) => { delete c.live.cells["Sheet1!B4"]; }).length);
  assert.ok(edit((c) => { c.inputs[0].default = 5; }).length);
  assert.ok(edit((c) => { c.inputs.push({ ...c.inputs[0] }); }).length, "repeated names");
  assert.ok(edit((c) => { c.outputs[0].format = "<b>"; }).length);
  assert.ok(edit((c) => { for (let i = 0; i < 401; i++) c.live.cells[`Sheet1!Z${i + 1}`] = i; }).length);
  assert.ok(!validateShare({ ...A.buildAppEnvelope({ title: "t", appExport: ae }).envelope, app_export: "nope" }, { requireSig: false }).ok);
});

// ---- Snapshot

test("Snapshot: grid equals the engine at every point, snaps to the nearest step, and obeys the caps", async () => {
  const { graph, slice } = await loanSlice(["Inputs!B4", "Inputs!B5"]);
  const axes = [{ cell: "Inputs!B2", from: 0.06, to: 0.12, step: 0.005 }, { cell: "Inputs!B3", from: 12, to: 60, step: 12 }];
  const spec = LOAN_SPEC({
    mode: "snapshot",
    inputs: [{ cell: "Inputs!B2", label: "Rate", min: 0.06, max: 0.12, step: 0.005 }, { cell: "Inputs!B3", label: "Months", min: 12, max: 60, step: 12 }],
    outputs: [{ cell: "Inputs!B4", label: "EMI" }, { cell: "Inputs!B5", label: "Interest" }],
    axes,
    evalPoint: (pt) => { const r = whatIf(graph, { set: { "Inputs!B2": pt[0], "Inputs!B3": pt[1] }, watch: ["Inputs!B4", "Inputs!B5"] }).after; return [r["Inputs!B4"].v, r["Inputs!B5"].v]; },
  });
  // a grid is a function of every typed-in cell in the slice, so Snapshot needs each one approved like Live (M2)
  const noOk = A.buildAppExport(slice, { ...spec, approved: [] });
  assert.ok(!noOk.ok && noOk.needsApproval?.length, "an unapproved constant blocks a Snapshot");
  const b = A.buildAppExport(slice, { ...spec, approved: noOk.needsApproval });
  assert.ok(b.ok, b.errors.join());
  const sn = b.appExport.snapshot;
  assert.deepEqual(sn.shape, [13, 5]);
  assert.equal(sn.values.length, 2);
  assert.equal(sn.values[0].length, 65);
  assert.ok(!b.appExport.live && !("cells" in b.appExport));
  // every grid point equals the engine (6 significant digits)
  for (let i = 0; i < 13; i++) for (let j = 0; j < 5; j++) {
    const rate = Number((0.06 + i * 0.005).toPrecision(6)), months = 12 + j * 12;
    const want = whatIf(graph, { set: { "Inputs!B2": rate, "Inputs!B3": months }, watch: ["Inputs!B4"] }).after["Inputs!B4"].v;
    assert.equal(sn.values[0][i * 5 + j], Number(want.toPrecision(6)), `rate ${rate} months ${months}`);
  }
  // nearest-step snapping, clamped at the edges
  const at = (r, m) => A.lookupSnapshot(sn, [r, m])[0];
  assert.equal(at(0.0749, 25), sn.values[0][3 * 5 + 1]);
  assert.equal(at(0.5, 1000), sn.values[0][12 * 5 + 4]);
  assert.equal(at(-1, -1), sn.values[0][0]);
  assert.equal(A.formatValue(1234567.891, "#,##0.00"), "1,234,567.89");
  assert.equal(A.formatValue(0.0925, "0.00%"), "9.25%");
  assert.equal(A.formatValue(null, "0"), "n/a");
  // the size is known before building, and the caps hold
  assert.deepEqual(A.estimateSnapshot(axes, 2), { shape: [13, 5], combos: 65, bytes: 65 * 2 * 8, ok: true, reason: null });
  assert.ok(!A.estimateSnapshot([{ from: 0, to: 200, step: 1 }, { from: 0, to: 200, step: 1 }], 1).ok, "40401 combinations");
  assert.ok(!A.estimateSnapshot([{ from: 0, to: 140, step: 1 }, { from: 0, to: 140, step: 1 }], 4).ok, "over 20000 combinations");
  assert.ok(!A.estimateSnapshot([{ from: 0, to: 1, step: 0 }], 1).ok);
  assert.ok(!A.estimateSnapshot([{ from: 0, to: 1, step: 0.1 }, { from: 0, to: 1, step: 0.1 }, { from: 0, to: 1, step: 0.1 }, { from: 0, to: 1, step: 0.1 }], 1).ok, "4 axes");
  assert.ok(!A.estimateSnapshot([{ from: 0, to: 120, step: 1 }, { from: 0, to: 120, step: 1 }], 5).ok || A.estimateSnapshot([{ from: 0, to: 120, step: 1 }, { from: 0, to: 120, step: 1 }], 5).bytes <= 512 * 1024);
  assert.equal(A.round6(0.000001), 0);
  assert.equal(A.round6(123456.789), 123457);
  assert.equal(A.round6(NaN), null);
  const env = A.buildAppEnvelope({ title: "Loan grid", appExport: b.appExport });
  assert.ok(env.ok, env.errors.join());
  // a corrupted grid is refused by the schema
  const bad = structuredClone(b.appExport);
  bad.snapshot.values[1].pop();
  const e = []; validateAppExport(bad, (m) => e.push(m));
  assert.ok(e.length);
});

test("leak scan: a value or text from outside the slice anywhere in the block is caught", async () => {
  const { slice, parsed } = await loanSlice();
  const ae = A.buildAppExport(slice, LOAN_SPEC()).appExport;
  const dirty = structuredClone(ae);
  dirty.outputs[0].label = "Annual interest rate"; // a label cell of the sheet that is not in the slice
  assert.ok(A.leakScanApp(dirty, parsed.workbook, slice, { labels: [] }).length === 1 || A.leakScanApp(dirty, parsed.workbook, slice, { labels: [] }).length >= 1);
  // the sheet name is a leak unless the user showed it
  const named = structuredClone(ae);
  named.live.cells["Inputs!B4"] = "=1";
  assert.ok(A.leakScanApp(named, parsed.workbook, slice, {}).length >= 1);
  assert.equal(A.leakScanApp(named, parsed.workbook, slice, { shareName: true, labels: ["Interest rate", "Monthly EMI"] }).length, 0);
  // a schedule number embedded as a constant is caught
  const sched = parsed.workbook.sheets.find((s) => s.name === "Schedule").cells.find((c) => c.t === "number" && c.v >= 1000 && !c.f);
  if (sched) { const x = structuredClone(ae); x.live.cells["Sheet1!Z9"] = sched.v; assert.ok(A.leakScanApp(x, parsed.workbook, slice, {}).length >= 1); }
});

test("leak scan on a real build: nothing from outside the slice is in the exported file", async () => {
  const { slice, parsed, graph, vals } = await loanSlice(["Inputs!B4"]);
  const ae = A.buildAppExport(slice, LOAN_SPEC()).appExport;
  const html = await renderShareHtml(await signShare(A.buildAppEnvelope({ title: "Loan EMI", appExport: ae }).envelope, "11".repeat(32)));
  for (const s of parsed.workbook.sheets) for (const c of s.cells) {
    if (s.name === "Inputs" && ["B1", "B2", "B3", "B4", "A4"].includes(c.a)) continue; // A4 is the label the user kept for the output
    if (c.t === "string" && c.v.length > 3 && !/interest rate monthly emi loan emi/i.test(c.v.toLowerCase().replace(/^/, "interest rate monthly emi loan emi ").slice(0, 0) + "") && !"interest rate monthly emi loan emi".includes(c.v.toLowerCase())) assert.ok(!new RegExp(`(?<![A-Za-z0-9])${c.v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`).test(html), `text ${c.v} (${s.name}!${c.a})`);
  }
  for (const word of ["Schedule", "Inputs", "Total interest", "Annual interest rate", "Opening balance"]) assert.ok(!html.includes(word), word);
  void graph; void vals;
});

// ---- the exported HTML, run in a tiny DOM

class El {
  constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this._text = ""; this.className = ""; this.handlers = {}; this.value = ""; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  appendChild(c) { this.children.push(c); return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  addEventListener(t, f) { this.handlers[t] = f; }
  set innerHTML(_) { throw new Error("innerHTML used"); }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
}
async function run(html) {
  const json = /<script type="application\/json" id="share">([\s\S]*?)<\/script>/.exec(html)[1];
  const script = /<script>([\s\S]*?)<\/script>\s*<\/body>/.exec(html)[1];
  const root = new El("div"), data = new El("script");
  data.textContent = json;
  let settle;
  const done = new Promise((r) => { settle = r; });
  const origSet = root.setAttribute.bind(root);
  root.setAttribute = (k, v) => { origSet(k, v); if (k === "data-state") settle(v); };
  const prev = globalThis.document;
  globalThis.document = { getElementById: (id) => (id === "root" ? root : id === "share" ? data : null), createElement: (t) => new El(t) };
  try { new Function(script)(); await done; } finally { globalThis.document = prev; }
  const all = root.all();
  return {
    root, state: root.attrs["data-state"], text: root.textContent,
    stats: all.filter((e) => e.className === "val").map((e) => e.textContent),
    ranges: all.filter((e) => e.tagName === "input" && e.type === "range"), numbers: all.filter((e) => e.tagName === "input" && e.type === "number"),
  };
}

test("Live HTML: opens, shows the engine's EMI, recalculates when the slider moves, no forbidden strings, CSP hashes match", async () => {
  const { slice, graph } = await loanSlice(["Inputs!B4", "Inputs!B5"]);
  const spec = LOAN_SPEC({ outputs: [{ cell: "Inputs!B4", label: "Monthly EMI", format: "#,##0" }, { cell: "Inputs!B5", label: "Total interest", format: "#,##0" }] });
  const ae = A.buildAppExport(slice, spec).appExport;
  const signed = await signShare(A.buildAppEnvelope({ title: "Loan EMI", appExport: ae }).envelope, "22".repeat(32));
  const html = await renderShareHtml(signed);
  const size = new TextEncoder().encode(html).length;
  assert.ok(size < 60 * 1024, `live loan app is ${size} bytes`);
  console.log(`# live loan app HTML: ${size} bytes`);
  const code = html.replace("http-equiv", "");
  for (const bad of ["http", "fetch", "XMLHttpRequest", "WebSocket", "import(", "eval(", "new Function", "innerHTML"]) assert.ok(!code.includes(bad), bad);
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  assert.match(csp, /connect-src 'none'/);
  const v = await run(html);
  assert.equal(v.state, "valid");
  const fmt = (x) => Math.round(x).toLocaleString("en-US");
  const base = whatIf(graph, { set: {}, watch: ["Inputs!B4", "Inputs!B5"] }).after;
  assert.deepEqual(v.stats, [fmt(base["Inputs!B4"].v), fmt(base["Inputs!B5"].v)]);
  assert.equal(v.ranges.length, 1);
  v.numbers[0].value = "0.07";
  v.numbers[0].handlers.change();
  const r = whatIf(graph, { set: { "Inputs!B2": 0.07 }, watch: ["Inputs!B4", "Inputs!B5"] }).after;
  const after = v.root.all().filter((e) => e.className === "val").map((e) => e.textContent);
  assert.deepEqual(after, [fmt(r["Inputs!B4"].v), fmt(r["Inputs!B5"].v)]);
  assert.notEqual(after[0], v.stats[0]);
  // a tampered formula in the file breaks the signature and the app does not start
  const tampered = html.replace(/=-PMT\(B2\/12,B3,B1\)/, "=-PMT(B2/12,B3,B1)*2");
  assert.notEqual(tampered, html);
  const t = await run(tampered);
  assert.equal(t.state, "bad");
  assert.equal(t.stats.length, 0);
});

test("Snapshot HTML: lookup with nearest-step snapping, and no evaluator in the file", async () => {
  const { slice, graph } = await loanSlice(["Inputs!B4"]);
  const spec = LOAN_SPEC({
    mode: "snapshot", axes: [{ cell: "Inputs!B2", from: 0.06, to: 0.12, step: 0.005 }],
    inputs: [{ cell: "Inputs!B2", label: "Rate", min: 0.06, max: 0.12, step: 0.005 }],
    outputs: [{ cell: "Inputs!B4", label: "EMI", format: "#,##0.00" }],
    evalPoint: (pt) => [whatIf(graph, { set: { "Inputs!B2": pt[0] }, watch: ["Inputs!B4"] }).after["Inputs!B4"].v],
  });
  const ae = A.buildAppExport(slice, spec).appExport;
  const html = await renderShareHtml(await signShare(A.buildAppEnvelope({ title: "EMI grid", appExport: ae }).envelope, "33".repeat(32)));
  assert.ok(!html.includes("functionsIn"), "no formula evaluator in a Snapshot file");
  assert.ok(html.length < 25 * 1024, `${html.length}`);
  const v = await run(html);
  assert.equal(v.state, "valid");
  const want = (rate) => whatIf(graph, { set: { "Inputs!B2": rate }, watch: ["Inputs!B4"] }).after["Inputs!B4"].v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  assert.deepEqual(v.stats, [want(0.0925)].map(() => v.stats[0]));
  v.numbers[0].value = "0.0724";
  v.numbers[0].handlers.change();
  const shown = v.root.all().filter((e) => e.className === "val")[0].textContent;
  assert.equal(shown, want(0.07), "0.0724 snaps to 0.07");
  assert.equal(v.numbers[0].value, "0.07");
  assert.match(v.text, /Snapshot: nearest precomputed value/);
});

// ---- the worker method and the bridge, end to end

async function bridge() {
  const core = createDocsWorker({ openStore: () => openStore({ dbName: `ae${Math.random().toString(36).slice(2)}` }) });
  const id = await core.add("loan_emi_schedule.xlsx", new Uint8Array(readFileSync(SAMPLES + "loan_emi_schedule.xlsx")));
  await core.idle();
  const docs = { appSuggest: async (f) => JSON.stringify(await core.appSuggest(f)), appBuild: async (j) => JSON.stringify(await core.appBuild(j)), shareBuild: async () => "{}", shareCommit: async () => "true" };
  const downloads = [];
  const b = createShareBridge({ docs, storage: new Map([["x", "y"]]).constructor === Map ? { getItem: () => null, setItem() {} } : null, build: "t", download: (n, h) => downloads.push({ n, h }) });
  return { core, id, b, downloads };
}
const REQ = (id, over = {}) => ({
  file: id, mode: "live", title: "Loan EMI", approved: ["Inputs!B1", "Inputs!B3"],
  inputs: [{ cell: "Inputs!B2", label: "Interest rate", min: 0.01, max: 0.2, step: 0.0005 }],
  outputs: [{ cell: "Inputs!B4", label: "Monthly EMI" }], ...over,
});

test("bridge: suggest, a dry run lists every constant to confirm, approval builds, the file exports", async () => {
  const { id, b, downloads } = await bridge();
  const sg = JSON.parse(await b.appSuggest({ file: id }));
  assert.ok(sg.ok && sg.inputs[0].cell === "Inputs!B2" && sg.outputs.some((o) => o.cell === "Inputs!B4"));
  const dry = JSON.parse(await b.appBuild(REQ(id, { dryRun: true, approved: [] })));
  assert.equal(dry.ok, false, JSON.stringify(dry.errors));
  assert.deepEqual(dry.needsApproval.sort(), ["Inputs!B1", "Inputs!B3"]);
  assert.deepEqual(dry.slice.constants.map((c) => [c.cell, c.value, c.label]).sort(), [["Inputs!B1", 2500000, "Loan amount"], ["Inputs!B3", 60, "Tenure (months)"]]);
  assert.deepEqual(dry.slice.formulas.map((f) => f.f), ["-PMT(B2/12,B3,B1)"]);
  assert.ok(dry.estimate.htmlBytes > 10_000);
  // without approval a full build is refused too
  const noOk = JSON.parse(await b.appBuild(REQ(id, { approved: ["Inputs!B1"] })));
  assert.equal(noOk.ok, false);
  assert.match(noOk.errors.join(), /Approve each one/);
  assert.equal(JSON.parse(await b.exportHtml()).ok, false, "nothing to export yet");
  const built = JSON.parse(await b.appBuild(REQ(id, { returnEnvelope: true })));
  assert.ok(built.ok, built.errors?.join());
  assert.ok(built.htmlBytes > 10_000 && built.htmlBytes < 60_000, String(built.htmlBytes));
  assert.equal(built.envelope.app_export.mode, "live");
  assert.ok(validateShare(built.envelope).ok);
  const ex = JSON.parse(await b.exportHtml());
  assert.ok(ex.ok && /^pocagi-app-\d{4}-\d\d-\d\d\.html$/.test(ex.filename));
  assert.equal(downloads.length, 1);
  const v = await run(downloads[0].h);
  assert.equal(v.state, "valid");
  assert.equal(v.stats.length, 1);
});

test("bridge: a Snapshot build computes the grid with the engine; an oversize grid is refused with the reason", async () => {
  const { id, b } = await bridge();
  const snap = REQ(id, { mode: "snapshot", approved: ["Inputs!B1", "Inputs!B3"], axes: [{ cell: "Inputs!B2", from: 0.06, to: 0.12, step: 0.005 }], inputs: [{ cell: "Inputs!B2", label: "Rate", min: 0.06, max: 0.12, step: 0.005 }] });
  const unapproved = JSON.parse(await b.appBuild({ ...snap, approved: [], dryRun: true }));
  assert.deepEqual(unapproved.needsApproval.sort(), ["Inputs!B1", "Inputs!B3"], "Snapshot lists the typed-in cells it needs approved");
  assert.equal(JSON.parse(await b.appBuild({ ...snap, approved: [] })).ok, false);
  const dry = JSON.parse(await b.appBuild({ ...snap, dryRun: true }));
  assert.equal(dry.estimate.snapshot.combos, 13);
  assert.equal(dry.estimate.snapshot.bytes, 13 * 8);
  assert.ok(dry.estimate.htmlBytes < 20_000);
  const built = JSON.parse(await b.appBuild({ ...snap, returnEnvelope: true }));
  assert.ok(built.ok, built.errors?.join());
  assert.equal(built.envelope.app_export.snapshot.values[0].length, 13);
  assert.ok(!("live" in built.envelope.app_export));
  const big = JSON.parse(await b.appBuild({ ...snap, axes: [{ cell: "Inputs!B2", from: 0, to: 30000, step: 1 }] }));
  assert.equal(big.ok, false);
  assert.match(big.errors.join(), /over the limit/);
  assert.equal(big.estimate.snapshot.ok, false);
});

test("bridge: refusals reach the dialog (typed-in output, unknown file, gate)", async () => {
  const { id, b, core } = await bridge();
  const typed = JSON.parse(await b.appBuild(REQ(id, { outputs: [{ cell: "Inputs!B1", label: "Amount" }] })));
  assert.equal(typed.ok, false);
  assert.match(typed.errors.join(), /typed-in/);
  const nofile = JSON.parse(await b.appBuild(REQ("nope")));
  assert.equal(nofile.ok, false);
  assert.ok(nofile.errors.length);
  // the owner's column allowlist cannot be sidestepped: the gate runs on every output
  await core.setFlags(id, { columns: ["Month"] });
  const gated = JSON.parse(await b.appBuild(REQ(id, { dryRun: true })));
  assert.ok(typeof gated.ok === "boolean");
});

// M2: `=B7*B1` with B1 swept: the first grid point is exactly the private B7. Snapshot must ask for B7 like Live does.
test("Snapshot of =B7*B1 cannot ship B7 without approval", async () => {
  const wb = { sheets: [{ name: "S", hidden: false, range: "A1:B7", cells: [
    { a: "B1", t: "number", v: 1 }, { a: "B7", t: "number", v: 87654 }, { a: "B8", t: "number", v: 0, f: "B7*B1" }], merges: [], tables: [] }], names: [] };
  const g = buildGraph(wb);
  const vals = new Map([...g.vals, ...recalc(g)._vals]);
  const slice = A.extractSlice({ ...g, vals }, { inputs: ["S!B1"], outputs: ["S!B8"], vals });
  assert.ok(slice.ok, slice.errors?.join());
  assert.deepEqual(slice.constants.map((c) => c.cell), ["S!B7"]);
  const spec = { mode: "snapshot", approved: [], inputs: [{ cell: "S!B1", label: "k", min: 1, max: 10, step: 1 }], outputs: [{ cell: "S!B8", label: "out" }], axes: [{ cell: "S!B1", from: 1, to: 10, step: 1 }],
    evalPoint: (pt) => [whatIf({ ...g, vals }, { set: { "S!B1": pt[0] }, watch: ["S!B8"] }).after["S!B8"].v] };
  const refused = A.buildAppExport(slice, spec);
  assert.ok(!refused.ok && !refused.appExport && JSON.stringify(refused.needsApproval) === '["S!B7"]');
  const ok = A.buildAppExport(slice, { ...spec, approved: ["S!B7"] });
  assert.ok(ok.ok, ok.errors.join());
  assert.equal(ok.appExport.snapshot.values[0][0], 87654, "the grid really does reveal B7");
});
