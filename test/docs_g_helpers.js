// Helpers for lane G tests: build ParsedFile workbooks by hand, with tables detected by the real detector.
import { detectTables } from "../src/docs/model/tables.js";
import { colLetters, MODEL_VERSION } from "../src/docs/model/types.js";

const serial = (iso) => Math.round((Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - Date.UTC(1899, 11, 30)) / 86400000);

/** rows: arrays of values; "=..." strings are formulas (value filled by the engine), {d:"2025-01-31"} is a date. */
export function sheetFrom(name, rows, { zByCol = {}, hidden = false } = {}) {
  const cells = [];
  rows.forEach((row, r) => row.forEach((v, c) => {
    if (v === null || v === undefined || v === "") return;
    const a = `${colLetters(c + 1)}${r + 1}`;
    const z = zByCol[c];
    if (typeof v === "string" && v.startsWith("=")) cells.push({ a, t: "error", v: "#ERROR!", f: v.slice(1), ...(z ? { z } : {}) });
    else if (v && typeof v === "object" && v.d) cells.push({ a, t: "date", v: serial(v.d), z: "yyyy-mm-dd" });
    else if (typeof v === "number") cells.push({ a, t: "number", v, ...(z ? { z } : {}) });
    else cells.push({ a, t: "string", v: String(v) });
  }));
  const sheet = { name, hidden, range: null, cells, merges: [], tables: [] };
  sheet.tables = detectTables(sheet);
  return sheet;
}

export function parsedFrom(id, name, sheets, names = []) {
  return { version: MODEL_VERSION, id, name, kind: "xlsx", size: 1, parsedAt: 1, workbook: { sheets, names }, issues: [] };
}

export const INR = '"₹"#,##0';

/** A small ledger plus inputs sheet, enough for every query shape. */
export function demoWorkbook(id = "demo1") {
  const ledger = [
    ["Date", "Region", "Product", "Qty", "Amount"],
    [{ d: "2025-01-10" }, "East", "Pen", 10, 1000],
    [{ d: "2025-01-20" }, "West", "Pen", 5, 500],
    [{ d: "2025-02-05" }, "East", "Book", 2, 800],
    [{ d: "2025-02-15" }, "West", "Book", 3, 1200],
    [{ d: "2025-03-01" }, "North", "Pen", null, 300],
    [{ d: "2025-03-20" }, "East", "Ink", 7, "1,400"],
    [{ d: "2025-04-02" }, "West", "Ink", 1, 200],
    [{ d: "2025-05-09" }, "North", "Book", 4, 1600],
    [{ d: "2025-06-30" }, "East", "Pen", 6, 600],
    ["Total", null, null, 38, 7600],
  ];
  const inputs = [
    ["Label", "Value"],
    ["Unit price", 100],
    ["Tax rate", 0.1],
    ["Price with tax", "=B2*(1+B3)"],
  ];
  return parsedFrom(id, "demo.xlsx", [
    sheetFrom("Orders", ledger, { zByCol: { 4: INR } }),
    sheetFrom("Inputs", inputs, { zByCol: { 2: undefined } }),
  ], [{ name: "TaxRate", ref: "Inputs!$B$3" }]);
}
