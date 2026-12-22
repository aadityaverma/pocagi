// Excel and CSV ingestion (lane A). SheetJS CE reads the file; we keep only
// plain JSON in the shapes of model/types.js. Nothing in the file is ever evaluated.

import * as XLSX from "xlsx";
import { LIMITS, MODEL_VERSION, ParseError, contentId, colLetters, parseA1 } from "../model/types.js";
import { detectTables } from "../model/tables.js";
import { checkZip } from "./zip_guard.js";

/** True when bytes start with the zip local-file-header magic "PK\x03\x04" (or an empty-zip "PK\x05\x06"). */
export function looksLikeZip(bytes) {
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 3 || bytes[2] === 5);
}

/** True when bytes start with the OLE2/CFB magic (legacy .xls, or a password-protected OOXML file). */
export function looksLikeCfb(bytes) {
  const m = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
  return bytes.length >= 8 && m.every((b, i) => bytes[i] === b);
}

/** True when a CFB container holds an "EncryptedPackage" stream (Excel's password protection). */
export function cfbIsEncryptedPackage(bytes) {
  const needle = "EncryptedPackage";
  const n = needle.length;
  outer: for (let i = 0; i + n * 2 <= bytes.length; i++) {
    if (bytes[i] !== 0x45 || bytes[i + 1] !== 0) continue; // "E\0"
    for (let k = 1; k < n; k++) {
      if (bytes[i + k * 2] !== needle.charCodeAt(k) || bytes[i + k * 2 + 1] !== 0) continue outer;
    }
    return true;
  }
  return false;
}


const EXTERNAL_REF = /\[\d+\]|\[[^\]]*\.(?:xls[xmbt]?|csv)\]/i;

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new ParseError("Expected the file's bytes.", "unsupported");
}

/** Pick the delimiter that splits the first lines most consistently. */
export function sniffDelimiter(text) {
  const lines = [];
  let line = "", q = false;
  for (let i = 0; i < text.length && lines.length < 20; i++) {
    const ch = text[i];
    if (ch === '"') q = !q;
    if (!q && (ch === "\n" || ch === "\r")) { if (line.trim()) lines.push(line); line = ""; if (ch === "\r" && text[i + 1] === "\n") i++; }
    else line += ch;
  }
  if (line.trim() && lines.length < 20) lines.push(line);
  let best = ",", bestScore = 0;
  for (const d of [",", ";", "\t", "|"]) {
    const counts = lines.map((l) => {
      let n = 0, inq = false;
      for (const ch of l) { if (ch === '"') inq = !inq; else if (!inq && ch === d) n++; }
      return n;
    });
    const min = Math.min(...counts, Infinity);
    if (!counts.length || min < 1) continue;
    const score = min * (counts.every((c) => c === counts[0]) ? 2 : 1);
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

function isDateFormat(z) {
  if (!z || z === "General") return false;
  try { return XLSX.SSF.is_date(z); } catch { return false; }
}

/** SheetJS types "10%" and "$1,234.50" in CSV as numbers but drops the format; rebuild one from the text. */
function inferCsvFormat(c) {
  if (c.t !== "n" || (c.z && c.z !== "General") || typeof c.w !== "string") return c.z;
  const w = c.w.trim();
  if (/%$/.test(w)) { const d = /\.(\d+)%$/.exec(w); return d ? `0.${"0".repeat(d[1].length)}%` : "0%"; }
  const m = /^\(?-?\s*([$€£¥₹]|Rs\.?|INR|USD|EUR|GBP)/.exec(w) || /([$€£¥₹])\)?$/.exec(w);
  if (m) {
    const sym = m[1].replace(/\.$/, "");
    const d = /\.(\d+)/.exec(w);
    return `"${sym}"#,##0${d ? "." + "0".repeat(d[1].length) : ""}`;
  }
  return c.z;
}

/** Targets of the workbook's external links ([{index, target}], index = the [n] in formulas). Best effort; [] on any problem. */
function readExternalLinks(bytes) {
  try {
    const cfb = XLSX.CFB.read(bytes, { type: "array" });
    const out = [];
    cfb.FullPaths.forEach((path, i) => {
      const m = /xl\/externalLinks\/_rels\/externalLink(\d+)\.xml\.rels$/.exec(path);
      const content = cfb.FileIndex[i] && cfb.FileIndex[i].content;
      if (!m || !content) return;
      const text = new TextDecoder("utf-8").decode(content);
      const t = /Target="([^"]*)"/.exec(text);
      if (t) out.push({ index: Number(m[1]), target: t[1].replace(/&amp;/g, "&").replace(/^file:\/\/\//, "") });
    });
    return out.sort((a, b) => a.index - b.index);
  } catch {
    return [];
  }
}

function convertSheet(ws, name, hidden, issues, budget, csv = false) {
  /** @type {import("../model/types.js").Cell[]} */
  const cells = [];
  const refs = [];
  const arrays = [];
  let minR = Infinity, maxR = 0, minC = Infinity, maxC = 0;
  for (const a of Object.keys(ws)) {
    if (a.charCodeAt(0) === 33) continue; // "!ref", "!merges", ...
    const c = ws[a];
    if (!c || typeof c !== "object") continue;
    const p = parseA1(a);
    if (!p) continue;
    const hasF = typeof c.f === "string" && c.f !== "";
    if (c.t === "z" && !hasF) continue;
    if (!hasF && (c.v === undefined || c.v === null || c.v === "")) continue;
    if (++budget.cells > LIMITS.maxCells) {
      throw new ParseError(`This workbook has more than ${LIMITS.maxCells.toLocaleString("en")} non-empty cells, over the limit.`, "too_large");
    }
    if (csv) c.z = inferCsvFormat(c);
    let t, v;
    switch (c.t) {
      case "n":
        v = Number(c.v);
        if (!Number.isFinite(v)) {
          if (!hasF) continue;
          t = "string"; v = ""; break; // formula with no usable cached number: keep the cell
        }
        t = isDateFormat(c.z) ? "date" : "number";
        break;
      case "d": // not requested (cellDates false), but never lose a date
        v = typeof c.v === "number" ? c.v : XLSX.SSF.parse_date_code ? Math.round((Date.parse(c.v) / 86400000 + 25569) * 1e6) / 1e6 : null;
        t = "date";
        break;
      case "b": t = "boolean"; v = !!c.v; break;
      case "e": t = "error"; v = typeof c.w === "string" && c.w ? c.w : "#ERROR!"; break;
      case "s": t = "string"; v = c.v === undefined || c.v === null ? "" : String(c.v); break;
      default: t = "string"; v = c.v === undefined || c.v === null ? "" : String(c.v);
    }
    const cell = { a, t, v };
    if (hasF) {
      const f = c.f.replace(/^=/, "").replace(/_xl(?:fn|ws)\./g, "");
      cell.f = f;
      if (EXTERNAL_REF.test(f)) refs.push(`${name}!${a}`);
    }
    if (typeof c.F === "string" && c.F) arrays.push(c.F);
    if (c.z && c.z !== "General") cell.z = c.z;
    if (typeof c.w === "string" && t !== "string" && t !== "error" && c.w !== String(v)) cell.w = c.w;
    cells.push({ cell, r: p.row, c: p.col });
    if (p.row < minR) minR = p.row; if (p.row > maxR) maxR = p.row;
    if (p.col < minC) minC = p.col; if (p.col > maxC) maxC = p.col;
  }
  for (const rng of arrays) { // legacy array (CSE) formulas: flag every cell in the array range
    const r = XLSX.utils.decode_range(rng.includes("!") ? rng.split("!").pop() : rng);
    for (const x of cells) if (x.r - 1 >= r.s.r && x.r - 1 <= r.e.r && x.c - 1 >= r.s.c && x.c - 1 <= r.e.c) x.cell.arr = true;
  }
  cells.sort((x, y) => x.r - y.r || x.c - y.c);
  if (refs.length) {
    issues.push({
      level: "warning",
      message: `${refs.length} formula${refs.length > 1 ? "s refer" : " refers"} to other files; their values are the ones saved in this file and cannot be recalculated.`,
      where: refs.slice(0, 3).join(", ") + (refs.length > 3 ? ", ..." : ""),
    });
  }
  const hiddenRows = [];
  (ws["!rows"] || []).forEach((r, i) => { if (r && r.hidden) hiddenRows.push(i + 1); });
  const merges = (ws["!merges"] || []).map((m) => XLSX.utils.encode_range(m));
  const sheet = {
    name,
    hidden,
    range: cells.length ? `${colLetters(minC)}${minR}:${colLetters(maxC)}${maxR}` : null,
    cells: cells.map((x) => x.cell),
    merges,
    tables: [],
  };
  if (hiddenRows.length) sheet.hiddenRows = hiddenRows.slice(0, 5000); // 1-based row numbers; read by the audit
  if (hidden) issues.push({ level: "info", message: `Sheet "${name}" is hidden.`, where: name });
  return sheet;
}

/**
 * Parse an Excel or CSV file.
 * @param {Uint8Array|ArrayBuffer} input
 * @param {string} name original file name
 * @returns {Promise<import("../model/types.js").ParsedFile>}
 */
export async function parseWorkbook(input, name) {
  const bytes = toBytes(input);
  if (bytes.length > LIMITS.maxFileBytes) {
    throw new ParseError(`This file is ${Math.round(bytes.length / 1048576)} MB, over the ${LIMITS.maxFileBytes / 1048576} MB limit.`, "too_large");
  }
  if (bytes.length === 0) throw new ParseError("This file is empty.", "unsupported");
  const ext = (/\.([A-Za-z0-9]+)$/.exec(name || "") || [])[1]?.toLowerCase() || "";

  let kind;
  if (looksLikeZip(bytes)) { checkZip(bytes); kind = "xlsx"; }
  else if (looksLikeCfb(bytes)) {
    if (cfbIsEncryptedPackage(bytes)) throw new ParseError("This workbook is password-protected. Remove the password and add it again.", "encrypted");
    kind = "xls";
  } else if (ext === "xlsx" || ext === "xlsm" || ext === "xls") {
    throw new ParseError("This file is not a valid Excel workbook.", "unsupported");
  } else kind = "csv";

  const issues = [];
  let wb;
  try {
    if (kind === "csv") {
      const text = new TextDecoder("utf-8").decode(bytes);
      wb = XLSX.read(text, { type: "string", FS: sniffDelimiter(text), cellFormula: true, cellNF: true, cellDates: false, dense: false });
    } else {
      wb = XLSX.read(bytes, { type: "array", cellFormula: true, cellNF: true, cellDates: false, dense: false, cellStyles: true }); // cellStyles: row "hidden" flags, for the audit
    }
  } catch (e) {
    if (e instanceof ParseError) throw e;
    if (/password|encrypt/i.test(String(e && e.message))) throw new ParseError("This workbook is password-protected. Remove the password and add it again.", "encrypted");
    throw new ParseError(`Could not read this ${kind === "csv" ? "CSV" : "Excel"} file: ${e && e.message ? e.message : e}`, "unsupported");
  }

  const budget = { cells: 0 };
  const stem = (name || "Sheet1").replace(/^.*[\\/]/, "").replace(/\.[^.]*$/, "") || "Sheet1";
  const sheets = wb.SheetNames.map((sn, i) => {
    const ws = wb.Sheets[sn] || {}; // a sheet part that is missing or unreadable is an empty sheet
    const hidden = (wb.Workbook?.Sheets?.[i]?.Hidden || 0) !== 0;
    return convertSheet(ws, kind === "csv" ? stem : sn, hidden, issues, budget, kind === "csv");
  });
  for (const s of sheets) {
    s.tables = detectTables(s, issues);
  }
  const names = [];
  for (const n of wb.Workbook?.Names || []) {
    if (!n || !n.Name || /^_xlnm\./.test(n.Name) || !n.Ref) continue;
    const dn = { name: n.Name, ref: n.Ref };
    if (n.Sheet !== undefined && n.Sheet !== null && sheets[n.Sheet]) dn.sheet = sheets[n.Sheet].name;
    names.push(dn);
  }
  if (!sheets.some((s) => s.cells.length)) issues.push({ level: "warning", message: "No data found in this file." });

  const workbook = { sheets, names };
  if (kind === "xlsx" && sheets.some((s) => s.cells.some((c) => c.f && EXTERNAL_REF.test(c.f)))) {
    const links = readExternalLinks(bytes);
    if (links.length) workbook.externalLinks = links;
  }

  return {
    version: MODEL_VERSION,
    id: await contentId(bytes),
    name,
    kind: kind === "csv" ? "csv" : "xlsx",
    size: bytes.length,
    parsedAt: Date.now(),
    workbook,
    issues,
  };
}
