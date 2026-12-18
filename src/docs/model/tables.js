// Table detection for one Sheet of the workbook model (see types.js).
// Works on the model alone (cells, merges), so it can be re-run by later lanes.
//
// Steps: occupancy grid (merged areas count as occupied) -> split at fully blank
// rows/columns into blocks -> per block find title rows and the header row(s)
// (carrying merged headers across, stacked headers joined with " / ") -> type
// each column from cell types and number formats.

import { colLetters, parseA1 } from "./types.js";

const MAX_STACK = 3; // most header rows we will join

/** @param {string} s */
const clean = (s) => String(s).replace(/\s+/g, " ").trim();

/** Currency unit from a number format, or null if it is not a currency format. */
export function currencyUnit(z) {
  if (!z) return null;
  const f = String(z);
  const loc = /\[\$([^\]-]*)(?:-[^\]]*)?\]/.exec(f); // [$₹-4009], [$$-409], [$USD]
  const sym = loc ? loc[1] : f.replace(/"[^"]*"/g, (q) => q).replace(/\\/g, "");
  const table = [
    [/₹|\bRs\.?|INR/i, "INR"],
    [/€|EUR/i, "EUR"],
    [/£|GBP/i, "GBP"],
    [/¥|JPY|CNY/i, "JPY"],
    [/USD|\$/, "USD"],
  ];
  for (const [re, unit] of table) if (re.test(sym)) return unit;
  return null;
}

const isPercentFormat = (z) => !!z && /%/.test(String(z).replace(/"[^"]*"/g, ""));

/** Kind of one cell for column typing. */
function kindOf(c) {
  if (c.t === "date") return "date";
  if (c.t === "boolean") return "boolean";
  if (c.t === "string") return "text";
  if (c.t === "number") {
    if (isPercentFormat(c.z)) return "percent";
    if (currencyUnit(c.z)) return "currency";
    return "number";
  }
  return null; // error / empty: ignored for typing
}

/** @returns {{type:string, unit?:string}} */
function typeColumn(cells) {
  const counts = { number: 0, currency: 0, percent: 0, date: 0, text: 0, boolean: 0 };
  const units = {};
  let n = 0;
  for (const c of cells) {
    const k = kindOf(c);
    if (!k) continue;
    counts[k]++;
    n++;
    if (k === "currency") {
      const u = currencyUnit(c.z);
      units[u] = (units[u] || 0) + 1;
    }
  }
  if (n === 0) return { type: "text" };
  const fam = counts.number + counts.currency + counts.percent;
  if (fam / n >= 0.9) {
    if (counts.percent * 2 >= fam) return { type: "percent", unit: "%" };
    if (counts.currency * 2 >= fam) {
      const unit = Object.entries(units).sort((a, b) => b[1] - a[1])[0][0];
      return { type: "currency", unit };
    }
    return { type: "number" };
  }
  for (const k of ["date", "text", "boolean"]) if (counts[k] / n >= 0.9) return { type: k };
  return { type: "mixed" };
}

/**
 * @param {import("./types.js").Sheet} sheet
 * @param {import("./types.js").ParseIssue[]} [issues] receives issues about the tables found
 * @returns {import("./types.js").Table[]}
 */
export function detectTables(sheet, issues = []) {
  const cells = new Map(); // "r,c" -> cell
  const occ = new Set(); // occupied positions, incl. merged areas
  const virt = new Map(); // "r,c" -> cell supplying a merged position's value
  const key = (r, c) => r * 20000 + c;
  for (const cell of sheet.cells) {
    const p = parseA1(cell.a);
    if (!p) continue;
    cells.set(key(p.row, p.col), cell);
    occ.add(key(p.row, p.col));
  }
  const mergeBoxes = [];
  for (const m of sheet.merges || []) {
    const [a, b] = m.split(":");
    const p = parseA1(a), q = parseA1(b || a);
    if (!p || !q) continue;
    mergeBoxes.push({ r0: p.row, c0: p.col, r1: q.row, c1: q.col });
    const src = cells.get(key(p.row, p.col));
    if (!src) continue;
    // A banner (merged cell alone in its row) is a title, not part of the columns below it.
    if (q.col > p.col && p.row === q.row && !sheet.cells.some((x) => { const pp = parseA1(x.a); return pp && pp.row === p.row && x !== src; })) continue;
    if ((q.row - p.row + 1) * (q.col - p.col + 1) > 5000) continue; // absurd merge: ignore for carry
    for (let r = p.row; r <= q.row; r++) for (let c = p.col; c <= q.col; c++) {
      occ.add(key(r, c));
      virt.set(key(r, c), src);
    }
  }
  if (occ.size === 0) return [];

  const rowsSeen = new Set(), colsSeen = new Set();
  for (const k of occ) { rowsSeen.add(Math.floor(k / 20000)); colsSeen.add(k % 20000); }
  const rowOcc = (r, c0, c1) => { for (const c of colsSeen) if (c >= c0 && c <= c1 && occ.has(key(r, c))) return true; return false; };
  const colOcc = (c, r0, r1) => { for (const r of rowsSeen) if (r >= r0 && r <= r1 && occ.has(key(r, c))) return true; return false; };

  /** Split a rectangle at fully blank rows, then columns, recursively. */
  function split(r0, c0, r1, c1, out) {
    // trim to the bounding box of occupancy
    let rr0 = Infinity, rr1 = -1, cc0 = Infinity, cc1 = -1;
    for (const r of rowsSeen) {
      if (r < r0 || r > r1) continue;
      for (const c of colsSeen) {
        if (c < c0 || c > c1 || !occ.has(key(r, c))) continue;
        if (r < rr0) rr0 = r; if (r > rr1) rr1 = r;
        if (c < cc0) cc0 = c; if (c > cc1) cc1 = c;
      }
    }
    if (rr1 < 0) return;
    [r0, r1, c0, c1] = [rr0, rr1, cc0, cc1];
    const usedRows = [...rowsSeen].filter((r) => r >= r0 && r <= r1 && rowOcc(r, c0, c1)).sort((a, b) => a - b);
    if (usedRows.length < r1 - r0 + 1) {
      let start = usedRows[0], prev = start;
      for (const r of usedRows.slice(1).concat([Infinity])) {
        if (r !== prev + 1) { split(start, c0, prev, c1, out); start = r; }
        prev = r;
      }
      return;
    }
    const usedCols = [...colsSeen].filter((c) => c >= c0 && c <= c1 && colOcc(c, r0, r1)).sort((a, b) => a - b);
    if (usedCols.length < c1 - c0 + 1) {
      let start = usedCols[0], prev = start;
      for (const c of usedCols.slice(1).concat([Infinity])) {
        if (c !== prev + 1) { split(r0, start, r1, prev, out); start = c; }
        prev = c;
      }
      return;
    }
    out.push({ r0, c0, r1, c1 });
  }
  const blocks = [];
  split(1, 1, Math.max(...rowsSeen), Math.max(...colsSeen), blocks);
  blocks.sort((a, b) => a.r0 - b.r0 || a.c0 - b.c0);

  const at = (r, c) => cells.get(key(r, c));
  const vat = (r, c) => at(r, c) || virt.get(key(r, c));
  const tables = [];
  for (const b of blocks) {
    const t = buildTable(b);
    if (t) tables.push(t);
  }
  return tables;

  function buildTable(b) {
    const w = b.c1 - b.c0 + 1;
    const rowActual = (r) => { let n = 0; for (let c = b.c0; c <= b.c1; c++) if (at(r, c)) n++; return n; };
    const rowInfo = (r) => {
      let filled = 0, text = 0, typed = 0;
      for (let c = b.c0; c <= b.c1; c++) {
        const v = vat(r, c);
        if (!v || (v.t === "string" && v.v === "" )) continue;
        filled++;
        if (v.t === "string") text++; else if (v.t !== "error") typed++;
      }
      return { filled, text, typed };
    };

    let top = b.r0;
    // Title rows: a lone cell above a wider block.
    if (w >= 2) {
      while (top < b.r1 && rowActual(top) <= 1 && rowActual(top + 1) >= 2) top++;
    }
    const height = b.r1 - top + 1;
    if (height < 2) return null;
    if (w === 1 && height < 3) return null;

    // First row that holds typed values, within the leading rows.
    let T = -1;
    for (let i = 0; i < Math.min(height, MAX_STACK + 1); i++) {
      const info = rowInfo(top + i);
      if (info.typed > 0) { T = i; break; }
    }
    const first = rowInfo(top);
    const firstIsText = first.typed === 0 && first.filled >= Math.max(1, Math.ceil(w / 2));

    let headerRows = []; // absolute row numbers
    let dataStart = top;
    let hasHeader = false;
    if (firstIsText && T !== 0) {
      hasHeader = true;
      const textOnlyAll = T === -1;
      let hdrEnd = top; // last header row
      if (!textOnlyAll && T >= 2) {
        // Stack upper rows only when they look like group headers (merged or sparse).
        const sparse = (r) => rowInfo(r).filled < w || mergeBoxes.some((m) => m.r0 === r && (m.c1 > m.c0));
        let k = T - 1; // candidate lowest header row index
        const rows = [k];
        for (let i = k - 1; i >= 0 && rows.length < MAX_STACK; i--) {
          if (sparse(top + i) && rowInfo(top + i).text === rowInfo(top + i).filled) rows.unshift(i); else break;
        }
        // The lowest candidate must be full, and everything above it must be stackable, else header is row 0 only.
        if (rows.length === T && rowInfo(top + k).filled >= Math.ceil(w / 2)) {
          headerRows = rows.map((i) => top + i);
        } else {
          headerRows = [top];
        }
      } else {
        headerRows = [top];
      }
      hdrEnd = headerRows[headerRows.length - 1];
      dataStart = hdrEnd + 1;
      // A text-only block must have distinct header names, otherwise it is probably data.
      if (textOnlyAll) {
        const names = [];
        for (let c = b.c0; c <= b.c1; c++) { const v = vat(top, c); if (v) names.push(clean(v.v).toLowerCase()); }
        if (new Set(names).size !== names.length) { hasHeader = false; headerRows = []; dataStart = top; }
      }
    }

    // Label/value sheet without a header: first column text, second typed.
    let labelValue = false;
    if (!hasHeader && w === 2) {
      let t0 = 0, n = 0, typed1 = 0;
      for (let r = top; r <= b.r1; r++) {
        const a = at(r, b.c0), v = at(r, b.c1);
        if (a || v) n++;
        if (a && a.t === "string") t0++;
        if (v && v.t !== "string" && v.t !== "error") typed1++;
      }
      if (n >= 2 && t0 / n >= 0.8 && typed1 >= 1) labelValue = true;
    }

    if (dataStart > b.r1) return null; // header with no data rows

    const columns = [];
    const used = new Map();
    for (let c = b.c0; c <= b.c1; c++) {
      const parts = [];
      for (const r of headerRows) {
        const v = vat(r, c);
        const s = v && v.v !== null && v.v !== undefined ? clean(v.w ?? v.v) : "";
        if (s && parts[parts.length - 1] !== s) parts.push(s);
      }
      const col = colLetters(c);
      const data = [];
      for (let r = dataStart; r <= b.r1; r++) { const cell = at(r, c); if (cell) data.push(cell); }
      let name = parts.join(" / ");
      if (!name) name = labelValue ? (c === b.c0 ? "Label" : "Value") : `Column ${col}`;
      const n = (used.get(name) || 0) + 1;
      used.set(name, n);
      if (n > 1) name = `${name} (${n})`;
      const ty = typeColumn(data);
      const column = { name, col, type: ty.type, nonEmpty: data.length };
      if (ty.unit) column.unit = ty.unit;
      columns.push(column);
    }
    if (columns.every((c) => c.nonEmpty === 0)) return null;

    const range = `${colLetters(b.c0)}${hasHeader ? headerRows[0] : dataStart}:${colLetters(b.c1)}${b.r1}`;
    if (!hasHeader) {
      issues.push({
        level: "warning",
        message: labelValue
          ? "Label and value pairs with no header row; treated as a two-column table."
          : "Table with no clear header row; columns are named by their letters.",
        where: `${sheet.name}!${range}`,
      });
    }
    return {
      id: `${sheet.name}!${range}`,
      sheet: sheet.name,
      range,
      headerRow: hasHeader ? headerRows[headerRows.length - 1] : 0, // lowest header row: data starts right below
      columns,
      rows: b.r1 - dataStart + 1,
    };
  }
}
