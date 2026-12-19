// Evaluation on top of the dependency graph: recalc, whatIf, explain, matchReport.
import { FormulaParser, FormulaError, functionTable } from "./functions.js";
import { cellKey, parseKey, normKey, resolveName, topoOrder, directUsers } from "./graph.js";
import { colLetters } from "../model/types.js";

/** Marker for cells in (or downstream of) a circular reference. */
export const CYCLE = Object.freeze({ error: "#CYCLE!", cycle: true });

const isErr = (v) => v instanceof FormulaError || v === CYCLE;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/**
 * CPU guard (security review lane M). A hostile or merely huge workbook must not be able to pin the worker:
 *  - one range may cover at most `maxRangeCells` cells (a sparse sheet with cells at A1 and ZZ50000 has a
 *    70-million-cell bounding box);
 *  - one recalculation may read at most `maxReads` cells in total and run for at most `maxMs`.
 * Past a limit the remaining formulas keep their cached values and are reported as stale.
 */
export const RECALC_BUDGET = { maxRangeCells: 1_000_000, maxReads: 20_000_000, maxMs: 8000 };
const BUDGET_REASON = "recalculation budget exceeded (range or workbook too large); cached value kept";
const BUDGET = Object.freeze({ budget: true });
class BudgetError extends Error {}
const newBudget = (over = {}) => ({ ...RECALC_BUDGET, ...over, reads: 0, t0: now(), exceeded: false, stop: false });
const overTime = (b) => b.stop || (now() - b.t0 > b.maxMs && (b.stop = b.exceeded = true));

/** Engine value -> contract-like `{t, v}` (errors as text, empty as null). */
export function publicValue(v) {
  if (v === null || v === undefined) return { t: "empty", v: null };
  if (isErr(v)) return { t: "error", v: v.error };
  if (typeof v === "number") return Number.isFinite(v) ? { t: "number", v } : { t: "error", v: "#NUM!" };
  if (typeof v === "boolean") return { t: "boolean", v };
  return { t: "string", v: String(v) };
}

// ---- evaluation -------------------------------------------------------------

function makeParser(graph, vals, bounds, budget) {
  const { functions } = functionTable();
  const cell = (sheet, row, col) => {
    const v = vals.get(cellKey(sheet, row, col));
    return v === undefined ? null : v === CYCLE ? FormulaError.REF : v;
  };
  return new FormulaParser({
    functions,
    onCell: (ref) => (bounds.has(ref.sheet) ? cell(ref.sheet, ref.row, ref.col) : FormulaError.REF),
    onRange: (ref) => {
      const b = bounds.get(ref.sheet);
      if (!b) return [[FormulaError.REF]];
      const r2 = Math.min(ref.to.row, b.maxRow);
      const c2 = Math.min(ref.to.col, b.maxCol);
      const area = Math.max(0, r2 - ref.from.row + 1) * Math.max(0, c2 - ref.from.col + 1);
      if (area > budget.maxRangeCells) {
        budget.hit = budget.exceeded = true; // this formula keeps its cached value; the others still run
        throw new BudgetError("range too large");
      }
      if ((budget.reads += area) > budget.maxReads) {
        budget.hit = budget.exceeded = budget.stop = true;
        throw new BudgetError("too many cells read");
      }
      const out = [];
      for (let r = ref.from.row; r <= r2; r++) {
        const row = [];
        for (let c = ref.from.col; c <= c2; c++) row.push(cell(ref.sheet, r, c));
        out.push(row);
      }
      return out.length && out[0].length ? out : [[null]];
    },
    onVariable: (name, sheet) => {
      const nm = resolveName(graph, name, sheet);
      return nm && !nm.opaque ? nm.ref : null;
    },
  });
}

/** Evaluate one formula cell. Returns an engine value. */
function evaluate(parser, fc, budget) {
  budget.hit = false;
  try {
    let r = parser.parse(fc.f, { sheet: fc.sheet, row: fc.row, col: fc.col });
    if (budget.hit) return BUDGET; // the parser may swallow our BudgetError and return #VALUE!
    if (Array.isArray(r)) r = r[0]?.[0];
    if (r === undefined) return null;
    if (typeof r === "number" && !Number.isFinite(r)) return FormulaError.NUM;
    if (r !== null && typeof r === "object" && !isErr(r)) return FormulaError.VALUE;
    return r;
  } catch (e) {
    if (budget.hit || e instanceof BudgetError) return BUDGET;
    if (e instanceof FormulaError) return e;
    return FormulaError.VALUE;
  }
}

/** Evaluate `order` into `vals`. Unsupported/volatile cells keep their cached value. Returns {recomputed, kept}. */
function run(graph, vals, order, parser, budget) {
  let recomputed = 0;
  const kept = [];
  for (const k of order) {
    const fc = graph.formulas.get(k);
    if (fc.status) {
      kept.push(fc);
      continue;
    }
    if (overTime(budget)) { kept.push({ key: k, reason: BUDGET_REASON }); continue; }
    const r = evaluate(parser, fc, budget);
    if (r === BUDGET) { kept.push({ key: k, reason: BUDGET_REASON }); continue; }
    vals.set(k, r);
    recomputed++;
  }
  return { recomputed, kept };
}

/**
 * Full recalculation in topological order, starting from the cached values.
 * Cells that use unsupported/volatile functions keep their cached value; cells in a cycle become "#CYCLE!".
 * @returns {{values: Object<string,{t:string,v:any}>, recomputed: number, stale: {cell:string, reason:string}[], cycles: string[], ms: number}}
 */
export function recalc(graph, opts = {}) {
  const t0 = now();
  const budget = newBudget(opts.budget);
  const vals = new Map(graph.vals);
  for (const k of graph.cycleCells) vals.set(k, CYCLE);
  const { recomputed, kept } = run(graph, vals, graph.order, makeParser(graph, vals, graph.bounds, budget), budget);
  const values = {};
  for (const k of graph.formulas.keys()) values[k] = publicValue(vals.get(k));
  const out = {
    values,
    recomputed,
    stale: kept.map((fc) => ({ cell: fc.key, reason: fc.reason })),
    cycles: [...graph.cycleCells],
    ms: now() - t0,
  };
  if (budget.exceeded) out.budgetExceeded = true;
  Object.defineProperty(out, "_vals", { value: vals }); // internal, not enumerable
  return out;
}

// ---- comparison -------------------------------------------------------------

/** Excel-style equality: numbers within 1e-9 relative, strings exact, "" equals empty, errors by type. */
export function sameValue(a, b) {
  const ea = isErr(a);
  const eb = isErr(b);
  if (ea || eb) return ea && eb && a.error === b.error;
  if (a === null || a === undefined) return b === null || b === undefined || b === "";
  if (b === null || b === undefined) return a === "";
  if (typeof a === "number" && typeof b === "number") {
    if (a === b) return true;
    const d = Math.abs(a - b);
    return d <= 1e-9 * Math.max(Math.abs(a), Math.abs(b)) || d < 1e-12;
  }
  return typeof a === typeof b && a === b;
}

const show = (v) => (isErr(v) ? v.error : v === null || v === undefined ? "(empty)" : v);

/**
 * Recalculate the unchanged workbook and compare with the values Excel saved.
 * Mismatch `class`: "locale-grouping" (TEXT digit grouping, depends on the machine that saved the file),
 * "cycle" (circular reference; Excel saves its own placeholder), or "value".
 */
export function matchReport(graph) {
  const t0 = now();
  const res = recalc(graph);
  const vals = res._vals;
  const mismatches = [];
  const unsupported = [];
  const volatile = [];
  let match = 0;
  for (const fc of graph.formulas.values()) {
    if (fc.status === "unsupported") { unsupported.push({ cell: fc.key, f: fc.f, reason: fc.reason }); continue; }
    if (fc.status === "volatile") { volatile.push({ cell: fc.key, f: fc.f, reason: fc.reason }); continue; }
    const expected = graph.vals.get(fc.key);
    const actual = vals.get(fc.key);
    if (sameValue(expected, actual)) { match++; continue; }
    let cls = "value";
    if (actual === CYCLE) cls = "cycle";
    else if (typeof expected === "string" && typeof actual === "string" && /\bTEXT\s*\(/i.test(fc.f) && expected.replace(/,/g, "") === actual.replace(/,/g, "")) cls = "locale-grouping";
    mismatches.push({ cell: fc.key, f: fc.f, expected: show(expected), actual: show(actual), class: cls });
  }
  const total = graph.formulas.size;
  return {
    total,
    match,
    mismatch: mismatches.length,
    unsupported: unsupported.length,
    volatile: volatile.length,
    matchRate: total ? match / total : 1,
    mismatches,
    unsupportedCells: unsupported,
    volatileCells: volatile,
    budgetExceeded: !!res.budgetExceeded,
    ms: now() - t0,
  };
}

// ---- what-if ----------------------------------------------------------------

/**
 * Apply edits to a copy, recalculate only the downstream cells, and report.
 * Never mutates the graph.
 * @param {*} graph
 * @param {{set?: Object<string, number|string|boolean|null>, watch?: string[], top?: number}} opts
 */
export function whatIf(graph, opts = {}) {
  const t0 = now();
  const budget = newBudget(opts.budget);
  const { set = {}, watch = [], top = 10 } = opts;
  const rejected = [];
  const edits = new Map();
  const bounds = new Map(graph.bounds);
  for (const [k, v] of Object.entries(set)) {
    const key = normKey(graph, k);
    if (!key) { rejected.push({ cell: k, reason: "unknown sheet or bad address" }); continue; }
    if (v !== null && !["number", "string", "boolean"].includes(typeof v)) { rejected.push({ cell: k, reason: "value must be a number, string, boolean or null" }); continue; }
    edits.set(key, v);
    const p = parseKey(key);
    const b = bounds.get(p.sheet);
    if (p.row > b.maxRow || p.col > b.maxCol) bounds.set(p.sheet, { maxRow: Math.max(b.maxRow, p.row), maxCol: Math.max(b.maxCol, p.col) });
  }
  const watchKeys = [];
  for (const w of watch) {
    const key = normKey(graph, w);
    if (key) watchKeys.push(key);
    else rejected.push({ cell: w, reason: "unknown sheet or bad address" });
  }

  const before = {};
  for (const k of watchKeys) before[k] = publicValue(graph.vals.get(k));

  const vals = new Map(graph.vals);
  const frozen = new Set();
  for (const [k, v] of edits) {
    vals.set(k, v);
    if (graph.formulas.has(k)) frozen.add(k);
  }

  // dirty = everything downstream of an edited cell
  const dirty = new Set();
  const stack = [];
  const seed = (k) => {
    if (!dirty.has(k) && !frozen.has(k)) { dirty.add(k); stack.push(k); }
  };
  for (const k of edits.keys()) for (const u of directUsers(graph, k)) seed(u);
  while (stack.length) for (const d of graph.rdeps.get(stack.pop()) || []) seed(d);

  const { order: acyclic, cyclic: leftover } = topoOrder(graph, dirty, frozen);
  // cells downstream of an existing cycle are cyclic even when the cycle itself is not dirty
  const cyclic = [...leftover];
  const order = [];
  for (const k of acyclic) (graph.cycleCells.has(k) ? cyclic : order).push(k);
  for (const k of cyclic) vals.set(k, CYCLE);
  const parser = makeParser(graph, vals, bounds, budget);
  const staleSet = new Set();
  const cannot = [];
  let recomputed = 0;
  for (const k of cyclic) cannot.push({ cell: k, kind: "cycle", reason: "in or downstream of a circular reference" });
  for (const k of order) {
    const fc = graph.formulas.get(k);
    if (fc.status) {
      staleSet.add(k);
      cannot.push({ cell: k, kind: fc.status, reason: fc.reason });
      continue;
    }
    if (overTime(budget)) {
      staleSet.add(k);
      cannot.push({ cell: k, kind: "budget", reason: BUDGET_REASON });
      continue;
    }
    let src = null;
    for (const p of fc.precedents) if (staleSet.has(p)) { src = p; break; }
    if (src) {
      staleSet.add(k);
      cannot.push({ cell: k, kind: "stale-input", reason: `recalculated from a stale value of ${src}` });
    }
    const ev = evaluate(parser, fc, budget);
    if (ev === BUDGET) {
      staleSet.add(k);
      cannot.push({ cell: k, kind: "budget", reason: BUDGET_REASON });
      continue;
    }
    vals.set(k, ev);
    recomputed++;
  }
  if (edits.size) {
    for (const fc of graph.formulas.values()) {
      if (fc.status === "unsupported" && /hides its dependencies/.test(fc.reason) && !dirty.has(fc.key)) {
        cannot.push({ cell: fc.key, kind: "hidden-dependencies", reason: `${fc.reason}; may depend on the edited cells, cached value kept` });
      }
    }
  }

  const changed = [];
  for (const k of order) {
    const a = graph.vals.get(k);
    const b = vals.get(k);
    if (sameValue(a, b)) continue;
    const num = typeof a === "number" && typeof b === "number";
    changed.push({ cell: k, before: publicValue(a), after: publicValue(b), delta: num ? b - a : null });
  }
  for (const k of cyclic) {
    if (!sameValue(graph.vals.get(k), CYCLE)) changed.push({ cell: k, before: publicValue(graph.vals.get(k)), after: publicValue(CYCLE), delta: null });
  }
  changed.sort((x, y) => {
    if (x.delta !== null && y.delta !== null) return Math.abs(y.delta) - Math.abs(x.delta);
    if (x.delta !== null) return -1;
    if (y.delta !== null) return 1;
    return x.cell < y.cell ? -1 : 1;
  });

  const after = {};
  for (const k of watchKeys) after[k] = publicValue(vals.get(k));
  const out = {
    before,
    after,
    topChanged: changed.slice(0, top),
    changedCount: changed.length,
    cannotRecalc: cannot,
    recomputed,
    dirtyCount: dirty.size,
    rejected,
    ms: now() - t0,
  };
  Object.defineProperty(out, "_vals", { value: vals });
  return out;
}

// ---- explain ----------------------------------------------------------------

const rangeText = (r) => `${r.sheet}!${colLetters(r.from.col)}${r.from.row}:${colLetters(r.to.col)}${r.to.row}`;

function formulaKeysInRange(graph, r, limit) {
  const out = [];
  let more = 0;
  for (const fc of graph.formulas.values()) {
    if (fc.sheet === r.sheet && fc.row >= r.from.row && fc.row <= r.to.row && fc.col >= r.from.col && fc.col <= r.to.col) {
      if (out.length < limit) out.push(fc.key);
      else more++;
    }
  }
  return { out, more };
}

/**
 * "How is this calculated": the formula, its direct precedents with values, and a bounded precedent tree.
 * @param {*} graph
 * @param {string} key e.g. "Summary!C7"
 * @param {{depth?: number, maxNodes?: number, values?: Map}} [opts]
 */
export function explain(graph, key, opts = {}) {
  const { depth = 3, maxNodes = 40, rangeSample = 5 } = opts;
  const k = normKey(graph, key);
  if (!k) return { error: `unknown cell ${key}` };
  const vals = graph.vals;
  const describe = (fc) => {
    const out = [];
    for (const r of fc.refs) {
      if (r.from) {
        const cells = [];
        let count = 0;
        let nonEmpty = 0;
        for (let row = r.from.row; row <= r.to.row; row++) {
          for (let col = r.from.col; col <= r.to.col; col++) {
            count++;
            const v = vals.get(cellKey(r.sheet, row, col));
            if (v !== undefined && v !== null) {
              nonEmpty++;
              if (cells.length < rangeSample) cells.push({ cell: cellKey(r.sheet, row, col), value: publicValue(v) });
            }
          }
        }
        out.push({ kind: "range", ref: rangeText(r), count, nonEmpty, sample: cells });
      } else {
        const ck = cellKey(r.sheet, r.row, r.col);
        const p = graph.formulas.get(ck);
        out.push({ kind: "cell", ref: ck, value: publicValue(vals.get(ck)), ...(p ? { formula: p.f } : {}) });
      }
    }
    return out;
  };

  let budget = maxNodes;
  const build = (ck, level, path) => {
    const fc = graph.formulas.get(ck);
    const node = { cell: ck, value: publicValue(vals.get(ck)) };
    budget--;
    if (!fc) return node;
    node.formula = fc.f;
    if (fc.status) node.status = fc.status;
    if (level >= depth) { if (fc.refs.length) node.truncated = true; return node; }
    node.children = [];
    let omitted = 0;
    for (const r of fc.refs) {
      let targets;
      if (r.from) {
        const { out, more } = formulaKeysInRange(graph, r, rangeSample);
        targets = out;
        omitted += more;
      } else targets = [cellKey(r.sheet, r.row, r.col)];
      for (const t of targets) {
        if (path.has(t)) { node.children.push({ cell: t, cycle: true }); continue; }
        if (budget <= 0) { omitted++; continue; }
        path.add(t);
        node.children.push(build(t, level + 1, path));
        path.delete(t);
      }
    }
    if (omitted) { node.truncated = true; node.omitted = omitted; }
    return node;
  };

  const fc = graph.formulas.get(k);
  const res = { cell: k, value: publicValue(vals.get(k)) };
  if (!fc) return { ...res, formula: null, precedents: [], tree: { ...res }, note: "constant (not a formula)" };
  return {
    ...res,
    formula: fc.f,
    status: fc.status,
    reason: fc.reason,
    names: fc.names,
    precedents: describe(fc),
    tree: build(k, 0, new Set([k])),
  };
}

/**
 * Files written by tools other than Excel often have formulas without cached values. Fill those from a
 * full recalculation so that `before` values and partial recalculation start from a consistent state.
 * Called by `buildGraph`; sets `graph.filled` to the number of cells filled.
 */
export function fillMissingCache(graph) {
  const missing = [];
  for (const fc of graph.formulas.values()) {
    if (!fc.status && graph.raw.get(fc.key).t === "empty" && (graph.vals.get(fc.key) ?? null) === null) missing.push(fc.key);
  }
  graph.filled = missing.length;
  if (!missing.length) return graph;
  const r = recalc(graph);
  for (const k of missing) graph.vals.set(k, r._vals.get(k));
  return graph;
}
