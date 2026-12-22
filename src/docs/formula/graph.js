// Dependency graph over a contract `Workbook` (see ../model/types.js).
//
// Keys are "Sheet!A1" (no quotes, no $). Values are held in Maps in "engine
// land": numbers, strings, booleans, null (empty) and FormulaError objects.
import { FormulaParser, classifyFormula, errorFromText, stripStrings } from "./functions.js";
import { colLetters, parseA1 } from "../model/types.js";

const MAX_ROW = 1048576;
const MAX_COL = 16384;
const { DepParser } = FormulaParser;

export const cellKey = (sheet, row, col) => `${sheet}!${colLetters(col)}${row}`;

/** "Sheet!B7" or "'My Sheet'!B7" -> {sheet, row, col} or null. */
export function parseKey(key) {
  const i = key.lastIndexOf("!");
  if (i < 0) return null;
  let sheet = key.slice(0, i);
  if (sheet.length > 1 && sheet[0] === "'" && sheet.endsWith("'")) sheet = sheet.slice(1, -1).replace(/''/g, "'");
  const p = parseA1(key.slice(i + 1));
  return p ? { sheet, row: p.row, col: p.col } : null;
}

/** Normalise a user-supplied key ("my sheet!$b$2") to the canonical form, or null. */
export function normKey(graph, key) {
  const p = parseKey(key);
  if (!p) return null;
  const sheet = graph.sheetNames.find((s) => s === p.sheet) ?? graph.sheetNames.find((s) => s.toLowerCase() === p.sheet.toLowerCase());
  return sheet ? cellKey(sheet, p.row, p.col) : null;
}

/** Engine value for a contract cell's cached value. */
export function cachedValue(cell) {
  if (cell.t === "empty" || cell.v === null || cell.v === undefined) return null;
  if (cell.t === "error") return errorFromText(String(cell.v));
  return cell.v;
}

class Deps extends DepParser {
  // The stock getCell/getRange de-duplicate while ignoring the sheet, which drops
  // cross-sheet references. Record everything and de-duplicate ourselves.
  getCell(ref) {
    if (ref.row != null) {
      if (ref.sheet == null) ref.sheet = this.position.sheet;
      this.data.push({ ...ref });
    }
    return 0;
  }
  getRange(ref) {
    if (ref.from.row != null) {
      if (ref.sheet == null) ref.sheet = this.position.sheet;
      this.data.push({ ...ref, from: { ...ref.from }, to: { ...ref.to } });
    }
    return [[0]];
  }
}

function parseNameRef(text) {
  const m = /^(?:'((?:[^']|'')+)'|([^'!:]+))!\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?$/.exec(text.trim().replace(/^=/, ""));
  if (!m) return null;
  const sheet = m[1] ? m[1].replace(/''/g, "'") : m[2];
  const a = parseA1(m[3] + m[4]);
  if (!m[5]) return { sheet, row: a.row, col: a.col };
  const b = parseA1(m[5] + m[6]);
  return { sheet, from: { row: Math.min(a.row, b.row), col: Math.min(a.col, b.col) }, to: { row: Math.max(a.row, b.row), col: Math.max(a.col, b.col) } };
}

/** Name lookup: sheet-scoped first, then workbook-scoped. Returns {ref}|{opaque:true}|null. */
export function resolveName(graph, name, sheet) {
  const u = name.toUpperCase();
  return graph.names.get(`${sheet}\u0000${u}`) ?? graph.names.get(`\u0000${u}`) ?? null;
}

function nameTokens(f) {
  let s = stripStrings(f).replace(/'(?:[^']|'')+'!/g, " ").replace(/[A-Za-z0-9_.]+!/g, " ");
  const out = [];
  const re = /(?<![A-Za-z0-9_.$\]\\])([A-Za-z_\\][A-Za-z0-9_.\\]*)(?![A-Za-z0-9_.\\]*[(!\[])/g;
  for (const m of s.matchAll(re)) {
    const t = m[1];
    if (/^[A-Za-z]{1,3}\d+$/.test(t) || /^(TRUE|FALSE)$/i.test(t) || /^[Rr]\d*[Cc]\d*$/.test(t)) continue;
    out.push(t);
  }
  return out;
}

function lowerBound(arr, x) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < x) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * @typedef {Object} FormulaCell
 * @property {string} key
 * @property {string} sheet
 * @property {number} row
 * @property {number} col
 * @property {string} f
 * @property {Array<Object>} refs     Single-cell {sheet,row,col} or range {sheet,from,to} references (ranges bounded to the used range).
 * @property {string[]} names         Defined names used.
 * @property {string[]} missingSheets Sheet names referenced that do not exist in the workbook.
 * @property {Set<string>} precedents Formula-cell keys this cell reads (directly or inside ranges).
 * @property {"unsupported"|"volatile"|null} status
 * @property {string|null} reason
 */

/**
 * Build the dependency graph for a workbook.
 * @param {import("../model/types.js").Workbook} workbook
 */
export function buildGraph(workbook) {
  const sheetNames = workbook.sheets.map((s) => s.name);
  const sheetSet = new Set(sheetNames);
  const bounds = new Map();
  const vals = new Map(); // cached values, all non-empty cells
  const raw = new Map(); // key -> contract cell {t, w, z}
  /** @type {Map<string, FormulaCell>} */
  const formulas = new Map();

  for (const sh of workbook.sheets) {
    let maxRow = 0;
    let maxCol = 0;
    const rangeEnd = sh.range ? /:?\$?([A-Za-z]{1,3})\$?(\d+)$/.exec(sh.range) : null;
    if (rangeEnd) {
      const p = parseA1(rangeEnd[1] + rangeEnd[2]);
      maxRow = p.row;
      maxCol = p.col;
    }
    for (const c of sh.cells) {
      const p = parseA1(c.a);
      if (!p) continue;
      const key = cellKey(sh.name, p.row, p.col);
      maxRow = Math.max(maxRow, p.row);
      maxCol = Math.max(maxCol, p.col);
      vals.set(key, cachedValue(c));
      raw.set(key, c);
      if (c.f) {
        formulas.set(key, {
          key, sheet: sh.name, row: p.row, col: p.col, f: c.f.replace(/^=/, "").replace(/_xlfn\.|_xlws\./g, ""),
          refs: [], names: [], missingSheets: [], precedents: new Set(), status: null, reason: null,
        });
      }
    }
    bounds.set(sh.name, { maxRow, maxCol });
  }

  // Defined names
  const names = new Map();
  for (const n of workbook.names || []) {
    const ref = parseNameRef(n.ref);
    const entry = ref && sheetSet.has(ref.sheet) ? { name: n.name, ref } : { name: n.name, opaque: true, text: n.ref };
    names.set(`${n.sheet ?? ""}\u0000${n.name.toUpperCase()}`, entry);
  }

  const graph = {
    sheetNames, bounds, vals, raw, formulas, names, workbook,
    cellUsers: new Map(), // target key -> Set(formula key) for single-cell refs
    rangeUsers: new Map(), // sheet -> [{r1,r2,c1,c2,key}]
    rdeps: new Map(), // formula key -> Set(formula key)
    cycleCells: new Set(), // formulas in or downstream of a cycle
    order: [], // topological order of acyclic, evaluable formula keys
  };

  // Per-sheet column index of formula rows, for range -> precedent lookups.
  const colIndex = new Map();
  for (const fc of formulas.values()) {
    let cols = colIndex.get(fc.sheet);
    if (!cols) colIndex.set(fc.sheet, (cols = new Map()));
    let rows = cols.get(fc.col);
    if (!rows) cols.set(fc.col, (rows = []));
    rows.push(fc.row);
  }
  for (const cols of colIndex.values()) for (const rows of cols.values()) rows.sort((a, b) => a - b);

  const dep = new Deps();
  for (const fc of formulas.values()) {
    let cls = classifyFormula(fc.f);
    let found = [];
    try {
      found = dep.parse(fc.f, { sheet: fc.sheet, row: fc.row, col: fc.col }, false);
    } catch (e) {
      cls = cls || { status: "unsupported", reason: `cannot parse formula: ${String(e.message).slice(0, 80)}` };
      try {
        found = dep.parse(fc.f, { sheet: fc.sheet, row: fc.row, col: fc.col }, true);
      } catch {
        found = [];
      }
    }
    for (const t of nameTokens(fc.f)) {
      const nm = resolveName(graph, t, fc.sheet);
      if (!nm) continue;
      fc.names.push(nm.name);
      if (nm.opaque) cls = cls || { status: "unsupported", reason: `name ${nm.name} is not a plain cell/range reference` };
      else found.push({ ...nm.ref, from: nm.ref.from && { ...nm.ref.from }, to: nm.ref.to && { ...nm.ref.to } });
    }
    if (cls) {
      fc.status = cls.status;
      fc.reason = cls.reason;
    }
    const seen = new Set();
    for (const r of found) {
      if (!sheetSet.has(r.sheet)) {
        // A reference to a sheet that is not in the workbook (deleted/renamed): not a dependency, but the audit reports it.
        if (typeof r.sheet === "string" && r.sheet && !/[[\]:]/.test(r.sheet) && !fc.missingSheets.includes(r.sheet)) fc.missingSheets.push(r.sheet);
        continue;
      }
      const b = bounds.get(r.sheet);
      let ref;
      if (r.from) {
        const r1 = r.from.row ?? 1;
        const c1 = r.from.col ?? 1;
        ref = { sheet: r.sheet, from: { row: r1, col: c1 }, to: { row: Math.min(r.to.row ?? MAX_ROW, Math.max(b.maxRow, r1)), col: Math.min(r.to.col ?? MAX_COL, Math.max(b.maxCol, c1)) } };
      } else {
        ref = { sheet: r.sheet, row: r.row, col: r.col };
      }
      const id = ref.from ? `${ref.sheet}|${ref.from.row}:${ref.from.col}:${ref.to.row}:${ref.to.col}` : cellKey(ref.sheet, ref.row, ref.col);
      if (seen.has(id)) continue;
      seen.add(id);
      fc.refs.push(ref);
      if (ref.from) {
        let list = graph.rangeUsers.get(ref.sheet);
        if (!list) graph.rangeUsers.set(ref.sheet, (list = []));
        list.push({ r1: ref.from.row, r2: r.to.row ?? MAX_ROW, c1: ref.from.col, c2: r.to.col ?? MAX_COL, key: fc.key }); // unbounded: an edit beyond today's used range still counts
        const cols = colIndex.get(ref.sheet);
        if (cols) {
          for (let c = ref.from.col; c <= ref.to.col; c++) {
            const rows = cols.get(c);
            if (!rows) continue;
            for (let i = lowerBound(rows, ref.from.row); i < rows.length && rows[i] <= ref.to.row; i++) fc.precedents.add(cellKey(ref.sheet, rows[i], c));
          }
        }
      } else {
        const k = cellKey(ref.sheet, ref.row, ref.col);
        let set = graph.cellUsers.get(k);
        if (!set) graph.cellUsers.set(k, (set = new Set()));
        set.add(fc.key);
        if (formulas.has(k)) fc.precedents.add(k);
      }
    }
  }
  for (const fc of formulas.values()) {
    for (const p of fc.precedents) {
      let set = graph.rdeps.get(p);
      if (!set) graph.rdeps.set(p, (set = new Set()));
      set.add(fc.key);
    }
  }

  const { order, cyclic } = topoOrder(graph, formulas.keys(), new Set());
  graph.order = order;
  graph.cycleCells = new Set(cyclic);
  return graph;
}

/**
 * Kahn's algorithm over a subset of formula keys. Edited cells (`frozen`) are treated as constants.
 * Returns the evaluation order and the leftover keys (in or downstream of a cycle).
 */
export function topoOrder(graph, keys, frozen) {
  const set = new Set();
  for (const k of keys) if (!frozen.has(k)) set.add(k);
  const indeg = new Map();
  for (const k of set) {
    let n = 0;
    for (const p of graph.formulas.get(k).precedents) if (set.has(p)) n++;
    indeg.set(k, n);
  }
  const queue = [];
  for (const [k, n] of indeg) if (n === 0) queue.push(k);
  const order = [];
  for (let i = 0; i < queue.length; i++) {
    const k = queue[i];
    order.push(k);
    for (const d of graph.rdeps.get(k) || []) {
      if (!set.has(d)) continue;
      const n = indeg.get(d) - 1;
      indeg.set(d, n);
      if (n === 0) queue.push(d);
    }
  }
  const done = new Set(order);
  const cyclic = [];
  for (const k of set) if (!done.has(k)) cyclic.push(k);
  return { order, cyclic };
}

/** Formula cells that read the cell `key` directly or through a range. */
export function directUsers(graph, key) {
  const out = new Set(graph.cellUsers.get(key) || []);
  const p = parseKey(key);
  if (p) for (const g of graph.rangeUsers.get(p.sheet) || []) if (p.row >= g.r1 && p.row <= g.r2 && p.col >= g.c1 && p.col <= g.c2) out.add(g.key);
  return out;
}
