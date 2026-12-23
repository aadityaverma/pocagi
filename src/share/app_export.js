// Sheet -> app (lane A4, spec A2-share-format-v1 section 7). Pure functions: the docs worker calls them with the
// workbook's dependency graph; the exported HTML re-uses `lookupSnapshot` and `formatValue` (embedded by source text).
//
//   suggest(graph)                          what-if candidates: constants that feed formulas, labelled formulas to watch
//   extractSlice(graph, {inputs, outputs})  the dependency subgraph between them, with sizes capped; refuses what the
//                                           subset engine (fx_subset.js) cannot run
//   buildAppExport(slice, spec)             the `app_export` block (Live or Snapshot), cell names aliased unless the
//                                           user chose to show sheet names, constants only when approved
//   buildAppEnvelope(...)                   the unsigned share envelope around it (validated like any share)
//   leakScanApp(...)                        nothing from outside the slice may appear in the block
//
// Ranges are not replaced by aggregates (the spec's fallback): a formula that reads a range pulls every cell of the
// range into the slice (so it keeps recalculating) up to a cap, and a bigger range refuses the Live export with the
// reason; Snapshot has no such limit because it only ships results.
import { createFx } from "./fx_subset.js";
import { slugName } from "../docs/formula/expr_syntax.js";
import { SCHEMA, LIMITS, validateShare } from "./schema.js";
import { canon } from "./canon.js";

export const APP_LIMITS = Object.freeze({
  cells: 400, rangeCells: 200, inputs: 8, outputs: 8, axes: 3, combos: 20_000, snapshotBytes: 512 * 1024, sliderSteps: 2000,
  label: 60, engine: "fx-subset/1",
});

const colStr = (n) => { let s = ""; for (; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };
const colNum = (s) => [...s].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);
const keyOf = (sheet, row, col) => `${sheet}!${colStr(col)}${row}`;
const splitKey = (key) => {
  const i = key.lastIndexOf("!");
  const m = i < 0 ? null : /^\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(key.slice(i + 1));
  return m ? { sheet: key.slice(0, i), col: colNum(m[1].toUpperCase()), row: Number(m[2]) } : null;
};
const clean = (s, n) => String(s ?? "").replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim().slice(0, n);

/** "loan!$b$2" -> the graph's own spelling ("Loan!B2"), or null. */
export function normalKey(graph, key) {
  const p = splitKey(String(key ?? "").replace(/^'((?:[^']|'')+)'!/, (_, s) => s.replace(/''/g, "'") + "!"));
  if (!p) return null;
  const sheet = graph.sheetNames.find((s) => s === p.sheet) ?? graph.sheetNames.find((s) => s.toLowerCase() === p.sheet.toLowerCase());
  return sheet ? keyOf(sheet, p.row, p.col) : null;
}

/** The text label of a cell: the text to its left; with `up`, the header above when nothing is on the left. */
export function labelFor(graph, key, up = true) {
  const p = splitKey(key);
  if (!p) return "";
  const text = (row, col) => { const v = row >= 1 && col >= 1 ? graph.vals.get(keyOf(p.sheet, row, col)) : null; return typeof v === "string" ? clean(v, APP_LIMITS.label) : ""; };
  return text(p.row, p.col - 1) || (up ? text(p.row - 1, p.col) : "");
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/** What-if candidates for the dialog. inputs: constant numbers that formulas read directly (most used first, labelled
 *  first); outputs: formulas with a text label to their left. */
export function suggest(graph, { limit = 12, vals = graph.vals } = {}) {
  const uses = new Map();
  for (const fc of graph.formulas.values()) {
    for (const r of fc.refs) {
      const cells = [];
      if (!r.from) cells.push(keyOf(r.sheet, r.row, r.col));
      else if ((r.to.row - r.from.row + 1) * (r.to.col - r.from.col + 1) <= 60) {
        for (let row = r.from.row; row <= r.to.row; row++) for (let col = r.from.col; col <= r.to.col; col++) cells.push(keyOf(r.sheet, row, col));
      }
      for (const k of cells) if (!graph.formulas.has(k) && isNum(vals.get(k))) uses.set(k, (uses.get(k) || 0) + 1);
    }
  }
  const order = new Map(graph.sheetNames.map((s, i) => [s, i]));
  const pos = (k) => { const p = splitKey(k); return [order.get(p.sheet), p.row, p.col]; };
  const cmp = (a, b) => { const x = pos(a), y = pos(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; };
  const inputs = [...uses].map(([cell, n]) => ({ cell, label: labelFor(graph, cell, false), value: vals.get(cell), uses: n }))
    .sort((a, b) => (!!b.label - !!a.label) || b.uses - a.uses || cmp(a.cell, b.cell)).slice(0, limit);
  const outputs = [];
  for (const fc of graph.formulas.values()) {
    if (fc.status || !isNum(vals.get(fc.key))) continue;
    const label = labelFor(graph, fc.key, false);
    if (label) outputs.push({ cell: fc.key, label, value: vals.get(fc.key), terminal: !(graph.rdeps.get(fc.key)?.size) });
  }
  outputs.sort((a, b) => cmp(a.cell, b.cell));
  return { inputs, outputs: outputs.slice(0, limit) };
}

/**
 * The slice: every cell the outputs depend on, stopping at the inputs. Returns
 * { ok, errors, warnings, cells: Map(key -> {kind:"input"|"constant"|"formula", v?, f?}), functions, constants, formulas }.
 * A refusal lists every reason it found (an unsupported function, text, a cycle, a size cap).
 */
export function extractSlice(graph, { inputs, outputs, vals = graph.vals }, limits = APP_LIMITS) {
  const fx = createFx();
  const errors = [], warnings = [];
  const err = (m) => { if (!errors.includes(m)) errors.push(m); };
  const norm = (list, what) => (Array.isArray(list) ? list : []).map((c) => normalKey(graph, c) ?? (err(`${what} ${c} is not a cell of this workbook`), null)).filter(Boolean);
  const ins = [...new Set(norm(inputs, "Input"))], outs = [...new Set(norm(outputs, "Output"))];
  if (!ins.length) err("Pick at least one input.");
  if (!outs.length) err("Pick at least one output.");
  if (ins.length > limits.inputs) err(`At most ${limits.inputs} inputs.`);
  if (outs.length > limits.outputs) err(`At most ${limits.outputs} outputs.`);
  const inSet = new Set(ins);
  const cells = new Map();
  const functions = new Set();
  const label = (k) => labelFor(graph, k) || k;
  let full = false;

  const visit = (key) => {
    if (cells.has(key) || full) return;
    const v = vals.get(key);
    if (inSet.has(key)) {
      if (!isNum(v)) err(`${label(key)} (${key}) is not a number, so it cannot be an input.`);
      else cells.set(key, { kind: "input", v });
      return;
    }
    const fc = graph.formulas.get(key);
    if (!fc) {
      if (v === null || v === undefined) return; // blank counts as 0 in the engine too
      if (isNum(v) || typeof v === "boolean") cells.set(key, { kind: "constant", v });
      else err(`${label(key)} (${key}) holds text or an error, which a formula here reads. Apps use numbers only.`);
      return;
    }
    if (fc.status) { err(`${key}: ${fc.reason}`); return; }
    if (graph.cycleCells?.has(key)) { err(`${key} is part of a circular reference.`); return; }
    if (fc.missingSheets?.length) { err(`${key} refers to a sheet that is not in the workbook.`); return; }
    if (cells.size >= limits.cells) { full = true; err(`The part of the sheet these outputs depend on is larger than ${limits.cells} cells. Use a Snapshot instead.`); return; }
    let used = [];
    try { used = fx.functionsIn(fc.f); } catch (e) { err(`${key} (=${fc.f.slice(0, 80)}) cannot run in an app: ${e.message}. Use a Snapshot instead.`); return; }
    for (const u of used) functions.add(u);
    cells.set(key, { kind: "formula", f: fc.f });
    for (const r of fc.refs) {
      if (!r.from) { visit(keyOf(r.sheet, r.row, r.col)); continue; }
      const n = (r.to.row - r.from.row + 1) * (r.to.col - r.from.col + 1);
      if (n > limits.rangeCells) { err(`${key} reads a range of ${n} cells, more than the ${limits.rangeCells} an app can carry. Use a Snapshot instead.`); continue; }
      for (let row = r.from.row; row <= r.to.row; row++) for (let col = r.from.col; col <= r.to.col; col++) visit(keyOf(r.sheet, row, col));
    }
  };
  if (!errors.length) {
    for (const o of outs) {
      if (!graph.formulas.has(o)) err(`${label(o)} (${o}) is typed-in data, not a formula, so it cannot be an output.`);
      else if (inSet.has(o)) err(`${o} is both an input and an output.`);
      else visit(o);
    }
    for (const i of ins) visit(i);
  }
  const reads = (fc, p) => fc.refs.some((r) => (r.from ? r.sheet === p.sheet && p.row >= r.from.row && p.row <= r.to.row && p.col >= r.from.col && p.col <= r.to.col : r.sheet === p.sheet && r.row === p.row && r.col === p.col));
  for (const i of ins) {
    if (!cells.has(i)) continue;
    const p = splitKey(i);
    if (![...cells.keys()].some((k) => graph.formulas.has(k) && reads(graph.formulas.get(k), p))) warnings.push(`${label(i)} does not change any of the chosen outputs.`);
  }
  const constants = [], formulas = [];
  for (const [cell, c] of cells) {
    if (c.kind === "constant") constants.push({ cell, value: c.v, label: labelFor(graph, cell) });
    else if (c.kind === "formula") formulas.push({ cell, f: c.f, label: labelFor(graph, cell) });
  }
  return { ok: !errors.length, errors, warnings, cells, inputs: ins, outputs: outs, functions: [...functions].sort(), constants, formulas };
}

/** Share of the slice's formulas whose recalculation at the saved inputs equals `vals` (default: the values Excel saved). null if none. */
export function sliceMatchRate(graph, slice, vals = graph.vals) {
  const model = createFx().model(slicePlain(slice));
  const out = model.calc();
  let n = 0, ok = 0;
  for (const { cell } of slice.formulas) {
    const want = vals.get(cell), got = out[cell];
    if (!isNum(want)) continue;
    n++;
    if (isNum(got) && Math.abs(got - want) <= 1e-6 * Math.max(1, Math.abs(want))) ok++;
  }
  return n ? ok / n : null;
}

function slicePlain(slice) {
  const o = {};
  for (const [k, c] of slice.cells) o[k] = c.kind === "formula" ? "=" + c.f : c.v;
  return o;
}

/** Consistent sheet aliases ("Sheet1", ...) for a slice: sheet names are file content, hidden unless the user shows them. */
export function aliasMap(slice) {
  const names = [];
  for (const k of slice.cells.keys()) { const s = splitKey(k).sheet; if (!names.includes(s)) names.push(s); }
  return new Map(names.map((s, i) => [s, `Sheet${i + 1}`]));
}
const REF_SHEET = /(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_.]*))!/g;
function aliasFormula(f, map) {
  return f.replace(REF_SHEET, (m, q, plain) => {
    const name = q !== undefined ? q.replace(/''/g, "'") : plain;
    return map.has(name) ? `${map.get(name)}!` : m;
  });
}
const aliasKey = (k, map) => { const p = splitKey(k); return map.has(p.sheet) ? keyOf(map.get(p.sheet), p.row, p.col) : k; };

// ---- snapshot grids

/** Number of points on an axis, and the shape/size of a grid. */
export const axisPoints = (a) => Math.floor((a.to - a.from) / a.step + 1e-9) + 1;
export function estimateSnapshot(axes, nOutputs) {
  const shape = axes.map(axisPoints);
  const bad = axes.find((a) => ![a.from, a.to, a.step].every(Number.isFinite) || a.step <= 0 || a.to < a.from);
  const combos = shape.reduce((x, y) => x * y, 1);
  const bytes = combos * Math.max(1, nOutputs) * 8;
  let reason = null;
  if (!axes.length) reason = "Add at least one input range.";
  else if (axes.length > APP_LIMITS.axes) reason = `At most ${APP_LIMITS.axes} inputs in a Snapshot.`;
  else if (bad) reason = "Each range needs from <= to and a step above 0.";
  else if (combos > APP_LIMITS.combos) reason = `${combos} combinations is over the limit of ${APP_LIMITS.combos}.`;
  else if (bytes > APP_LIMITS.snapshotBytes) reason = `${Math.round(bytes / 1024)} KB is over the limit of ${APP_LIMITS.snapshotBytes / 1024} KB.`;
  return { shape, combos, bytes, ok: !reason, reason };
}

/** 6 significant digits; below the canonical number floor (1e-5) a value is 0; errors and NaN are null. */
export function round6(x) {
  if (!isNum(x)) return null;
  const y = Number(x.toPrecision(6));
  return Math.abs(y) < 1e-5 ? 0 : y;
}

/** Row-major grid (last axis fastest) of `evalPoint(values) -> number[]` (one per output). Stops when `deadline()` says so. */
export function snapshotGrid(axes, nOutputs, evalPoint, deadline = () => false) {
  const est = estimateSnapshot(axes, nOutputs);
  if (!est.ok) throw new Error(est.reason);
  const values = Array.from({ length: nOutputs }, () => []);
  const pts = axes.map((a, i) => Array.from({ length: est.shape[i] }, (_, k) => round6(a.from + k * a.step) ?? 0));
  const idx = new Array(axes.length).fill(0);
  for (let c = 0; c < est.combos; c++) {
    if (deadline()) throw new Error("This grid takes too long to compute. Use fewer points.");
    const outs = evalPoint(idx.map((k, i) => pts[i][k]));
    for (let o = 0; o < nOutputs; o++) values[o].push(round6(outs[o]));
    for (let i = axes.length - 1; i >= 0; i--) { if (++idx[i] < est.shape[i]) break; idx[i] = 0; }
  }
  return { axes: axes.map((a) => ({ input: a.input, from: a.from, to: a.to, step: a.step })), shape: est.shape, values };
}

// The two functions below are embedded in the exported HTML by source text (toString): keep them self-contained.

/** Output values at the grid point nearest to `point` (one number per axis, in axis order). */
export function lookupSnapshot(snap, point) {
  var idx = 0;
  for (var i = 0; i < snap.axes.length; i++) {
    var a = snap.axes[i], n = snap.shape[i];
    var k = Math.round((point[i] - a.from) / a.step);
    if (!(k >= 0)) k = 0;
    if (k > n - 1) k = n - 1;
    idx = idx * n + k;
  }
  return snap.values.map(function (v) { return v[idx]; });
}

/** "#,##0.00" -> thousands separators and 2 decimals; a trailing % scales by 100. null / error -> "n/a". */
export function formatValue(v, fmt) {
  if (typeof v !== "number" || !isFinite(v)) return v && typeof v === "object" && typeof v.e === "string" ? v.e : "n/a";
  var f = typeof fmt === "string" ? fmt : "#,##0.00";
  var pct = /%$/.test(f);
  var dot = f.indexOf(".");
  var d = dot < 0 ? 0 : f.slice(dot + 1).replace(/[^0]/g, "").length;
  return (pct ? v * 100 : v).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d, useGrouping: f.indexOf(",") >= 0 }) + (pct ? "%" : "");
}

/** Only number formats made of # 0 , . % are carried into an app; anything else falls back to two decimals. */
export const safeFormat = (z) => (typeof z === "string" && /^[#0,.]+%?$/.test(z) && z.length <= 20 ? z : "#,##0.00");

// ---- the app_export block

const uniqueName = (base, taken, fallback) => {
  let name = slugName(base).slice(0, 40) || fallback;
  for (let k = 2; taken.has(name); k++) name = `${slugName(base).slice(0, 36) || fallback}_${k}`;
  taken.add(name);
  return name;
};

/**
 * @param {object} slice from extractSlice (ok)
 * @param {object} spec {mode, inputs:[{cell,label,min,max,step}], outputs:[{cell,label,format?}], approved:string[],
 *   shareName?:boolean, axes?:[{cell,from,to,step}] (snapshot), evalPoint?:(values:number[])=>number[] (snapshot),
 *   deadline?:()=>boolean}
 * @returns {{ok:boolean, errors:string[], appExport?:object, needsApproval?:string[]}}
 */
export function buildAppExport(slice, spec) {
  const errors = [];
  const mode = spec.mode === "snapshot" ? "snapshot" : "live";
  if (!slice.ok) return { ok: false, errors: slice.errors };
  const approved = new Set(spec.approved || []);
  // Live embeds the typed-in cells; a Snapshot grid is a function of every one of them and can reveal one (`=B7*B1` with
  // B1 swept shows B7 as the first point), so both modes need each value approved.
  {
    const need = slice.constants.filter((c) => !approved.has(c.cell)).map((c) => c.cell);
    const what = mode === "live" ? "would be embedded in the file. Approve each one." : "feed the precomputed results and a grid can reveal them. Approve each one.";
    if (need.length) return { ok: false, errors: [`${need.length} typed-in value${need.length === 1 ? "" : "s"} in the sheet ${what}`], needsApproval: need };
  }
  const map = spec.shareName ? new Map() : aliasMap(slice);
  const ak = (k) => aliasKey(k, map);
  const taken = new Set();
  const inputs = (spec.inputs || []).map((i, n) => {
    const cell = ak(i.cell);
    const def = slice.cells.get(i.cell)?.v;
    const o = { name: uniqueName(i.label || `input ${n + 1}`, taken, `in${n + 1}`), cell, label: clean(i.label, APP_LIMITS.label) || `Input ${n + 1}`, min: i.min, max: i.max, step: i.step, default: def };
    if (![o.min, o.max, o.step, o.default].every(isNum) || o.step <= 0 || o.max <= o.min) errors.push(`${o.label}: needs min < max and a step above 0.`);
    else if (o.default < o.min || o.default > o.max) errors.push(`${o.label}: the sheet's value ${o.default} is outside ${o.min} to ${o.max}.`);
    else if ((o.max - o.min) / o.step > APP_LIMITS.sliderSteps) errors.push(`${o.label}: too many steps between min and max.`);
    return o;
  });
  const outputs = (spec.outputs || []).map((x, n) => ({ name: uniqueName(x.label || `output ${n + 1}`, taken, `out${n + 1}`), cell: ak(x.cell), label: clean(x.label, APP_LIMITS.label) || `Output ${n + 1}`, format: safeFormat(x.format) }));
  if (errors.length) return { ok: false, errors };
  const appExport = { mode, inputs, outputs };
  if (mode === "live") {
    const cells = {};
    for (const [k, c] of slice.cells) cells[ak(k)] = c.kind === "formula" ? "=" + aliasFormula(c.f, map) : c.v;
    appExport.live = { engine: APP_LIMITS.engine, cells, functions: slice.functions };
  } else {
    const axes = (spec.axes || []).map((a) => ({ input: inputs.find((i) => i.cell === ak(a.cell))?.name, from: a.from, to: a.to, step: a.step }));
    if (axes.some((a) => !a.input)) return { ok: false, errors: ["A Snapshot range names a cell that is not an input."] };
    const est = estimateSnapshot(axes, outputs.length);
    if (!est.ok) return { ok: false, errors: [est.reason] };
    try { appExport.snapshot = snapshotGrid(axes, outputs.length, (vals) => spec.evalPoint(vals), spec.deadline); } catch (e) { return { ok: false, errors: [e.message] }; }
    // sliders of a Snapshot only run over the grid
    for (const i of inputs) { const a = appExport.snapshot.axes.find((x) => x.input === i.name); if (a) { i.min = a.from; i.max = a.to; i.step = a.step; i.default = Math.min(a.to, Math.max(a.from, i.default)); } }
    appExport.inputs = inputs.filter((i) => appExport.snapshot.axes.some((x) => x.input === i.name));
  }
  return { ok: true, errors: [], appExport };
}

/** The unsigned envelope for an app (the share flow signs it). */
export function buildAppEnvelope({ title, description = "", appExport, matchRate = null, notes = [], app = { build: "dev", web: "pocagi" }, createdAt, preview = {} }) {
  const cap = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
  const t = clean(title, LIMITS.question) || "Calculator";
  const modeText = appExport.mode === "live" ? "Recalculates in your browser when you change an input." : "Shows precomputed results: it picks the nearest precomputed value.";
  const envelope = {
    schema: SCHEMA,
    createdAt: createdAt || new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    app,
    question: t,
    summary: cap(clean(description, 500) ? `${clean(description, 500)}\n${modeText}` : modeText, LIMITS.summary),
    nodes: [{ type: "heading", md: t }, { type: "text", md: cap(clean(description, 500) || modeText, LIMITS.cell) }],
    citations: [],
    whatif: null,
    matchRate,
    notes: notes.slice(0, LIMITS.notes).map((n) => cap(clean(n, 300), LIMITS.note)),
    app_export: appExport,
  };
  const errors = [];
  const v = validateShare(envelope, { requireSig: false });
  if (!v.ok) errors.push(...v.errors);
  let raw = "";
  try { raw = canon(envelope); } catch (e) { errors.push(e.message); }
  const jsonBytes = new TextEncoder().encode(raw).length + 230;
  if (jsonBytes > LIMITS.jsonBytes + (appExport.mode === "snapshot" ? LIMITS.snapshotBytes : 0)) errors.push(`The app is ${jsonBytes} bytes, over the cap.`);
  return { ok: !errors.length, errors, envelope, jsonBytes, raw, preview };
}

const hasWord = (text, word) => new RegExp(`(?<![A-Za-z0-9])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9])`).test(text);

/**
 * Anything in the block that came from a workbook cell outside the slice. `slice` is the original (unaliased)
 * extractSlice result; `workbook` the parsed workbook. Returns a list of findings.
 */
export function leakScanApp(appExport, workbook, slice, { shareName = false, labels = [] } = {}) {
  const findings = [];
  const allowedNums = new Set(), allowedStr = new Set(labels);
  for (const c of slice.cells.values()) if (c.kind !== "formula" && isNum(c.v)) allowedNums.add(c.v);
  for (const i of appExport.inputs || []) for (const k of ["min", "max", "step", "default"]) if (isNum(i[k])) allowedNums.add(i[k]);
  const strs = [], nums = [];
  (function walk(v, path) {
    if (typeof v === "string") strs.push([path, v]);
    else if (isNum(v)) nums.push([path, v]);
    else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, `${path}.${k}`);
  })(appExport, "app_export");
  const inSlice = new Set([...slice.cells.keys()].map((k) => { const p = splitKey(k); return `${p.sheet}\u0000${p.row}\u0000${p.col}`; }));
  for (const s of workbook?.sheets || []) {
    if (!shareName && s.name.length > 3) for (const [path, v] of strs) if (hasWord(v, s.name) && !allowedStr.has(v)) findings.push({ path, value: s.name });
    for (const c of s.cells || []) {
      const m = /^([A-Z]+)(\d+)$/.exec(c.a);
      if (!m || inSlice.has(`${s.name}\u0000${m[2]}\u0000${colNum(m[1])}`)) continue;
      if (c.t === "string" && typeof c.v === "string" && c.v.length > 3) for (const [path, v] of strs) if (hasWord(v, c.v) && !allowedStr.has(v)) findings.push({ path, value: c.v });
      if (c.t === "number" && isNum(c.v) && Math.abs(c.v) >= 1000 && !allowedNums.has(c.v)) {
        for (const [path, n] of nums) if (n === c.v && !/\.(values|shape)\[/.test(path) && !path.includes(".snapshot.")) findings.push({ path, value: c.v });
        for (const [path, v] of strs) if (path.includes(".live.cells") && new RegExp(`(?<![0-9.])${String(c.v).replace(".", "\\.")}(?![0-9])`).test(v)) findings.push({ path, value: c.v });
      }
    }
  }
  return findings;
}

/** Bytes a Live app's HTML adds: the evaluator plus the viewer, used for the size line of the dialog. */
export const FX_SOURCE_BYTES = () => createFx.toString().length;
