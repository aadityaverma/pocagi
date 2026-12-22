// Spreadsheet audit (lane A1). Pure: `audit(graph, workbook) -> Finding[]`, no worker, no DOM.
//
// Finding = {check, severity: "info"|"warning"|"error", sheet, cells: string[] (A1, capped), message, evidence}
//   check: "circular" | "external-link" | "ref-error" | "hard-coded" | "pattern-break" | "total-range" | "hidden" | "truncated"
//
// Precision matters more than recall: every rule below prefers staying silent to a doubtful flag.
// Work is bounded (`maxFormulas`, `maxMs`); when a bound is hit an info finding says "audit truncated".
import { colLetters } from "../model/types.js";
import { cellKey } from "./graph.js";

export const CHECKS = ["circular", "external-link", "ref-error", "hard-coded", "pattern-break", "total-range", "hidden"];

const DEFAULTS = { maxFormulas: 60000, maxMs: 5000, maxCells: 50, maxFindingsPerCheck: 60 };
const SEV = { error: 0, warning: 1, info: 2 };

// ---- tokenizer ---------------------------------------------------------------------------------------------
// Tokens: {t, s, ...}. t: str | num | ref | func | name | op | err | ext | open | close | comma
// ref: {row, col, rowAbs, colAbs, sheet}. num: {v, pct}. Strings, cell refs and function names never become numbers.

const RE_NUM = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const RE_CELL = /(\$?)([A-Za-z]{1,3})(\$?)(\d+)(?![A-Za-z0-9_.(!])/y;
const RE_IDENT = /[A-Za-z_\\][A-Za-z0-9_.\\]*/y;
const RE_ERR = /#(?:REF!|N\/A|DIV\/0!|VALUE!|NAME\?|NUM!|NULL!)/iy;

function colNum(letters) {
  let n = 0;
  for (const ch of letters.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n;
}

export function tokenize(f) {
  const toks = [];
  const n = f.length;
  let i = 0;
  let pendingSheet = null;
  while (i < n) {
    const ch = f[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { i++; continue; }
    if (ch === '"') {
      let j = i + 1;
      for (; j < n; j++) {
        if (f[j] === '"') { if (f[j + 1] === '"') { j++; continue; } break; }
      }
      toks.push({ t: "str", s: f.slice(i, j + 1) });
      i = j + 1;
      continue;
    }
    if (ch === "'") {
      let j = i + 1;
      for (; j < n; j++) {
        if (f[j] === "'") { if (f[j + 1] === "'") { j++; continue; } break; }
      }
      const name = f.slice(i + 1, j).replace(/''/g, "'");
      i = j + 1;
      if (f[i] === "!") { i++; pendingSheet = name; } else toks.push({ t: "name", s: name });
      continue;
    }
    if (ch === "[") {
      const j = f.indexOf("]", i);
      const end = j < 0 ? n : j + 1;
      toks.push({ t: "ext", s: f.slice(i, end) });
      i = end;
      continue;
    }
    if (ch === "#") {
      RE_ERR.lastIndex = i;
      const m = RE_ERR.exec(f);
      if (m) { toks.push({ t: "err", s: m[0].toUpperCase() }); i += m[0].length; continue; }
      toks.push({ t: "op", s: ch });
      i++;
      continue;
    }
    if (ch === "(") { toks.push({ t: "open", s: ch }); i++; continue; }
    if (ch === ")") { toks.push({ t: "close", s: ch }); i++; continue; }
    if (ch === "," || ch === ";") { toks.push({ t: "comma", s: "," }); i++; continue; }
    if ((ch >= "0" && ch <= "9") || (ch === "." && f[i + 1] >= "0" && f[i + 1] <= "9")) {
      RE_NUM.lastIndex = i;
      const m = RE_NUM.exec(f);
      let v = Number(m[0]);
      i += m[0].length;
      let pct = false;
      if (f[i] === "%") { pct = true; v /= 100; i++; }
      toks.push({ t: "num", s: m[0] + (pct ? "%" : ""), v, pct });
      continue;
    }
    RE_CELL.lastIndex = i;
    let m = RE_CELL.exec(f);
    if (m) {
      const row = Number(m[4]);
      if (row >= 1 && row <= 1048576) {
        toks.push({ t: "ref", s: m[0], row, col: colNum(m[2]), colAbs: !!m[1], rowAbs: !!m[3], sheet: pendingSheet });
        pendingSheet = null;
        i += m[0].length;
        continue;
      }
    }
    if (ch === "$") { toks.push({ t: "op", s: ch }); i++; continue; }
    RE_IDENT.lastIndex = i;
    m = RE_IDENT.exec(f);
    if (m) {
      const id = m[0];
      i += id.length;
      if (f[i] === "!") { pendingSheet = id; i++; continue; }
      let k = i;
      while (f[k] === " ") k++;
      toks.push({ t: f[k] === "(" ? "func" : "name", s: id });
      continue;
    }
    toks.push({ t: "op", s: ch });
    i++;
  }
  // 5:5 style row ranges are integers around ":" - not constants
  for (let k = 1; k + 1 < toks.length; k++) {
    const a = toks[k - 1], b = toks[k], c = toks[k + 1];
    if (a.t === "num" && b.s === ":" && c.t === "num" && Number.isInteger(a.v) && Number.isInteger(c.v) && !a.pct && !c.pct) {
      a.t = "name"; c.t = "name";
    }
  }
  // a sheet prefix that never met a ref ("Sheet!A:A", "Gone!Name")
  return toks;
}

// ---- helpers over tokens --------------------------------------------------------------------------------------

/** Relative (R1C1-style) form of a formula placed at (row, col): copying the formula elsewhere keeps this string. */
export function relativeForm(toks, row, col) {
  const out = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.t === "ref") {
      const r = t.rowAbs ? `R${t.row}` : `R[${t.row - row}]`;
      const c = t.colAbs ? `C${t.col}` : `C[${t.col - col}]`;
      out.push((t.sheet ? `${t.sheet}!` : "") + r + c);
    } else if (t.t === "func" || t.t === "name") out.push(t.s.toUpperCase());
    else out.push(t.s);
  }
  return out.join(" ");
}

const AGGREGATES = new Set(["SUM", "SUBTOTAL", "AVERAGE", "AVERAGEIF", "AVERAGEIFS", "COUNT", "COUNTA", "COUNTIF", "COUNTIFS", "MAX", "MIN", "SUMIF", "SUMIFS", "SUMPRODUCT", "MEDIAN", "PRODUCT"]);

function hasRange(toks) {
  for (let k = 1; k + 1 < toks.length; k++) if (toks[k].s === ":" && toks[k - 1].t === "ref" && toks[k + 1].t === "ref") return true;
  return false;
}
const isAggregateFormula = (toks) => hasRange(toks) && toks.some((t) => t.t === "func" && AGGREGATES.has(t.s.toUpperCase()));

/** Parse the arguments of every SUM(...) call into column/row/2-D ranges on a known sheet. */
function sumRanges(toks, ownSheet, sheetOf) {
  const out = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.t !== "func" || t.s.toUpperCase() !== "SUM" || toks[k + 1]?.t !== "open") continue;
    let depth = 0;
    let argStart = k + 2;
    const args = [];
    for (let j = k + 1; j < toks.length; j++) {
      const x = toks[j];
      if (x.t === "open") depth++;
      else if (x.t === "close") {
        depth--;
        if (depth === 0) { args.push(toks.slice(argStart, j)); break; }
      } else if (x.t === "comma" && depth === 1) { args.push(toks.slice(argStart, j)); argStart = j + 1; }
    }
    const call = { ranges: [], simple: true };
    for (const a of args) {
      if (a.length === 3 && a[0].t === "ref" && a[1].s === ":" && a[2].t === "ref") {
        const sheet = sheetOf(a[0].sheet ?? ownSheet);
        if (!sheet || (a[2].sheet && sheetOf(a[2].sheet) !== sheet)) { call.simple = false; continue; }
        call.ranges.push({
          sheet,
          r1: Math.min(a[0].row, a[2].row), r2: Math.max(a[0].row, a[2].row),
          c1: Math.min(a[0].col, a[2].col), c2: Math.max(a[0].col, a[2].col),
        });
      } else call.simple = false;
    }
    if (call.ranges.length) out.push(call);
  }
  return out;
}

const a1 = (row, col) => `${colLetters(col)}${row}`;
const byPos = (x, y) => x.row - y.row || x.col - y.col;

function fmtNum(v) {
  return Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(10)));
}

// ---- strongly connected components (circular references) --------------------------------------------------------

function cycleCore(graph) {
  const nodes = [...graph.cycleCells];
  const set = graph.cycleCells;
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const core = new Set();
  let counter = 0;
  for (const root of nodes) {
    if (index.has(root)) continue;
    const work = [{ v: root, it: null }];
    while (work.length) {
      const fr = work[work.length - 1];
      const v = fr.v;
      if (!fr.it) {
        index.set(v, counter);
        low.set(v, counter);
        counter++;
        stack.push(v);
        onStack.add(v);
        fr.it = graph.formulas.get(v).precedents[Symbol.iterator]();
        fr.self = false;
      }
      let advanced = false;
      for (let nx = fr.it.next(); !nx.done; nx = fr.it.next()) {
        const w = nx.value;
        if (!set.has(w)) continue;
        if (w === v) fr.self = true;
        if (!index.has(w)) { work.push({ v: w, it: null }); advanced = true; break; }
        if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
      }
      if (advanced) continue;
      work.pop();
      if (work.length) {
        const p = work[work.length - 1].v;
        low.set(p, Math.min(low.get(p), low.get(v)));
      }
      if (low.get(v) === index.get(v)) {
        const comp = [];
        let w;
        do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
        if (comp.length > 1 || fr.self) for (const c of comp) core.add(c);
      }
    }
  }
  return core;
}

// ---- the audit ----------------------------------------------------------------------------------------------------

/**
 * @param {Object} graph    from buildGraph (formula/index.js or graph.js)
 * @param {Object} workbook the contract Workbook the graph was built from
 * @param {{maxFormulas?:number, maxMs?:number, maxCells?:number}} [opts]
 * @returns {{check:string, severity:"info"|"warning"|"error", sheet:string, cells:string[], message:string, evidence:Object}[]}
 */
export function audit(graph, workbook, opts = {}) {
  const o = { ...DEFAULTS, ...opts };
  const started = Date.now();
  const findings = [];
  const truncated = [];
  const overBudget = () => Date.now() - started > o.maxMs;
  const sheetByLower = new Map(graph.sheetNames.map((s) => [s.toLowerCase(), s]));
  const sheetOf = (name) => (name == null ? null : graph.sheetNames.includes(name) ? name : sheetByLower.get(String(name).toLowerCase()) ?? null);
  const sheetDef = new Map((workbook?.sheets || []).map((s) => [s.name, s]));

  const add = (check, severity, sheet, cellObjs, message, evidence = {}) => {
    const sorted = [...cellObjs].sort(byPos);
    const refs = sorted.slice(0, o.maxCells).map((c) => a1(c.row, c.col));
    const ev = { ...evidence, totalCells: sorted.length };
    if (sorted.length > refs.length) ev.truncatedCells = true;
    findings.push({ check, severity, sheet, cells: refs, message, evidence: ev });
  };
  const posOf = (fc) => ({ row: fc.row, col: fc.col });
  const bySheet = (list) => {
    const m = new Map();
    for (const x of list) {
      let a = m.get(x.sheet);
      if (!a) m.set(x.sheet, (a = []));
      a.push(x);
    }
    return m;
  };
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  // ---- 1. circular references
  if (graph.cycleCells.size) {
    const core = cycleCore(graph);
    const on = [], down = [];
    for (const k of graph.cycleCells) {
      const fc = graph.formulas.get(k);
      (core.has(k) ? on : down).push(fc);
    }
    for (const [sheet, list] of bySheet(on)) {
      add("circular", "error", sheet, list.map(posOf),
        `${plural(list.length, "cell is", "cells are")} part of a circular reference: each one depends on itself through the others, so Excel cannot work out a single answer.`,
        { onCycle: true });
    }
    for (const [sheet, list] of bySheet(down)) {
      add("circular", "warning", sheet, list.map(posOf),
        `${plural(list.length, "cell depends", "cells depend")} on a circular reference but ${list.length === 1 ? "is" : "are"} not part of the loop; ${list.length === 1 ? "its" : "their"} values are unreliable until the loop is fixed.`,
        { onCycle: false });
    }
  }

  // ---- tokenize (bounded)
  const all = [...graph.formulas.values()];
  const subset = all.length > o.maxFormulas ? all.slice(0, o.maxFormulas) : all;
  if (subset.length < all.length) truncated.push(`only the first ${subset.length.toLocaleString("en")} of ${all.length.toLocaleString("en")} formulas were checked for constants, patterns and totals`);
  const info = new Map(); // key -> {fc, toks, form}
  for (const fc of subset) {
    if (overBudget()) { truncated.push("time limit reached while reading formulas"); break; }
    let toks;
    try { toks = tokenize(fc.f); } catch { continue; }
    info.set(fc.key, { fc, toks, form: relativeForm(toks, fc.row, fc.col) });
  }

  // ---- 2. external links
  {
    const links = new Map((workbook?.externalLinks || []).map((l) => [Number(l.index), l.target]));
    const hits = [];
    for (const { fc, toks } of info.values()) {
      const ids = [];
      for (const t of toks) {
        if (t.t === "ext") ids.push(/^\[(\d+)\]$/.test(t.s) ? Number(t.s.slice(1, -1)) : t.s.slice(1, -1));
        else if (t.t === "ref" && t.sheet && t.sheet.includes("[")) {
          const m = /\[([^\]]*)\]/.exec(t.sheet);
          if (m) ids.push(/^\d+$/.test(m[1]) ? Number(m[1]) : m[1]);
        }
      }
      if (ids.length) hits.push({ ...posOf(fc), sheet: fc.sheet, ids });
    }
    for (const [sheet, list] of bySheet(hits)) {
      const targets = {};
      const unknown = new Set();
      for (const h of list) for (const id of h.ids) {
        if (typeof id === "number") {
          if (links.has(id)) targets[`[${id}]`] = links.get(id); else unknown.add(`[${id}]`);
        } else targets[id] = id;
      }
      const named = Object.values(targets);
      add("external-link", "warning", sheet, list,
        `${plural(list.length, "cell reads", "cells read")} from another workbook${named.length ? ` (${[...new Set(named)].slice(0, 3).join(", ")})` : ""}. Those values are only as fresh as the last time the link was updated, and they cannot be recalculated here.`,
        { targets, ...(unknown.size ? { note: "target path could not be read from the file" } : {}) });
    }
  }

  // ---- 3. #REF!
  {
    const literal = [], missing = [], cachedOnly = [];
    const missingNames = new Map();
    const seen = new Set();
    for (const { fc, toks } of info.values()) {
      if (toks.some((t) => t.t === "err" && t.s === "#REF!")) { literal.push({ ...posOf(fc), sheet: fc.sheet }); seen.add(fc.key); }
    }
    for (const fc of subset) {
      if (fc.missingSheets && fc.missingSheets.length) {
        missing.push({ ...posOf(fc), sheet: fc.sheet });
        for (const s of fc.missingSheets) missingNames.set(s, (missingNames.get(s) || 0) + 1);
        seen.add(fc.key);
      }
    }
    for (const sh of workbook?.sheets || []) {
      for (const c of sh.cells) {
        if (c.t === "error" && c.v === "#REF!") {
          const m = /^([A-Za-z]+)(\d+)$/.exec(c.a);
          if (!m) continue;
          const key = cellKey(sh.name, Number(m[2]), colNum(m[1]));
          if (!seen.has(key)) cachedOnly.push({ row: Number(m[2]), col: colNum(m[1]), sheet: sh.name });
        }
      }
    }
    for (const [sheet, list] of bySheet(literal)) {
      add("ref-error", "error", sheet, list, `${plural(list.length, "formula contains", "formulas contain")} a broken reference (#REF!), usually because a row, column or sheet it pointed to was deleted.`, { kind: "formula-text" });
    }
    for (const [sheet, list] of bySheet(missing)) {
      const names = [...new Set(list.length ? [...missingNames.keys()] : [])].slice(0, 5);
      add("ref-error", "error", sheet, list, `${plural(list.length, "formula refers", "formulas refer")} to a sheet that is not in this workbook (${names.map((n) => `"${n}"`).join(", ")}); it was probably deleted or renamed.`, { kind: "missing-sheet", sheets: names });
    }
    for (const [sheet, list] of bySheet(cachedOnly)) {
      add("ref-error", "warning", sheet, list, `${plural(list.length, "cell shows", "cells show")} #REF! as its saved value; ${list.length === 1 ? "it" : "they"} probably depend on a broken reference elsewhere.`, { kind: "cached-error" });
    }
  }

  // ---- 4. hard-coded numbers
  const SAFE = new Set([0, 1, 2, 3, 4, 10, 12, 24, 52, 60, 100, 360, 365, 1000, 1000000, 0.5]);
  const INT_ARG_FUNCS = new Set(["OFFSET", "INDEX", "MATCH", "VLOOKUP", "HLOOKUP", "XLOOKUP", "LARGE", "SMALL", "RANK", "ROW", "COLUMN", "CHOOSE", "LEFT", "RIGHT", "MID", "ROUND", "ROUNDUP", "ROUNDDOWN", "TRUNC", "FIXED", "REPT", "SUBTOTAL", "DATE", "TIME", "EOMONTH", "EDATE", "WEEKDAY", "WEEKNUM", "NPV", "PMT", "FV", "PV", "RATE", "NPER", "IPMT", "PPMT", "TEXT", "ISERROR", "MOD", "POWER", "IRR"]);
  const ARITH = new Set(["+", "-", "*", "/", "^"]);
  if (!overBudget()) {
    const groups = new Map(); // sheet|value -> cells
    for (const { fc, toks } of info.values()) {
      if (!toks.some((t) => t.t === "ref" || t.t === "name")) continue; // =1.18 alone is just a constant
      const stack = [];
      for (let k = 0; k < toks.length; k++) {
        const t = toks[k];
        if (t.t === "open") stack.push(toks[k - 1]?.t === "func" ? toks[k - 1].s.toUpperCase() : "");
        else if (t.t === "close") stack.pop();
        if (t.t !== "num" || !Number.isFinite(t.v)) continue;
        const v = Math.abs(t.v);
        if (SAFE.has(v)) continue;
        const prev = toks[k - 1], next = toks[k + 1];
        const inArg = prev && (prev.t === "open" || prev.t === "comma") && next && (next.t === "close" || next.t === "comma");
        const fn = stack[stack.length - 1] || "";
        if (inArg && Number.isInteger(v) && (v <= 12 || INT_ARG_FUNCS.has(fn))) continue;
        if (inArg && INT_ARG_FUNCS.has(fn) && (fn === "DATE" || fn === "TIME")) continue;
        if (prev && prev.s === "^" && Number.isInteger(v) && v <= 12) continue;
        if (next && next.s === "^" && Number.isInteger(v) && v <= 12) continue;
        const arithmetic = (prev && ARITH.has(prev.s)) || (next && ARITH.has(next.s));
        const gk = `${fc.sheet}\u0000${fmtNum(t.v)}\u0000${arithmetic ? "w" : "i"}`;
        let g = groups.get(gk);
        if (!g) groups.set(gk, (g = { sheet: fc.sheet, value: t.s, arithmetic, cells: new Map() }));
        g.cells.set(fc.key, posOf(fc));
      }
    }
    for (const g of groups.values()) {
      const list = [...g.cells.values()];
      const sample = (() => { const c = [...g.cells.keys()][0]; return info.get(c).fc.f; })();
      add("hard-coded", g.arithmetic ? "warning" : "info", g.sheet, list,
        `${plural(list.length, "formula has", "formulas have")} the number ${g.value} typed into ${list.length === 1 ? "it" : "them"} (for example =${sample}). If that is an assumption such as a rate or a threshold, put it in its own labelled cell so it can be seen and changed in one place.`,
        { kind: "constant-in-formula", value: g.value, example: `=${sample}` });
    }
  }

  // neighbour lookups shared by checks 4b-6
  const formAt = (sheet, row, col) => info.get(cellKey(sheet, row, col))?.form;
  const rawAt = (sheet, row, col) => graph.raw.get(cellKey(sheet, row, col));
  const isNumConst = (sheet, row, col) => {
    const c = rawAt(sheet, row, col);
    return !!c && !c.f && c.t === "number" && typeof c.v === "number";
  };
  const isNumeric = (sheet, row, col) => {
    const k = cellKey(sheet, row, col);
    const c = graph.raw.get(k);
    if (!c) return false;
    if (c.t === "date") return false;
    const v = graph.vals.get(k);
    return typeof v === "number";
  };

  // 4b. a typed number in the middle of a block of identical formulas
  if (!overBudget()) {
    const hits = [];
    for (const sh of workbook?.sheets || []) {
      for (const c of sh.cells) {
        if (c.f || c.t !== "number" || typeof c.v !== "number") continue;
        const m = /^([A-Za-z]+)(\d+)$/.exec(c.a);
        if (!m) continue;
        const row = Number(m[2]), col = colNum(m[1]);
        for (const [dr, dc] of [[0, 1], [1, 0]]) {
          const first = formAt(sh.name, row - dr, col - dc);
          const second = formAt(sh.name, row + dr, col + dc);
          if (!first || first !== second) continue;
          let n = 2;
          for (let s = 2; formAt(sh.name, row - dr * s, col - dc * s) === first; s++) n++;
          for (let s = 2; formAt(sh.name, row + dr * s, col + dc * s) === first; s++) n++;
          if (n < 4) continue;
          hits.push({ row, col, sheet: sh.name, form: first, axis: dr ? "column" : "row" });
          break;
        }
      }
    }
    for (const [sheet, list] of bySheet(hits)) {
      add("hard-coded", "warning", sheet, list,
        `${plural(list.length, "cell holds", "cells hold")} a typed number in the middle of a ${list[0].axis} of formulas; ${list.length === 1 ? "it" : "they"} may have overwritten a formula.`,
        { kind: "constant-in-formula-block" });
    }
  }

  // ---- 5. formula breaks the pattern
  if (!overBudget()) {
    const flagged = [];
    const bySh = new Map();
    for (const x of info.values()) {
      let s = bySh.get(x.fc.sheet);
      if (!s) bySh.set(x.fc.sheet, (s = { rows: new Map(), cols: new Map() }));
      let r = s.rows.get(x.fc.row);
      if (!r) s.rows.set(x.fc.row, (r = []));
      r.push(x.fc.col);
      let c = s.cols.get(x.fc.col);
      if (!c) s.cols.set(x.fc.col, (c = []));
      c.push(x.fc.row);
    }
    const scan = (sheet, line, positions, horizontal) => {
      positions.sort((a, b) => a - b);
      let start = 0;
      for (let i = 1; i <= positions.length; i++) {
        if (i < positions.length && positions[i] === positions[i - 1] + 1) continue;
        const run = positions.slice(start, i);
        start = i;
        if (run.length < 4) continue;
        const forms = run.map((p) => (horizontal ? formAt(sheet, line, p) : formAt(sheet, p, line)));
        const counts = new Map();
        for (const f of forms) counts.set(f, (counts.get(f) || 0) + 1);
        let major = null, best = 0;
        for (const [f, n] of counts) if (n > best) { major = f; best = n; }
        if (best < 3 || best / run.length < 0.7) continue;
        for (let j = 1; j < run.length - 1; j++) {
          if (forms[j] === major || counts.get(forms[j]) !== 1 || forms[j - 1] !== major || forms[j + 1] !== major) continue;
          const p = run[j];
          const row = horizontal ? line : p, col = horizontal ? p : line;
          const up = formAt(sheet, row - (horizontal ? 1 : 0), col - (horizontal ? 0 : 1));
          const down = formAt(sheet, row + (horizontal ? 1 : 0), col + (horizontal ? 0 : 1));
          if (up === forms[j] || down === forms[j]) continue; // it follows the pattern of the other direction
          const nb = info.get(cellKey(sheet, horizontal ? row : run[j - 1], horizontal ? run[j - 1] : col));
          flagged.push({ row, col, sheet, own: info.get(cellKey(sheet, row, col)).fc.f, neighbour: nb.fc.f, neighbourCell: a1(nb.fc.row, nb.fc.col), horizontal });
        }
      }
    };
    for (const [sheet, s] of bySh) {
      for (const [row, cols] of s.rows) scan(sheet, row, cols, true);
      for (const [col, rows] of s.cols) scan(sheet, col, rows, false);
    }
    const seen = new Set();
    const uniq = flagged.filter((x) => { const k = `${x.sheet}!${x.row}:${x.col}`; if (seen.has(k)) return false; seen.add(k); return true; });
    for (const x of uniq.slice(0, o.maxFindingsPerCheck)) {
      add("pattern-break", "warning", x.sheet, [x],
        `${a1(x.row, x.col)} has =${x.own}, but the ${x.horizontal ? "cells beside it" : "cells above and below it"} follow a different pattern (for example ${x.neighbourCell} has =${x.neighbour}). It may have been edited by hand.`,
        { formula: `=${x.own}`, neighbour: x.neighbourCell, neighbourFormula: `=${x.neighbour}` });
    }
    if (uniq.length > o.maxFindingsPerCheck) truncated.push(`only the first ${o.maxFindingsPerCheck} pattern breaks are listed`);
  }

  // ---- 6. totals that do not add up
  if (!overBudget()) {
    const stops = [], skips = [], doubles = [];
    const sumCache = new Map();
    const sumsOf = (key) => {
      if (!sumCache.has(key)) {
        const x = info.get(key);
        sumCache.set(key, x ? sumRanges(x.toks, x.fc.sheet, sheetOf) : []);
      }
      return sumCache.get(key);
    };
    // a cell that is a plain total of its own (SUM as the whole formula)
    const isPureSum = (x) => x && x.toks[0]?.t === "func" && x.toks[0].s.toUpperCase() === "SUM" && x.toks[x.toks.length - 1].t === "close" && sumsOf(x.fc.key).length === 1;
    const inRect = (r, row, col) => row >= r.r1 && row <= r.r2 && col >= r.c1 && col <= r.c2;
    const candidate = (sheet, row, col, rangeForms) => {
      if (row < 1 || col < 1) return false;
      const c = rawAt(sheet, row, col);
      if (!c || c.t === "date") return false;
      if (!c.f) {
        if (c.t !== "number" || typeof c.v !== "number") return false;
        if (Number.isInteger(c.v) && c.v >= 1900 && c.v <= 2100) return false; // year header
        return true;
      }
      const x = info.get(cellKey(sheet, row, col));
      if (!x || isAggregateFormula(x.toks) || !isNumeric(sheet, row, col)) return false;
      return rangeForms.has(x.form);
    };
    for (const x of info.values()) {
      const calls = sumsOf(x.fc.key);
      if (!calls.length) continue;
      const sheet = x.fc.sheet;
      const allRanges = calls.flatMap((c) => c.ranges);
      const covered = (s, row, col) => allRanges.some((r) => r.sheet === s && inRect(r, row, col));
      // 6a. stops short of an adjacent numeric block (single column / single row ranges)
      for (const r of allRanges) {
        const col1 = r.c1 === r.c2, row1 = r.r1 === r.r2;
        if (col1 === row1) continue; // 2-D or single cell
        const cells = [];
        for (let i = col1 ? r.r1 : r.c1; i <= (col1 ? r.r2 : r.c2); i++) cells.push(col1 ? [i, r.c1] : [r.r1, i]);
        const numeric = cells.filter(([rr, cc]) => isNumeric(r.sheet, rr, cc));
        if (numeric.length < 2) continue;
        const forms = new Set();
        for (const [rr, cc] of cells) { const f = formAt(r.sheet, rr, cc); if (f) forms.add(f); }
        const ends = col1 ? [[r.r1 - 1, r.c1], [r.r2 + 1, r.c1]] : [[r.r1, r.c1 - 1], [r.r1, r.c2 + 1]];
        for (const [rr, cc] of ends) {
          if (r.sheet === sheet && rr === x.fc.row && cc === x.fc.col) continue;
          if (covered(r.sheet, rr, cc)) continue;
          if (!candidate(r.sheet, rr, cc, forms)) continue;
          stops.push({ sheet, row: x.fc.row, col: x.fc.col, formula: x.fc.f, missed: a1(rr, cc), missedSheet: r.sheet });
        }
      }
      // 6b. skipped rows/columns between ranges of the same SUM formula
      for (const orient of ["col", "row"]) {
        const lines = new Map();
        for (const r of allRanges) {
          if (orient === "col" ? r.c1 !== r.c2 : r.r1 !== r.r2) continue;
          const k = `${r.sheet}|${orient === "col" ? r.c1 : r.r1}`;
          let l = lines.get(k);
          if (!l) lines.set(k, (l = []));
          l.push(r);
        }
        for (const l of lines.values()) {
          if (l.length < 2) continue;
          l.sort((p, q) => (orient === "col" ? p.r1 - q.r1 : p.c1 - q.c1));
          const forms = new Set();
          for (const r of l) for (let i = orient === "col" ? r.r1 : r.c1; i <= (orient === "col" ? r.r2 : r.c2); i++) {
            const f = orient === "col" ? formAt(r.sheet, i, r.c1) : formAt(r.sheet, r.r1, i);
            if (f) forms.add(f);
          }
          for (let i = 0; i + 1 < l.length; i++) {
            const a = l[i], b = l[i + 1];
            const from = (orient === "col" ? a.r2 : a.c2) + 1, to = (orient === "col" ? b.r1 : b.c1) - 1;
            if (to - from > 2) continue; // a wide gap is a different block, not a slip
            for (let g = from; g <= to; g++) {
              const rr = orient === "col" ? g : a.r1, cc = orient === "col" ? a.c1 : g;
              if (covered(a.sheet, rr, cc) || (a.sheet === sheet && rr === x.fc.row && cc === x.fc.col)) continue;
              if (candidate(a.sheet, rr, cc, forms)) skips.push({ sheet, row: x.fc.row, col: x.fc.col, formula: x.fc.f, missed: a1(rr, cc) });
            }
          }
        }
      }
      // 6c. SUM that includes another SUM it already contains
      for (const r of allRanges) {
        if (r.sheet !== sheet) continue;
        for (const [key, y] of info) {
          if (key === x.fc.key || y.fc.sheet !== r.sheet || !inRect(r, y.fc.row, y.fc.col)) continue;
          if (!isPureSum(y)) continue;
          const inner = sumsOf(key)[0].ranges[0];
          if (inner.sheet === r.sheet && inner.r1 >= r.r1 && inner.r2 <= r.r2 && inner.c1 >= r.c1 && inner.c2 <= r.c2) {
            doubles.push({ sheet, row: x.fc.row, col: x.fc.col, formula: x.fc.f, subtotal: a1(y.fc.row, y.fc.col) });
          }
        }
      }
    }
    const skipKeys = new Set(skips.map((v) => `${v.sheet}!${v.row}:${v.col}:${v.missed}`));
    for (let i = stops.length - 1; i >= 0; i--) if (skipKeys.has(`${stops[i].sheet}!${stops[i].row}:${stops[i].col}:${stops[i].missed}`)) stops.splice(i, 1);
    const dbl = new Map();
    for (const v of doubles) {
      const k = `${v.sheet}!${v.row}:${v.col}`;
      const e = dbl.get(k);
      if (e) { if (!e.subtotals.includes(v.subtotal)) e.subtotals.push(v.subtotal); } else dbl.set(k, { ...v, subtotals: [v.subtotal] });
    }
    const uniqBy = (arr, keyf) => { const s = new Set(); return arr.filter((v) => { const k = keyf(v); if (s.has(k)) return false; s.add(k); return true; }); };
    for (const v of uniqBy(stops, (v) => `${v.sheet}!${v.row}:${v.col}`).slice(0, o.maxFindingsPerCheck)) {
      add("total-range", "warning", v.sheet, [v],
        `${a1(v.row, v.col)} adds up =${v.formula}, but ${v.missed}${v.missedSheet !== v.sheet ? ` on ${v.missedSheet}` : ""} sits right next to that range and looks like part of the same list, so it is left out of the total.`,
        { formula: `=${v.formula}`, notIncluded: v.missed, kind: "stops-short" });
    }
    for (const v of uniqBy(skips, (v) => `${v.sheet}!${v.row}:${v.col}:${v.missed}`).slice(0, o.maxFindingsPerCheck)) {
      add("total-range", "warning", v.sheet, [v],
        `${a1(v.row, v.col)} adds up =${v.formula}, which skips ${v.missed} even though it sits between the ranges being added.`,
        { formula: `=${v.formula}`, notIncluded: v.missed, kind: "skips-row" });
    }
    for (const v of [...dbl.values()].slice(0, o.maxFindingsPerCheck)) {
      add("total-range", "error", v.sheet, [v],
        `${a1(v.row, v.col)} adds up =${v.formula}, which includes ${v.subtotals.length === 1 ? "the subtotal" : "the subtotals"} in ${v.subtotals.join(", ")} as well as the rows ${v.subtotals.length === 1 ? "it" : "they"} already add${v.subtotals.length === 1 ? "s" : ""}, so those rows are counted twice.`,
        { formula: `=${v.formula}`, subtotals: v.subtotals, kind: "double-count" });
    }
  }

  // ---- 7. hidden sheets / rows, names pointing nowhere
  {
    const hiddenSheet = new Set((workbook?.sheets || []).filter((s) => s.hidden).map((s) => s.name));
    const refsHiddenSheet = new Map(); // target -> cells
    const refsHiddenRow = new Map(); // sheet -> {cells, rows}
    const hiddenRows = new Map();
    for (const sh of workbook?.sheets || []) if (sh.hiddenRows && sh.hiddenRows.length) hiddenRows.set(sh.name, new Set(sh.hiddenRows));
    for (const fc of subset) {
      const sheetsHit = new Set();
      let rowHit = null;
      const subtotal = info.get(fc.key)?.toks.some((t) => t.t === "func" && /^(SUBTOTAL|AGGREGATE)$/i.test(t.s));
      for (const r of fc.refs) {
        if (r.sheet !== fc.sheet && hiddenSheet.has(r.sheet)) sheetsHit.add(r.sheet);
        const hr = hiddenRows.get(r.sheet);
        if (hr && !subtotal && !rowHit) {
          const lo = r.from ? r.from.row : r.row, hi = r.from ? r.to.row : r.row;
          if (hi - lo <= 5000) for (let q = lo; q <= hi; q++) if (hr.has(q)) { rowHit = { sheet: r.sheet, row: q }; break; }
        }
      }
      for (const s of sheetsHit) {
        let a = refsHiddenSheet.get(`${fc.sheet}\u0000${s}`);
        if (!a) refsHiddenSheet.set(`${fc.sheet}\u0000${s}`, (a = { sheet: fc.sheet, target: s, cells: [] }));
        a.cells.push(posOf(fc));
      }
      if (rowHit) {
        let a = refsHiddenRow.get(fc.sheet);
        if (!a) refsHiddenRow.set(fc.sheet, (a = { cells: [], rows: new Set() }));
        a.cells.push(posOf(fc));
        a.rows.add(`${rowHit.sheet}!${rowHit.row}`);
      }
    }
    for (const g of refsHiddenSheet.values()) {
      add("hidden", "info", g.sheet, g.cells, `${plural(g.cells.length, "formula uses", "formulas use")} numbers from the hidden sheet "${g.target}". Worth a look in case nobody remembers it is there.`, { hiddenSheet: g.target });
    }
    for (const [sheet, g] of refsHiddenRow) {
      add("hidden", "info", sheet, g.cells, `${plural(g.cells.length, "formula adds", "formulas add")} up ranges that include hidden rows (${[...g.rows].slice(0, 3).join(", ")}${g.rows.size > 3 ? ", ..." : ""}), so the total includes numbers that are not visible.`, { hiddenRows: [...g.rows].slice(0, 20) });
    }
    for (const n of workbook?.names || []) {
      const ref = String(n.ref || "");
      const prefixes = [];
      for (const m of ref.matchAll(/(?:^|[=,(+\-*/ ])(?:'((?:[^']|'')+)'|([A-Za-z0-9_.]+))!/g)) prefixes.push((m[1] ? m[1].replace(/''/g, "'") : m[2]));
      const gone = prefixes.filter((p) => !p.startsWith("[") && !/^\d+$/.test(p) && !sheetOf(p));
      if (gone.length || /#REF!/i.test(ref)) {
        add("hidden", "error", n.sheet && sheetDef.has(n.sheet) ? n.sheet : "(workbook)", [], `The name "${n.name}" points at ${gone.length ? `a sheet that is not in this workbook ("${gone[0]}")` : "a deleted reference (#REF!)"}, so anything using it will break.`, { name: n.name, ref });
      }
    }
  }

  if (truncated.length) {
    findings.push({ check: "truncated", severity: "info", sheet: "(workbook)", cells: [], message: `Audit truncated: ${truncated.join("; ")}. Results below may be incomplete.`, evidence: { reasons: truncated } });
  }
  findings.sort((a, b) => SEV[a.severity] - SEV[b.severity] || CHECKS.indexOf(a.check) - CHECKS.indexOf(b.check));
  return findings;
}

/** Findings as ParseIssues for the Documents panel. */
export function findingsToIssues(findings) {
  return findings.map((f) => ({
    level: f.severity,
    message: f.message,
    ...(f.cells.length ? { where: `${f.sheet}!${f.cells[0]}${f.evidence?.totalCells > 1 ? ` (+${f.evidence.totalCells - 1} more)` : ""}` } : {}),
    audit: true,
    check: f.check,
  }));
}
