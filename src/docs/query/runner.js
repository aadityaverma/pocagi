// The JS table runner: filter, group, aggregate, sort, limit over one detected table.
// Implements QueryBackend ({run(table, query)}); a DuckDB backend could be added later behind the same shape.
import { parseLooseNumber } from "./text.js";
import { serialToISO, isoToSerial, serialParts } from "./dates.js";
import { cellAt, TOTAL_ROW, colLetters } from "./indexer.js";

const round = (x) => (typeof x === "number" ? Math.round(x * 1e6) / 1e6 : x);
const lc = (s) => String(s ?? "").toLowerCase().replace(/\s+/g, " ").trim();
const nk = (s) => lc(s).replace(/[^a-z0-9%]+/g, "");

/**
 * @typedef {Object} LoadedTable
 * @property {any} info   indexer table info
 * @property {{r:number, v:any[]}[]} rows   v[i] is the raw cell value of column i (number|string|boolean|null)
 * @property {any} idx    file index
 *
 * @typedef {Object} BackendResult
 * @property {{name:string,type:string,unit?:string}[]} columns
 * @property {any[][]} rows
 * @property {number} totalRows
 * @property {Map<number, Set<number>>} used   column index (sheet) -> rows used
 * @property {string[]} notes
 * @property {{matched:number, scanned:number}} stats
 */

/** Read a table's cells once. */
export function loadTable(idx, info) {
  const rows = [];
  for (let r = info.dataStart; r <= info.dataEnd; r++) {
    const v = info.columns.map((c) => {
      const cell = cellAt(idx, info.sheet, r, c.idx);
      if (!cell || cell.t === "empty" || cell.t === "error") return null;
      return cell.v === "" ? null : cell.v;
    });
    if (v.every((x) => x === null)) continue;
    rows.push({ r, v });
  }
  return { info, rows, idx };
}

/** Row numbers (sheet rows) a table query's filter matches, total rows excluded the way the runner does. */
export function matchedRows(tbl, q) {
  const { info } = tbl;
  const filters = (q.filter ?? []).map((f) => makeFilter(info, f, []));
  const wantsTotal = (q.filter ?? []).some((f) => typeof f.value === "string" && TOTAL_ROW.test(f.value));
  const out = [];
  for (const row of tbl.rows) {
    if (info.totalRows.has(row.r) && !wantsTotal) continue;
    if (filters.every((f) => f.test(row.v))) out.push(row);
  }
  return out;
}

/** Find a column by name: exact, then case/space/punctuation-insensitive. */
export function findColumn(info, name) {
  const want = nk(name);
  return info.columns.findIndex((c) => nk(c.name) === want) >= 0
    ? info.columns.findIndex((c) => nk(c.name) === want)
    : info.columns.findIndex((c) => nk(c.name).startsWith(want) && want.length >= 3);
}

function colRange(info, spec) {
  const m = /^(.+?)\s*:\s*(.+)$/.exec(spec);
  if (!m) return null;
  const a = findColumn(info, m[1]), b = findColumn(info, m[2]);
  if (a < 0 || b < 0) return null;
  const lo = Math.min(a, b), hi = Math.max(a, b);
  return { from: lo, to: hi, idxs: Array.from({ length: hi - lo + 1 }, (_, i) => lo + i) };
}

const NUMERIC = new Set(["number", "currency", "percent"]);

function numOf(v, stat) {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = parseLooseNumber(v);
    if (n !== null) { stat.textNumbers++; return n; }
    stat.nonNumeric++;
  }
  return null;
}

function compare(a, b) {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  if (typeof a === "number" && typeof b === "number") return a - b;
  return String(a).localeCompare(String(b), "en", { numeric: true, sensitivity: "base" });
}

function makeFilter(info, f, notes) {
  const ci = findColumn(info, f.col);
  if (ci < 0) throw new Error(`unknown column "${f.col}" in ${info.id}. Columns: ${info.columns.map((c) => c.name).join(", ")}`);
  const col = info.columns[ci];
  const isDate = col.type === "date";
  const coerce = (x) => {
    if (isDate && typeof x === "string") { const s = isoToSerial(x); if (s !== null) return s; }
    return x;
  };
  const op = f.op;
  const val = Array.isArray(f.value) ? f.value.map(coerce) : coerce(f.value);
  const numericCol = NUMERIC.has(col.type) || isDate;
  const get = (v) => {
    const x = v[ci];
    if (x === null) return null;
    if (numericCol && typeof x === "string") { const n = parseLooseNumber(x); return n === null ? x : n; }
    return x;
  };
  const eq = (x, y) => (typeof x === "number" && typeof y === "number" ? Math.abs(x - y) < 1e-9 : lc(x) === lc(y));
  const num = (y) => (typeof y === "number" ? y : parseLooseNumber(y));
  let test;
  switch (op) {
    case "=": test = (x) => x !== null && (eq(x, val) || (typeof x === "number" && num(val) !== null && eq(x, num(val)))); break;
    case "!=": test = (x) => x === null || !eq(x, val); break;
    case ">": case ">=": case "<": case "<=": {
      const y = num(val);
      if (y === null) throw new Error(`filter ${f.col} ${op} needs a number`);
      test = (x) => { const n = typeof x === "number" ? x : null; return n !== null && (op === ">" ? n > y : op === ">=" ? n >= y : op === "<" ? n < y : n <= y); };
      break;
    }
    case "contains": test = (x) => x !== null && lc(x).includes(lc(val)); break;
    case "in": {
      const list = Array.isArray(val) ? val : [val];
      test = (x) => x !== null && list.some((y) => eq(x, y));
      break;
    }
    case "between": {
      if (!Array.isArray(val) || val.length !== 2) throw new Error("between needs [low, high]");
      const lo = num(val[0]), hi = num(val[1]);
      if (lo === null || hi === null) throw new Error("between needs two numbers or dates");
      test = (x) => typeof x === "number" && x >= Math.min(lo, hi) && x <= Math.max(lo, hi);
      break;
    }
    default: throw new Error(`unknown filter op "${op}"`);
  }
  return { ci, test: (v) => test(get(v)) };
}

const GRAN = /^(.+?):(month|quarter|year)$/i;
function groupKey(info, spec) {
  const g = GRAN.exec(spec);
  const ci = findColumn(info, g ? g[1] : spec);
  if (ci < 0) throw new Error(`unknown column "${spec}" in group_by. Columns: ${info.columns.map((c) => c.name).join(", ")}`);
  const col = info.columns[ci];
  if (g && col.type === "date") {
    const gran = g[2].toLowerCase();
    return {
      ci, name: `${col.name} (${gran})`, type: "text", sortable: true,
      key: (v) => {
        const x = v[ci];
        if (typeof x !== "number") return null;
        const p = serialParts(x);
        return gran === "year" ? String(p.y) : gran === "quarter" ? `${p.y}-Q${Math.ceil(p.m / 3)}` : `${p.y}-${String(p.m).padStart(2, "0")}`;
      },
    };
  }
  return { ci, name: col.name, type: col.type, unit: col.unit, key: (v) => v[ci] ?? null };
}

function aggName(a) { return a.col ? `${a.fn}(${a.col})` : a.fn; }

/** @returns {BackendResult} */
export function runTableQuery(tbl, q) {
  const { info } = tbl;
  const notes = [];
  const used = new Map(); // column index -> Set(rows)
  const touch = (ci, r) => { let s = used.get(ci); if (!s) used.set(ci, (s = new Set())); s.add(r); };
  const stat = { textNumbers: 0, nonNumeric: 0 };

  const filters = (q.filter ?? []).map((f) => makeFilter(info, f, notes));
  const wantsTotal = (q.filter ?? []).some((f) => typeof f.value === "string" && TOTAL_ROW.test(f.value));
  let skippedTotal = 0;
  const matched = [];
  for (const row of tbl.rows) {
    if (info.totalRows.has(row.r) && !wantsTotal) { skippedTotal++; continue; }
    let ok = true;
    for (const f of filters) { if (!f.test(row.v)) { ok = false; break; } }
    if (ok) matched.push(row);
  }
  for (const f of filters) for (const row of tbl.rows) if (wantsTotal || !info.totalRows.has(row.r)) touch(info.columns[f.ci].idx, row.r);
  if (skippedTotal) notes.push(`Left out ${skippedTotal === 1 ? "the total row" : skippedTotal + " total rows"} so it is not counted twice.`);
  const stats = { matched: matched.length, scanned: tbl.rows.length };

  const aggs = q.agg ?? [];
  const groupBy = (q.group_by ?? []).map((g) => groupKey(info, g));
  const limit = Math.min(200, Math.max(1, q.limit ?? 20));
  let columns, out;

  if (!aggs.length && !groupBy.length) {
    // plain rows
    columns = info.columns.map((c) => ({ name: c.name, type: c.type, ...(c.unit ? { unit: c.unit } : {}) }));
    out = matched.map((row) => ({ r: row.r, v: row.v, cells: info.columns.map((c, i) => outVal(row.v[i], c.type)) }));
    if (q.sort) {
      const si = columns.findIndex((c) => nk(c.name) === nk(q.sort.by));
      if (si < 0) throw new Error(`cannot sort by "${q.sort.by}". Columns: ${columns.map((c) => c.name).join(", ")}`);
      const sgn = q.sort.desc ? -1 : 1;
      const raw = (o) => o.v[si];
      out.sort((a, b) => {
        const x = raw(a), y = raw(b);
        if (x === null || y === null) return compare(x, y);
        return sgn * compare(x, y);
      });
    }
    const totalRows = out.length;
    const shown = out.slice(0, limit);
    info.columns.forEach((c, i) => { for (const o of shown) touch(c.idx, o.r); });
    if (totalRows > limit) notes.push(`Showing ${limit} of ${totalRows} matching rows.`);
    return { columns, rows: shown.map((o) => o.cells), totalRows, used, notes, stats, rowNumbers: shown.map((o) => o.r) };
  }

  // aggregate
  const specs = (aggs.length ? aggs : [{ fn: "count" }]).map((a) => {
    if (a.fn !== "count" && !a.col) throw new Error(`${a.fn} needs a column`);
    let cols = null;
    let col = null;
    if (a.col) {
      const range = colRange(info, a.col);
      if (range) cols = range.idxs;
      else {
        const ci = findColumn(info, a.col);
        if (ci < 0) throw new Error(`unknown column "${a.col}" in agg. Columns: ${info.columns.map((c) => c.name).join(", ")}`);
        cols = [ci];
      }
      col = info.columns[cols[0]];
      if (a.fn !== "count" && a.fn !== "count_distinct" && cols.every((ci) => info.columns[ci].type === "text")) {
        throw new Error(`column "${a.col}" is text; ${a.fn} needs a numeric column`);
      }
    }
    const type = ["count", "count_distinct"].includes(a.fn) ? "number" : (["min", "max"].includes(a.fn) && col?.type === "date" ? "date" : col?.type === "text" ? "number" : col?.type ?? "number");
    return { ...a, cols, name: aggName(a), type: type === "mixed" ? "number" : type, unit: col?.unit };
  });

  const groups = new Map();
  for (const row of matched) {
    const keyVals = groupBy.map((g) => g.key(row.v));
    const key = JSON.stringify(keyVals);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { keyVals, rows: [] }));
    g.rows.push(row);
  }
  if (!groupBy.length && !groups.size) groups.set("[]", { keyVals: [], rows: [] });

  // the values an aggregate looks at: non-empty cells, and for numeric aggregates only cells that read as numbers
  const collect = (spec, rows) => {
    const vals = [];
    for (const row of rows) for (const ci of spec.cols) {
      const x = row.v[ci];
      if (x === null) continue;
      if (spec.fn === "count") vals.push(1);
      else if (spec.fn === "count_distinct") vals.push(typeof x === "string" ? lc(x) : x);
      else if (spec.fn === "min" || spec.fn === "max") {
        const n = typeof x === "number" ? x : (info.columns[ci].type === "text" ? x : numOf(x, stat));
        if (n !== null) vals.push(n);
      } else { const n = numOf(x, stat); if (n !== null) vals.push(n); }
    }
    return vals;
  };
  const evalAgg = (spec, rows) => {
    if (spec.fn === "count" && !spec.cols) return rows.length;
    const vals = collect(spec, rows);
    switch (spec.fn) {
      case "count": return vals.length;
      case "count_distinct": return new Set(vals).size;
      case "sum": return vals.reduce((a, b) => a + b, 0);
      case "avg": return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
      case "min": return vals.length ? vals.reduce((a, b) => (compare(a, b) <= 0 ? a : b)) : null;
      case "max": return vals.length ? vals.reduce((a, b) => (compare(a, b) >= 0 ? a : b)) : null;
      case "median": {
        if (!vals.length) return null;
        const s = vals.slice().sort((a, b) => a - b), m = s.length >> 1;
        return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
      }
      default: throw new Error(`unknown aggregate "${spec.fn}"`);
    }
  };
  /** How many values stand behind each aggregate of a group (what a privacy policy must count). */
  const validCounts = (rows) => specs.map((s) => (s.fn === "count" && !s.cols ? rows.length : collect(s, rows).length));

  columns = [
    ...groupBy.map((g) => ({ name: g.name, type: g.type, ...(g.unit ? { unit: g.unit } : {}) })),
    ...specs.map((s) => ({ name: s.name, type: s.type, ...(s.unit ? { unit: s.unit } : {}) })),
  ];
  let table = [];
  for (const g of groups.values()) {
    table.push({ cells: [...g.keyVals.map((k, i) => outVal(k, groupBy[i].type)), ...specs.map((s) => outVal(round(evalAgg(s, g.rows)), s.type))], rows: g.rows, keyVals: g.keyVals });
  }
  if (!q.sort && groupBy.length) {
    // chronological / alphabetical group order when the key is a date or a period
    if (groupBy.some((g) => g.type === "date" || g.sortable)) table.sort((a, b) => compare(a.keyVals[0], b.keyVals[0]));
  }
  if (q.sort) {
    const si = columns.findIndex((c) => nk(c.name) === nk(q.sort.by) || nk(c.name) === nk(q.sort.by).replace(/\(\)$/, ""));
    if (si < 0) throw new Error(`cannot sort by "${q.sort.by}". Columns: ${columns.map((c) => c.name).join(", ")}`);
    const sgn = q.sort.desc ? -1 : 1;
    const rawOf = (t) => (si < groupBy.length ? t.keyVals[si] : t.cells[si]);
    table.sort((a, b) => {
      const x = rawOf(a), y = rawOf(b);
      if (x === null || y === null) return compare(x, y);
      return sgn * compare(x, y);
    });
  }
  const totalRows = table.length;
  const shown = table.slice(0, limit);
  // the rows behind what is shown
  for (const t of shown) for (const row of t.rows) {
    for (const g of groupBy) touch(info.columns[g.ci].idx, row.r);
    for (const s of specs) for (const ci of s.cols ?? []) touch(info.columns[ci].idx, row.r);
  }
  if (totalRows > limit) notes.push(`Showing ${limit} of ${totalRows} groups.`);
  if (stat.textNumbers) notes.push(`${stat.textNumbers} cells stored as text were read as numbers.`);
  if (stat.nonNumeric) notes.push(`${stat.nonNumeric} non-numeric cells were ignored.`);
  // per shown group: the sheet rows behind it and how many values stand behind each aggregate (for privacy policies)
  const groupMeta = shown.map((t) => ({ rows: t.rows.map((r) => r.r), n: t.rows.length, valid: validCounts(t.rows) }));
  return { columns, rows: shown.map((t) => t.cells), totalRows, used, notes, stats, groupMeta };
}

function outVal(v, type) {
  if (v === null || v === undefined) return null;
  if (type === "date" && typeof v === "number") return serialToISO(v);
  return typeof v === "number" ? round(v) : v;
}

/** The only backend today. */
export const jsBackend = { name: "js", run: (table, query) => runTableQuery(table, query) };

// ---- ranges for citations
function runsOf(rows) {
  const a = [...rows].sort((x, y) => x - y);
  const runs = [];
  for (const r of a) {
    const last = runs[runs.length - 1];
    if (last && r === last[1] + 1) last[1] = r; else runs.push([r, r]);
  }
  return runs;
}

/** Merge used (column -> rows) into compact A1 ranges on a sheet. */
export function compactRanges(sheet, used, maxRunsPerColumn = 6) {
  const byCol = [...used.entries()].sort((a, b) => a[0] - b[0]).map(([ci, rows]) => {
    let runs = runsOf(rows);
    if (runs.length > maxRunsPerColumn) runs = [[runs[0][0], runs[runs.length - 1][1]]];
    return { ci, key: JSON.stringify(runs), runs };
  });
  const out = [];
  for (let i = 0; i < byCol.length; ) {
    let j = i;
    while (j + 1 < byCol.length && byCol[j + 1].key === byCol[i].key && byCol[j + 1].ci === byCol[j].ci + 1) j++;
    for (const [r0, r1] of byCol[i].runs) {
      const a = `${colLetters(byCol[i].ci)}${r0}`, b = `${colLetters(byCol[j].ci)}${r1}`;
      out.push(`${sheet}!${a === b ? a : a + ":" + b}`);
    }
    i = j + 1;
  }
  return out;
}
