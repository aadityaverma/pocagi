// Function table for the formula engine: fast-formula-parser's own functions,
// @formulajs/formulajs for the ones the parser leaves as empty stubs, and a few
// shims (XLOOKUP, RANK -> RANK.EQ).
//
// Rules (learned in the W0.2 trial):
//  - never let formulajs override a function the parser implements (it broke IF);
//  - fast-formula-parser registers 342 names but ~62 are empty stubs (MAX, MIN,
//    SUMIFS, COUNTIFS, MATCH, NPV, IRR, PMT ...). `supportedFunctions()` only lists
//    names that really return something; the coverage test depends on that.
//  - the parser's lexer drops dots from function names ("RANK.EQ" -> "RANKEQ"),
//    so every name here is stored without dots.
import FormulaParser from "fast-formula-parser";
import FormulaError from "fast-formula-parser/formulas/error.js";
import ReferenceFunctions from "fast-formula-parser/formulas/functions/reference.js";
import * as formulajs from "@formulajs/formulajs";

export { FormulaError, FormulaParser };

const ERROR_BY_TEXT = {
  "#DIV/0!": FormulaError.DIV0,
  "#N/A": FormulaError.NA,
  "#NAME?": FormulaError.NAME,
  "#NUM!": FormulaError.NUM,
  "#REF!": FormulaError.REF,
  "#VALUE!": FormulaError.VALUE,
  "#NULL!": FormulaError.NULL,
};

/** Error text ("#DIV/0!") -> FormulaError; unknown text -> #VALUE!. */
export function errorFromText(text) {
  return ERROR_BY_TEXT[text] || FormulaError.VALUE;
}

export const normName = (n) => String(n).toUpperCase().replace(/\./g, "");

const DAY_MS = 86400000;
const EPOCH_OFFSET = 25569; // days between 1899-12-30 and 1970-01-01

function dateToSerial(d) {
  const x = d.getTime() / DAY_MS + EPOCH_OFFSET;
  if (Number.isNaN(x)) return FormulaError.VALUE;
  const r = Math.round(x);
  return Math.abs(x - r) < 1e-9 ? r : x;
}

/** Map one formulajs result into parser-land: Date -> serial, Error -> FormulaError. */
function fixResult(r) {
  if (r instanceof FormulaError) return r;
  if (r instanceof Error) return errorFromText(r.message);
  if (r instanceof Date) return dateToSerial(r);
  if (Array.isArray(r)) return r.map((x) => (Array.isArray(x) ? x.map(fixResult) : fixResult(x)));
  return r;
}

const argValue = (a) => (a && typeof a === "object" && "value" in a ? (a.omitted ? undefined : a.value) : a);

function wrapFormulajs(name) {
  const fn = formulajs[name];
  return (...args) => {
    const vals = args.map(argValue).map((v) => (v instanceof FormulaError ? new Error(v.error) : v));
    try {
      return fixResult(fn(...vals));
    } catch (e) {
      return FormulaError.VALUE;
    }
  };
}

// ---- INDEX keeps its sheet ---------------------------------------------------
// fast-formula-parser's INDEX returns {ref: {row, col}} for a single cell and
// drops the sheet, so INDEX(Data!B1:B9, 2) on another sheet read the formula's
// own sheet (found by lane G on cross-sheet INDEX/MATCH). Put the sheet back.

const nativeIndex = ReferenceFunctions.INDEX;

function sheetOf(ranges) {
  if (ranges?.ref?.sheet) return ranges.ref.sheet;
  const first = ranges?.refs?.find?.((r) => r?.ref?.sheet);
  return first?.ref?.sheet;
}

/** INDEX that keeps the source sheet on a returned cell reference. */
export function indexKeepingSheet(context, ranges, ...rest) {
  const sheet = sheetOf(ranges);
  let area = 0;
  if (ranges?.refs && rest[2] != null) {
    const v = context.utils.extractRefValue(rest[2]);
    area = Math.max(0, Math.trunc(Number(v.val)) - 1);
  }
  const areaSheet = ranges?.refs?.[area]?.ref?.sheet ?? sheet;
  const out = nativeIndex(context, ranges, ...rest);
  if (out && out.ref && areaSheet && out.ref.sheet === undefined) out.ref.sheet = areaSheet;
  return out;
}

// ---- XLOOKUP shim ---------------------------------------------------------

const isEmpty = (v) => v === null || v === undefined;
const flat = (a) => (Array.isArray(a) ? a.flat() : [a]);

function wildcardRe(p) {
  const s = String(p).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/~\*/g, "\u0001").replace(/~\?/g, "\u0002").replace(/\*/g, ".*").replace(/\?/g, ".").replace(/\u0001/g, "\\*").replace(/\u0002/g, "\\?");
  return new RegExp(`^${s}$`, "i");
}

function sameKind(a, b) {
  return typeof a === typeof b;
}

function eq(a, b) {
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

/** XLOOKUP(lookup, lookup_array, return_array, [if_not_found], [match_mode], [search_mode]). Scalar/1-D results only. */
function xlookup(...args) {
  const raw = args.map((a) => (a && typeof a === "object" && "value" in a ? a : { value: a }));
  const [lv, la, ra, nf, mm, sm] = raw;
  for (const a of [lv, la, ra]) if (a.value instanceof FormulaError) return a.value;
  if (!la || !ra || la.omitted || ra.omitted) return FormulaError.VALUE;
  const key = lv.value;
  const lookup = la.value;
  const ret = ra.value;
  const mode = mm && !mm.omitted ? Number(mm.value) : 0;
  const search = sm && !sm.omitted ? Number(sm.value) : 1;
  const rows = Array.isArray(lookup) ? lookup : [[lookup]];
  const vertical = rows.length > 1 || rows[0].length === 1;
  if (rows.length > 1 && rows[0].length > 1) return FormulaError.VALUE;
  const vec = flat(rows);
  const retRows = Array.isArray(ret) ? ret : [[ret]];
  const n = vec.length;
  if ((vertical ? retRows.length : retRows[0].length) !== n) return FormulaError.VALUE;
  const order = [];
  for (let i = 0; i < n; i++) order.push(i);
  if (search < 0) order.reverse();
  let hit = -1;
  const wild = mode === 2 && typeof key === "string";
  const re = wild ? wildcardRe(key) : null;
  for (const i of order) {
    const v = vec[i];
    if (wild ? typeof v === "string" && re.test(v) : sameKind(v, key) && eq(v, key) && !isEmpty(v)) { hit = i; break; }
    if (isEmpty(v) && isEmpty(key)) { hit = i; break; }
  }
  if (hit < 0 && (mode === -1 || mode === 1)) {
    let best = -1;
    for (const i of order) {
      const v = vec[i];
      if (!sameKind(v, key) || isEmpty(v)) continue;
      const ok = mode === -1 ? v < key : v > key;
      if (ok && (best < 0 || (mode === -1 ? v > vec[best] : v < vec[best]))) best = i;
    }
    hit = best;
  }
  if (hit < 0) {
    if (nf && !nf.omitted) return nf.value;
    return FormulaError.NA;
  }
  if (vertical) {
    const row = retRows[hit];
    return row.length === 1 ? row[0] : [row];
  }
  const col = retRows.map((r) => r[hit]);
  return col.length === 1 ? col[0] : col.map((x) => [x]);
}

// ---- table ----------------------------------------------------------------

let cache = null;

/** @returns {{functions: Object, native: Set<string>, supported: Set<string>}} */
export function functionTable() {
  if (cache) return cache;
  const probe = new FormulaParser();
  const native = new Set(probe.supportedFunctions());
  const functions = {};
  const supported = new Set(native);
  for (const k of Object.keys(formulajs)) {
    if (!/^[A-Z][A-Z0-9.]*$/.test(k) || typeof formulajs[k] !== "function") continue;
    const n = normName(k);
    if (native.has(n) || functions[n]) continue;
    functions[n] = wrapFormulajs(k);
    supported.add(n);
  }
  if (!native.has("RANK") && typeof formulajs.RANKEQ === "function") {
    functions.RANK = wrapFormulajs("RANKEQ");
    supported.add("RANK");
  }
  functions.XLOOKUP = xlookup;
  supported.add("XLOOKUP");
  functions.INDEX = indexKeepingSheet;
  cache = { functions, native, supported };
  return cache;
}

/** Sorted names (no dots, upper case) of every function the engine can really evaluate. */
export function supportedFunctions() {
  return [...functionTable().supported].sort();
}

// ---- formula classification ----------------------------------------------

/** Remove string literals so function names inside text are not seen. */
export function stripStrings(f) {
  return f.replace(/"(?:[^"]|"")*"/g, '""');
}

/** Distinct function names (normalised) a formula calls. */
export function functionsIn(f) {
  const out = new Set();
  for (const m of stripStrings(f).matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\s*\(/g)) out.add(normName(m[1].replace(/^_xl(fn|ws)\./i, "")));
  return [...out];
}

/** Functions whose dependencies cannot be seen statically. */
export const DEPENDENCY_HIDING = new Set(["INDIRECT", "OFFSET", "HYPERLINK", "CELL", "INFO", "GETPIVOTDATA", "RTD", "WEBSERVICE", "FILTERXML"]);
/** Dynamic-array / lambda functions: spill results the engine cannot represent. */
export const DYNAMIC_ARRAY = new Set([
  "FILTER", "SORT", "SORTBY", "UNIQUE", "SEQUENCE", "RANDARRAY", "LET", "LAMBDA", "MAP", "REDUCE", "SCAN", "BYROW", "BYCOL",
  "MAKEARRAY", "TEXTSPLIT", "VSTACK", "HSTACK", "TOCOL", "TOROW", "WRAPROWS", "WRAPCOLS", "TAKE", "DROP", "EXPAND", "CHOOSEROWS",
  "CHOOSECOLS", "XMATCH", "GROUPBY", "PIVOTBY", "ARRAYTOTEXT",
]);
/** Change on every recalculation in Excel; cached values are kept. */
export const VOLATILE = new Set(["NOW", "TODAY", "RAND", "RANDBETWEEN"]);

/**
 * Decide whether a formula can be recalculated.
 * @returns {null | {status: "unsupported"|"volatile", reason: string}}
 */
export function classifyFormula(f) {
  const bare = stripStrings(f);
  if (/\[\d+\]|'[^']*\[[^\]]+\][^']*'!|\[[^\]]+\]\w*!/.test(bare)) return { status: "unsupported", reason: "external workbook link" };
  if (/[A-Za-z0-9_]\[|\[#/.test(bare)) return { status: "unsupported", reason: "structured table reference" };
  if (/[A-Za-z]{1,3}\$?\d+#|\)#/.test(bare)) return { status: "unsupported", reason: "spilled-range reference (#)" };
  if (/(?:^|[^A-Za-z0-9_'.])'?[A-Za-z0-9_ ]+'?:'?[A-Za-z0-9_ ]+'?!/.test(bare)) return { status: "unsupported", reason: "3-D sheet reference" };
  const fns = functionsIn(f);
  for (const n of fns) if (DEPENDENCY_HIDING.has(n)) return { status: "unsupported", reason: `${n} hides its dependencies` };
  for (const n of fns) if (DYNAMIC_ARRAY.has(n)) return { status: "unsupported", reason: `${n} is a dynamic-array/lambda function` };
  const { supported } = functionTable();
  const missing = fns.filter((n) => !supported.has(n) && !VOLATILE.has(n));
  if (missing.length) return { status: "unsupported", reason: `function not implemented: ${missing.join(", ")}` };
  for (const n of fns) if (VOLATILE.has(n)) return { status: "volatile", reason: `${n} is volatile; cached value kept` };
  return null;
}
