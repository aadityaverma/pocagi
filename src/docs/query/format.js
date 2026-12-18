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
