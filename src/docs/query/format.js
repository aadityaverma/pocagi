// Number and cell formatting for code-written summaries.
import { serialToISO } from "./dates.js";

const nf = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
export const fmtNum = (n) => (Number.isFinite(n) ? nf.format(Math.abs(n) < 1e-9 ? 0 : n) : String(n));

const SYM = { INR: "₹", USD: "$", EUR: "€", GBP: "£", JPY: "¥" };

/** Format a value for a summary. col: {type, unit}; z: the cell's number format. */
export function fmtValue(v, col = {}, z) {
  if (v === null || v === undefined || v === "") return "(empty)";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (typeof v === "string") return v;
  if (col.type === "date") return serialToISO(v);
  if (col.type === "percent") return fmtNum(v * 100) + "%";
  if (col.type === "currency" && col.unit) return (SYM[col.unit] ?? col.unit + " ") + fmtNum(v);
  if (z && /%/.test(String(z).replace(/"[^"]*"/g, ""))) return fmtNum(v * 100) + "%";
  return fmtNum(v);
}

/**
 * Make one value safe to write into a spreadsheet or CSV that someone will open in Excel, Sheets or LibreOffice.
 * A text cell that starts with = + - @ (or a tab, CR or LF, which some programs skip before looking) is run as a
 * formula there (`=HYPERLINK(...)`, `=cmd|...`), so such text gets a leading apostrophe. Numbers and booleans are
 * never text, so they pass through. Nothing in the app exports today; every future export goes through this.
 */
export function safeCell(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  const s = String(v).replace(/\u0000/g, "");
  return /^[\s\u200b\ufeff]*[=+\-@]|^[\t\r\n]/.test(s) ? "'" + s : s;
}

/** One RFC 4180 CSV line from values, each made safe with `safeCell`. */
export function csvLine(values) {
  return values
    .map((v) => {
      const s = safeCell(v);
      return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    })
    .join(",");
}
