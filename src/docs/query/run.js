// run(files, query) -> Result. Table queries go through a QueryBackend (JS runner today); cell, explain and
// whatif use the formula engine. Every number in a summary comes from here, never from a model.
import { getIndex, cellAt, K } from "./indexer.js";
import { jsBackend, loadTable, compactRanges } from "./runner.js";
import { explain, whatIf, publicValue, classifyFormula } from "../formula/index.js";
import { parseA1, colLetters, colIndex } from "../model/types.js";
import { fmtNum, fmtValue } from "./format.js";
import { serialToISO } from "./dates.js";
import { currencyUnit } from "../model/tables.js";

/** @typedef {{name:string, run:(table:any, query:any)=>any}} QueryBackend */

const empty = (kind, extra = {}) => ({ kind, columns: [], rows: [], totalRows: 0, sources: [], notes: [], ...extra });
const errorResult = (kind, message) => empty(kind, { error: message });

function pick(files, id) {
  const f = files.find((x) => x.id === id);
  if (f) return f;
  if (files.length === 1 && files[0].workbook) return files[0]; // a single workbook: tolerate a stale id
  return null;
}

// ---- labels for cells
export function labelOf(idx, ref) {
  if (!idx.labelByRef) {
    idx.labelByRef = new Map();
    for (const l of idx.labels) idx.labelByRef.set(l.ref, l.label);
  }
  const hit = idx.labelByRef.get(ref);
  if (hit) return hit;
  const i = ref.lastIndexOf("!");
  const sheet = ref.slice(0, i);
  const p = parseA1(ref.slice(i + 1));
  if (!p) return null;
  const t = idx.tables.find((x) => x.sheet === sheet && p.row >= x.dataStart && p.row <= x.dataEnd && p.col >= x.c0 && p.col <= x.c1);
  if (!t) return null;
  const col = t.columns[p.col - t.c0];
  const key = p.col !== t.c0 && t.columns[0].type === "text" ? cellAt(idx, sheet, p.row, t.c0) : null;
  return key && key.t === "string" && key.v ? `${col.name} (${key.v})` : col.name;
}

/** Cell value (engine value or cached) formatted the way the sheet shows it. */
export function formatCell(idx, ref, pv) {
  const i = ref.lastIndexOf("!");
  const p = parseA1(ref.slice(i + 1));
  const cell = p ? cellAt(idx, ref.slice(0, i), p.row, p.col) : null;
  const v = pv && "v" in pv ? pv.v : pv;
  if (v === null || v === undefined) return "(empty)";
  if (typeof v !== "number") return String(v);
  const z = cell?.z;
  if (cell?.t === "date" || (z && /[dy]{1,4}[-/. ]|mmm/i.test(String(z).replace(/"[^"]*"/g, "")) && cell?.t === "date")) return serialToISO(v);
  if (z && /%/.test(String(z).replace(/"[^"]*"/g, ""))) return fmtNum(v * 100) + "%";
  const u = currencyUnit(z);
  if (u) return fmtValue(v, { type: "currency", unit: u });
  return fmtNum(v);
}

function typeOfCell(cell) {
  if (!cell) return { type: "text" };
  if (cell.t === "date") return { type: "date" };
  if (cell.t === "boolean") return { type: "boolean" };
  if (cell.t === "string") return { type: "text" };
  if (cell.t === "number") {
    if (cell.z && /%/.test(String(cell.z).replace(/"[^"]*"/g, ""))) return { type: "percent", unit: "%" };
    const u = currencyUnit(cell.z);
    return u ? { type: "currency", unit: u } : { type: "number" };
  }
  return { type: "text" };
}

function normRef(idx, ref) {
  const s = String(ref).trim();
  if (!/!/.test(s)) {
    const n = idx.names.find((x) => x.name.toLowerCase() === s.toLowerCase());
    if (n) return { ref: n.ref, name: n.name };
    if (idx.file.workbook.sheets.length === 1) return { ref: `${idx.file.workbook.sheets[0].name}!${s.replace(/\$/g, "").toUpperCase()}` };
    return null;
  }
  const j = s.lastIndexOf("!");
  let sheet = s.slice(0, j);
  if (sheet.startsWith("'") && sheet.endsWith("'")) sheet = sheet.slice(1, -1).replace(/''/g, "'");
  const real = idx.sheetByLower.get(sheet.toLowerCase());
  if (!real) return null;
  return { ref: `${real}!${s.slice(j + 1).replace(/\$/g, "").toUpperCase()}` };
}

// ---- table queries
function findTable(idx, id) {
  const want = String(id).toLowerCase().replace(/\$/g, "");
  return idx.tables.find((t) => t.id.toLowerCase() === want) ?? null;
}

function describeFilters(filter = []) {
  return filter.map((f) => {
    const v = Array.isArray(f.value) ? f.value.join(f.op === "between" ? " and " : ", ") : f.value;
    return f.op === "=" ? `${f.col} is ${v}` : f.op === "between" ? `${f.col} between ${v}` : `${f.col} ${f.op} ${v}`;
  }).join(" and ");
}
const FN_WORD = { sum: "Total", avg: "Average", count: "Count", min: "Lowest", max: "Highest", median: "Median", count_distinct: "Distinct count" };

function tableSummary(info, q, res) {
  const cols = res.columns;
  const where = q.filter?.length ? ` where ${describeFilters(q.filter)}` : "";
  const fv = (v, c) => fmtValue(v, c);
  if (!res.totalRows) return `No rows match${where ? where.replace(" where", ":") : ""} in ${info.id}.`;
  const aggs = q.agg ?? [];
  if (aggs.length && !(q.group_by ?? []).length) {
    return aggs.map((a, i) => {
      const c = cols[i];
      const what = a.fn === "count" && !a.col ? "Number of rows" : `${FN_WORD[a.fn]} ${a.col ?? ""}`.trim();
      return `${what}${where}: ${fv(res.rows[0][i], c)}`;
    }).join("; ") + ".";
  }
  if (aggs.length || (q.group_by ?? []).length) {
    const g = (q.group_by ?? []).length;
    const aggCols = cols.slice(g);
    const dir = q.sort ? (q.sort.desc ? ", highest first" : ", lowest first") : "";
    const head = `${aggCols.map((c) => c.name).join(", ")} by ${cols.slice(0, g).map((c) => c.name).join(", ")}${where}${dir}`;
    const items = res.rows.slice(0, 5).map((r) => `${r.slice(0, g).join(" / ")} ${aggCols.map((c, i) => fv(r[g + i], c)).join(", ")}`);
    return `${head}: ${items.join("; ")}.`;
  }
  // plain rows
  const first = res.rows[0];
  const pairs = cols.slice(0, 8).map((c, i) => `${c.name} ${fv(first[i], c)}`).join(", ");
  const sortNote = q.sort ? `${q.sort.desc ? "Highest" : "Lowest"} by ${q.sort.by}${where}` : `First matching row${where}`;
  const more = res.rows.length > 1 ? `; ${res.rows.length - 1} more row${res.rows.length > 2 ? "s" : ""} listed` : "";
  return `${sortNote}: ${pairs}${more}.`;
}

function runTable(files, q, backend) {
  const parsed = pick(files, q.file);
  if (!parsed) return errorResult("table", `unknown file "${q.file}"`);
  if (!parsed.workbook) return errorResult("table", `"${parsed.name}" is a document, not a spreadsheet; use search`);
  const idx = getIndex(parsed);
  const info = findTable(idx, q.table);
  if (!info) return errorResult("table", `unknown table "${q.table}". Tables: ${idx.tables.map((t) => t.id).join(", ")}`);
  const tbl = loadTable(idx, info);
  let r;
  try { r = backend.run(tbl, q); } catch (e) { return errorResult("table", e.message); }
  const notes = [...r.notes];
  if (idx.filled) notes.push(`${parsed.name} had no saved values for ${idx.filled} formulas; they were recalculated here.`);
  if (r.stats && q.filter?.length) notes.push(`Based on ${r.stats.matched} of ${r.stats.scanned} rows.`);
  else if (r.stats && (q.agg ?? []).length) notes.push(`Based on ${r.stats.scanned} rows.`);
  const sources = compactRanges(info.sheet, r.used).map((ref) => ({ file: parsed.id, name: parsed.name, ref }));
  const res = {
    kind: "table", columns: r.columns, rows: r.rows.slice(0, 200), totalRows: r.totalRows, sources, notes,
  };
  res.summary = tableSummary(info, q, res);
  return res;
}

// ---- cell / explain
function runCell(files, q) {
  const parsed = pick(files, q.file);
  if (!parsed?.workbook) return errorResult("cell", `unknown spreadsheet "${q.file}"`);
  const idx = getIndex(parsed);
  const nr = normRef(idx, q.ref);
  if (!nr) return errorResult("cell", `unknown reference "${q.ref}"`);
  const notes = [];
  if (idx.filled) notes.push(`${parsed.name} had no saved values for ${idx.filled} formulas; they were recalculated here.`);
  const [a, b] = nr.ref.slice(nr.ref.lastIndexOf("!") + 1).split(":");
  const sheet = nr.ref.slice(0, nr.ref.lastIndexOf("!"));
  const pa = parseA1(a), pb = b ? parseA1(b) : pa;
  if (!pa || !pb) return errorResult("cell", `bad cell reference "${q.ref}"`);
  const source = [{ file: parsed.id, name: parsed.name, ref: nr.ref }];
  if (pa.row === pb.row && pa.col === pb.col) {
    const key = `${sheet}!${colLetters(pa.col)}${pa.row}`;
    const cell = cellAt(idx, sheet, pa.row, pa.col);
    const pv = idx.graph && idx.graph.formulas?.has(key) ? publicValue(idx.graph.vals.get(key)) : cell ? { t: cell.t, v: cell.v } : { t: "empty", v: null };
    const ty = typeOfCell(cell);
    const v = pv.t === "empty" ? null : pv.v;
    const label = labelOf(idx, key) ?? nr.name ?? null;
    const shown = formatCell(idx, key, pv);
    const fc = idx.graph?.formulas?.get(key);
    if (fc?.status) notes.push(`${key}: ${fc.reason}; showing the value saved in the file.`);
    let summary = `${label ? `${label} (${key})` : key} = ${shown}`;
    if (cell?.f) summary += `, calculated as =${cell.f}`;
    return {
      kind: "cell", columns: [{ name: label ?? key, ...ty }], rows: [[ty.type === "date" && typeof v === "number" ? serialToISO(v) : typeof v === "number" ? Math.round(v * 1e9) / 1e9 : v]], totalRows: 1, sources: source, notes, summary: summary + ".",
    };
  }
  const rows = [];
  const cols = [];
  for (let c = pa.col; c <= pb.col; c++) cols.push({ name: colLetters(c), type: "mixed" });
  for (let r = pa.row; r <= Math.min(pb.row, pa.row + 199); r++) {
    const row = [];
    for (let c = pa.col; c <= pb.col; c++) {
      const cell = cellAt(idx, sheet, r, c);
      row.push(cell ? (cell.t === "date" && typeof cell.v === "number" ? serialToISO(cell.v) : cell.v) : null);
    }
    rows.push(row);
  }
  const total = pb.row - pa.row + 1;
  if (total > rows.length) notes.push(`Showing the first ${rows.length} of ${total} rows.`);
  return { kind: "cell", columns: cols, rows, totalRows: total, sources: source, notes, summary: `${nr.ref}: ${total} rows by ${cols.length} columns.` };
}

function precedentText(idx, p) {
  const label = labelOf(idx, p.ref.includes(":") ? p.ref.split(":")[0] : p.ref);
  if (p.kind === "range") return `${p.ref}${label ? ` (${label.replace(/ \(.*\)$/, "")})` : ""}: ${p.nonEmpty} filled cells${p.sample?.length ? `, e.g. ${p.sample.slice(0, 3).map((s) => formatCell(idx, s.cell, s.value)).join(", ")}` : ""}`;
  return `${p.ref}${label ? ` (${label})` : ""} = ${formatCell(idx, p.ref, p.value)}${p.formula ? ` [=${p.formula}]` : ""}`;
}

function runExplain(files, q) {
  const parsed = pick(files, q.file);
  if (!parsed?.workbook) return errorResult("explain", `unknown spreadsheet "${q.file}"`);
  const idx = getIndex(parsed);
  const nr = normRef(idx, q.ref);
  if (!nr) return errorResult("explain", `unknown reference "${q.ref}"`);
  const ex = explain(idx.graph, nr.ref);
  if (ex.error) return errorResult("explain", ex.error);
  const notes = [];
  if (idx.filled) notes.push(`${parsed.name} had no saved values for ${idx.filled} formulas; they were recalculated here.`);
  if (ex.status) notes.push(`${ex.cell}: ${ex.reason}; showing the value saved in the file.`);
  const label = labelOf(idx, ex.cell) ?? nr.name ?? null;
  const head = `${label ? `${label} (${ex.cell})` : ex.cell} = ${formatCell(idx, ex.cell, ex.value)}`;
  let summary;
  if (!ex.formula) summary = `${head}. It is a typed-in value, not a formula.`;
  else {
    const nameBits = (ex.names ?? []).map((n) => {
      const hit = idx.names.find((x) => x.name === n);
      const lab = hit ? labelOf(idx, hit.ref) : null;
      return `${n}${hit ? ` = ${hit.ref}${lab ? ` (${lab})` : ""}` : ""}`;
    });
    summary = `${head}, calculated as =${ex.formula}. Inputs: ${ex.precedents.slice(0, 8).map((p) => precedentText(idx, p)).join("; ")}.` + (nameBits.length ? ` Named cells: ${nameBits.join("; ")}.` : "");
  }
  const rows = ex.precedents.map((p) => [p.ref, labelOf(idx, p.ref.split(":")[0]) ?? null, p.kind === "range" ? `${p.nonEmpty} cells` : formatCell(idx, p.ref, p.value), p.formula ? `=${p.formula}` : null]);
  const sources = [{ file: parsed.id, name: parsed.name, ref: ex.cell }, ...ex.precedents.slice(0, 12).map((p) => ({ file: parsed.id, name: parsed.name, ref: p.ref }))];
  return {
    kind: "explain", columns: [{ name: "cell", type: "text" }, { name: "label", type: "text" }, { name: "value", type: "text" }, { name: "formula", type: "text" }],
    rows, totalRows: rows.length, sources, notes, summary, explain: ex,
  };
}

// ---- what-if
function runWhatIf(files, q) {
  const parsed = pick(files, q.file);
  if (!parsed?.workbook) return errorResult("whatif", `unknown spreadsheet "${q.file}"`);
  const idx = getIndex(parsed);
  const set = {}, setDesc = [], bad = [];
  for (const [k, v] of Object.entries(q.set ?? {})) {
    const nr = normRef(idx, k);
    if (!nr) { bad.push(k); continue; }
    set[nr.ref] = v;
  }
  if (bad.length) return errorResult("whatif", `unknown cell${bad.length > 1 ? "s" : ""}: ${bad.join(", ")}`);
  if (!Object.keys(set).length) return errorResult("whatif", "nothing to change: `set` is empty");
  const watch = [];
  for (const w of q.watch ?? []) { const nr = normRef(idx, w); if (nr) watch.push(nr.ref); }
  let r = whatIf(idx.graph, { set, watch, top: 8 });
  let autoWatch = false;
  if (!watch.length) {
    // nothing named to watch: follow the labelled cells that change the most
    const named = r.topChanged.filter((c) => labelOf(idx, c.cell)).slice(0, 3).map((c) => c.cell);
    if (named.length) { watch.push(...named); autoWatch = true; r = whatIf(idx.graph, { set, watch, top: 8 }); }
  }
  const notes = [];
  if (autoWatch) notes.push("No output cell was named, so the cells that change the most are shown.");
  if (idx.filled) notes.push(`${parsed.name} had no saved values for ${idx.filled} formulas; they were recalculated here.`);
  for (const x of r.rejected ?? []) notes.push(`Ignored ${x.cell}: ${x.reason}.`);
  const seen = new Set();
  for (const c of r.cannotRecalc ?? []) {
    const k = `${c.kind}:${c.reason}`;
    if (seen.has(k) && seen.size > 5) continue;
    seen.add(k);
    if (notes.length < 8) notes.push(`${c.cell} could not be recalculated (${c.reason}).`);
  }
  const sets = [];
  for (const [k, v] of Object.entries(set)) {
    const old = idx.graph.vals.get(k);
    const lab = labelOf(idx, k);
    const oldPv = publicValue(old);
    sets.push({ ref: k, label: lab ?? null, value: formatCell(idx, k, { v }), before: formatCell(idx, k, oldPv) });
    setDesc.push(`${lab ? `${lab} (${k})` : k} = ${formatCell(idx, k, typeof v === "number" ? { v } : { v })} (was ${formatCell(idx, k, oldPv)})`);
  }
  const lines = [];
  const rows = [];
  const outputs = []; // structured twin of `lines`, so a sharer never has to parse the text
  for (const k of watch) {
    const b = r.before[k], a = r.after[k];
    const lab = labelOf(idx, k);
    const delta = typeof b?.v === "number" && typeof a?.v === "number" ? a.v - b.v : null;
    rows.push([k, lab, formatCell(idx, k, b), formatCell(idx, k, a), delta === null ? null : fmtNum(delta)]);
    outputs.push({ ref: k, label: lab ?? null, after: formatCell(idx, k, a), before: formatCell(idx, k, b), error: a?.t === "error" ? String(a.v) : null, change: delta === null ? null : `${delta >= 0 ? "+" : ""}${fmtNum(delta)}` });
    if (a?.t === "error") lines.push(`${lab ?? k} (${k}) becomes the error ${a.v}`);
    else lines.push(`${lab ?? k} (${k}) goes from ${formatCell(idx, k, b)} to ${formatCell(idx, k, a)}${delta === null ? "" : ` (change ${delta >= 0 ? "+" : ""}${fmtNum(delta)})`}`);
  }
  for (const c of r.topChanged.filter((x) => !watch.includes(x.cell)).slice(0, 5)) {
    rows.push([c.cell, labelOf(idx, c.cell), formatCell(idx, c.cell, c.before), formatCell(idx, c.cell, c.after), c.delta === null ? null : fmtNum(c.delta)]);
  }
  const summary = `If ${setDesc.join(" and ")}: ${lines.length ? lines.join("; ") : `${r.changedCount} cells change`}.`;
  const sources = [...Object.keys(set), ...watch].map((ref) => ({ file: parsed.id, name: parsed.name, ref }));
  return {
    kind: "whatif",
    columns: [{ name: "cell", type: "text" }, { name: "label", type: "text" }, { name: "before", type: "text" }, { name: "after", type: "text" }, { name: "change", type: "text" }],
    rows, totalRows: rows.length, sources, notes, summary,
    whatif: { sets, outputs, changedCount: r.changedCount, before: r.before, after: r.after, changed: r.topChanged, cannotRecalc: r.cannotRecalc ?? [] },
  };
}

/**
 * Run one query. `files` are ParsedFile objects (enabled ones). Never throws; failures set `error`.
 * @param {import("../model/types.js").ParsedFile[]} files
 * @param {import("../api.js").Query} query
 * @param {{backend?: QueryBackend}} [opts]
 * @returns {import("../api.js").Result}
 */
export function run(files, query, opts = {}) {
  const backend = opts.backend ?? jsBackend;
  try {
    // reuse a formula graph the caller already built (opts.graph(fileId)); the cache is the fallback
    if (typeof opts.graph === "function") for (const f of files) if (f.workbook) getIndex(f, opts.graph(f.id) ?? null);
    switch (query?.kind) {
      case "table": return runTable(files, query, backend);
      case "cell": return runCell(files, query);
      case "explain": return runExplain(files, query);
      case "whatif": return runWhatIf(files, query);
      case "search": return errorResult("search", "search queries are answered by the search module (pocagiDocs.search), not run()");
      default: return errorResult(String(query?.kind ?? "unknown"), `unknown query kind "${query?.kind}"`);
    }
  } catch (e) {
    return errorResult(query?.kind ?? "unknown", `could not run the query: ${e.message}`);
  }
}
