// Per-file index used by the resolver and the runner: table geometry, column vocabularies, label cells,
// defined names. Built once per file (cached by file id) together with the formula graph.
import { parseA1, colLetters, colIndex } from "../model/types.js";
import { prepareWorkbook } from "./prepare.js";
import { terms, tokenize, stem } from "./text.js";
import { monthNumber } from "./dates.js";

const K = (r, c) => r * 20000 + c;
export const TOTAL_ROW = /^\s*(grand\s+|sub\s*)?totals?\b/i;
const MAX_DISTINCT = 60;

/** @typedef {ReturnType<typeof buildIndex>} FileIndex */

function sheetGrids(workbook) {
  const grids = new Map();
  for (const s of workbook.sheets) {
    const g = new Map();
    for (const c of s.cells) { const p = parseA1(c.a); if (p) g.set(K(p.row, p.col), c); }
    grids.set(s.name, g);
  }
  return grids;
}

function indexTable(file, sheet, t, grid) {
  const [a, b] = t.range.split(":");
  const p = parseA1(a), q = parseA1(b);
  const dataStart = t.headerRow ? t.headerRow + 1 : p.row;
  const info = {
    file: file.id, fileName: file.name, id: t.id, sheet: sheet.name, hidden: !!sheet.hidden, range: t.range,
    c0: p.col, c1: q.col, headerRow: t.headerRow, dataStart, dataEnd: q.row, rows: t.rows,
    nameTerms: terms(sheet.name), columns: [], totalRows: new Set(), labelTable: false,
  };
  t.columns.forEach((c, i) => {
    const idx = p.col + i;
    const col = { name: c.name, col: c.col, idx, type: c.type, unit: c.unit, terms: terms(c.name), nonEmpty: c.nonEmpty };
    const m = monthNumber(c.name.trim());
    if (m) col.month = m;
    info.columns.push(col);
  });
  // first text column holds the row keys; flag total rows
  const first = info.columns[0];
  for (let r = dataStart; r <= q.row; r++) {
    const cell = grid.get(K(r, first.idx));
    if (cell && cell.t === "string" && TOTAL_ROW.test(cell.v)) info.totalRows.add(r);
  }
  // distinct values of text columns
  for (const col of info.columns) {
    if (col.type !== "text" && col.type !== "mixed") continue;
    const seen = new Map();
    let over = false;
    for (let r = dataStart; r <= q.row && !over; r++) {
      if (info.totalRows.has(r)) continue;
      const cell = grid.get(K(r, col.idx));
      if (!cell || cell.t !== "string") continue;
      const v = String(cell.v).trim();
      if (!v) continue;
      seen.set(v, (seen.get(v) || 0) + 1);
      if (seen.size > MAX_DISTINCT) over = true;
    }
    if (!over && seen.size) col.distinct = [...seen.entries()].sort((x, y) => y[1] - x[1]).map(([v]) => v);
    if (!over) col.distinctCount = seen.size;
  }
  // a two-column table with text keys is a label/value list, unless it has a real header over constant values
  // (then it is a small keyed table, e.g. Category | Markup %)
  if (info.columns.length === 2 && info.columns[0].type === "text") {
    const genericHeader = t.headerRow === 0 || /^(label|metric|item|name|measure|kpi|description|parameter|input|field|key|particulars)$/i.test(info.columns[0].name.trim());
    let formulas = 0;
    for (let r = dataStart; r <= q.row; r++) if (grid.get(K(r, info.columns[1].idx))?.f) formulas++;
    info.labelTable = genericHeader || formulas > 0;
    info.keyed = !info.labelTable;
  } else if (t.headerRow === 0 && info.columns.length === 2) info.labelTable = true;
  info.monthCols = info.columns.filter((c) => c.month);
  info.dateCol = info.columns.find((c) => c.type === "date") ?? null;
  return info;
}

export function buildIndex(parsedIn, givenGraph = null) {
  const { parsed, graph, filled } = prepareWorkbook(parsedIn, givenGraph);
  const wb = parsed.workbook;
  const grids = sheetGrids(wb);
  const tables = [];
  for (const s of wb.sheets) for (const t of s.tables) tables.push(indexTable(parsed, s, t, grids.get(s.name)));

  const inDataRegion = (sheet, r, c) =>
    tables.some((t) => t.sheet === sheet && !t.labelTable && t.columns.length >= 3 && r >= t.dataStart && r <= t.dataEnd && c >= t.c0 && c <= t.c1);

  // label cells: text with a typed value directly to its right
  const labels = [];
  for (const s of wb.sheets) {
    const grid = grids.get(s.name);
    for (const c of s.cells) {
      if (c.t !== "string" || !c.v || String(c.v).length > 80) continue;
      const p = parseA1(c.a);
      const v = grid.get(K(p.row, p.col + 1));
      if (!v || v.t === "error" || v.t === "empty" || (v.t === "string" && !v.f)) continue;
      if (inDataRegion(s.name, p.row, p.col)) continue;
      const tb = tables.find((t) => t.sheet === s.name && p.row >= t.dataStart && p.row <= t.dataEnd && p.col >= t.c0 && p.col <= t.c1);
      labels.push({
        file: parsed.id, sheet: s.name, label: String(c.v).trim(), terms: terms(String(c.v)), labelRef: `${s.name}!${c.a}`,
        ref: `${s.name}!${v.a}`, cell: v, formula: v.f ?? null, constant: !v.f, table: tb?.id ?? null, keyed: !!tb?.keyed, row: p.row,
      });
    }
  }

  // defined names that point at one cell or a range
  const names = [];
  for (const n of wb.names || []) {
    const m = /^(?:'((?:[^']|'')+)'|([^'!]+))!\$?([A-Za-z]{1,3})\$?(\d+)(?::\$?([A-Za-z]{1,3})\$?(\d+))?$/.exec(String(n.ref).trim());
    if (!m) continue;
    const sheet = (m[1] ?? m[2]).replace(/''/g, "'");
    const single = !m[5] || (m[5].toUpperCase() === m[3].toUpperCase() && m[6] === m[4]);
    const ref = single ? `${sheet}!${m[3].toUpperCase()}${m[4]}` : `${sheet}!${m[3].toUpperCase()}${m[4]}:${m[5].toUpperCase()}${m[6]}`;
    const cell = single ? grids.get(sheet)?.get(K(Number(m[4]), colIndex(m[3]))) ?? null : null;
    names.push({ name: n.name, terms: terms(n.name), ref, single, cell, constant: single && !!cell && !cell.f });
  }
  // sheet-name lookup helpers
  const sheetByLower = new Map(wb.sheets.map((s) => [s.name.toLowerCase(), s.name]));
  return { file: parsed, id: parsed.id, name: parsed.name, graph, filled, grids, tables, labels, names, sheetByLower, kind: parsed.kind };
}

// ---- cache (size-capped, least recently used)
const CACHE = new Map();
let CAP = 8;
export const cacheStats = { builds: 0, hits: 0 };
export function setCacheCap(n) { CAP = n; while (CACHE.size > CAP) CACHE.delete(CACHE.keys().next().value); }
export function clearCache() { CACHE.clear(); }
export function cacheSize() { return CACHE.size; }

/** The prepared index for a parsed file (workbooks get the formula graph; documents get an empty index). */
export function getIndex(parsed, givenGraph = null) {
  const key = parsed.id + ":" + (parsed.parsedAt ?? 0);
  const hit = CACHE.get(key);
  if (hit) { CACHE.delete(key); CACHE.set(key, hit); cacheStats.hits++; return hit; }
  cacheStats.builds++;
  const idx = parsed.workbook
    ? buildIndex(parsed, givenGraph)
    : { file: parsed, id: parsed.id, name: parsed.name, graph: null, filled: 0, grids: new Map(), tables: [], labels: [], names: [], sheetByLower: new Map(), kind: parsed.kind };
  CACHE.set(key, idx);
  while (CACHE.size > CAP) CACHE.delete(CACHE.keys().next().value);
  return idx;
}

export const cellAt = (idx, sheet, row, col) => idx.grids.get(sheet)?.get(K(row, col)) ?? null;
export { colLetters, K };
