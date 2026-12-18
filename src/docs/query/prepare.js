// Prepare a parsed workbook for querying: fill formula cells that have no usable cached value by
// recalculating, re-detect tables on the filled values, and build the formula graph once.
import { buildGraph, publicValue } from "../formula/index.js";
import { detectTables } from "../model/tables.js";
import { parseA1 } from "../model/types.js";

const PLACEHOLDER = "#ERROR!"; // what the parser stores for a formula cell whose cached value was missing or unreadable

/** Number formats that show a date (kept in step with ingest/xlsx.js). */
export function isDateFormat(z) {
  if (!z) return false;
  const f = String(z).replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "").replace(/\\./g, "");
  return /[dmyhs]/i.test(f) && !/^[#0?.,%\s_*()+\-e]*$/i.test(f) && /(d|y|mmm|m\/|\/m|h|s)/i.test(f);
}

/**
 * Table detection stops at banner rows that are followed by another sparse title row (e.g. a merged
 * "Monthly budget" caption above the real header). Retry without the leading rows when a wide table came out
 * with letter-named columns.
 */
export function repairTables(sheet) {
  let changed = false;
  const tables = sheet.tables.map((t) => {
    const w = t.columns.length;
    if (t.headerRow !== 0 || w < 3 || !t.columns.every((c) => /^Column [A-Z]+$/.test(c.name))) return t;
    const [a, b] = t.range.split(":");
    const p = parseA1(a), q = parseA1(b);
    const rowCells = new Map();
    for (const c of sheet.cells) {
      const x = parseA1(c.a);
      if (x && x.col >= p.col && x.col <= q.col && x.row >= p.row && x.row <= q.row) (rowCells.get(x.row) ?? rowCells.set(x.row, []).get(x.row)).push(c);
    }
    for (let r = p.row + 1; r <= Math.min(p.row + 3, q.row - 1); r++) {
      const cs = rowCells.get(r) || [];
      const strs = cs.filter((c) => c.t === "string" && c.v !== "").length;
      const next = (rowCells.get(r + 1) || []).filter((c) => c.t !== "string" && c.t !== "error").length;
      if (strs < Math.ceil(w / 2) || strs !== cs.length || !next) continue;
      const trimmed = {
        ...sheet,
        cells: sheet.cells.filter((c) => { const x = parseA1(c.a); return x && x.row >= r && x.col >= p.col && x.col <= q.col && x.row <= q.row; }),
        merges: (sheet.merges || []).filter((m) => (parseA1(m.split(":")[0])?.row ?? 0) >= r),
      };
      const found = detectTables(trimmed).find((x) => x.columns.length >= Math.ceil(w / 2) && x.headerRow > 0);
      if (found) { changed = true; return found; }
    }
    return t;
  });
  return changed ? tables : sheet.tables;
}

/**
 * @param {import("../model/types.js").ParsedFile} parsed
 * @returns {{parsed: import("../model/types.js").ParsedFile, graph: any, filled: number}}
 */
export function prepareWorkbook(parsed, givenGraph = null) {
  if (!parsed.workbook) return { parsed, graph: null, filled: 0 };
  const blanked = new Set();
  const sheets = parsed.workbook.sheets.map((s) => ({
    ...s,
    cells: s.cells.map((c) => {
      if (c.f && c.t === "error" && c.v === PLACEHOLDER) {
        blanked.add(`${s.name}!${c.a}`);
        return { ...c, t: "empty", v: null };
      }
      return c;
    }),
  }));
  const wb = { ...parsed.workbook, sheets };
  const graph = !blanked.size && givenGraph ? givenGraph : buildGraph(wb);
  let filled = 0;
  for (const s of sheets) s.tables = repairTables(s);
  if (!blanked.size) return { parsed: { ...parsed, workbook: wb }, graph, filled: 0 };
  for (const s of sheets) {
    let touched = false;
    s.cells = s.cells.map((c) => {
      if (!blanked.has(`${s.name}!${c.a}`)) return c;
      const pv = publicValue(graph.vals.get(`${s.name}!${c.a}`));
      touched = true;
      filled++;
      if (pv.t === "number") return { ...c, t: isDateFormat(c.z) ? "date" : "number", v: pv.v };
      if (pv.t === "empty") return { ...c, t: "string", v: "" };
      return { ...c, t: pv.t, v: pv.v };
    });
    if (touched) s.tables = repairTables({ ...s, tables: detectTables(s) });
  }
  return { parsed: { ...parsed, workbook: wb }, graph, filled };
}
