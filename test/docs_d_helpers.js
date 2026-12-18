// Test helper: read an .xlsx with SheetJS into the contract's Workbook shape (lane A's parser does this in production).
import fs from "node:fs";
import XLSX from "xlsx";
import { colLetters } from "../src/docs/model/types.js";

XLSX.set_fs(fs);

const ERR = { 0: "#NULL!", 7: "#DIV/0!", 15: "#VALUE!", 23: "#REF!", 29: "#NAME?", 36: "#NUM!", 42: "#N/A" };

export function workbookFromXlsx(file) {
  const wb = XLSX.readFile(file, { cellFormula: true, cellNF: true });
  const sheets = wb.SheetNames.map((name) => {
    const ws = wb.Sheets[name];
    const cells = [];
    for (const a of Object.keys(ws)) {
      if (a[0] === "!") continue;
      const c = ws[a];
      const cell = { a, t: "empty", v: null };
      if (c.t === "n") { cell.t = "number"; cell.v = c.v; }
      else if (c.t === "s") { cell.t = "string"; cell.v = c.v; }
      else if (c.t === "b") { cell.t = "boolean"; cell.v = c.v; }
      else if (c.t === "e") { cell.t = "error"; cell.v = ERR[c.v] || c.w; }
      if (c.f) cell.f = c.f;
      if (c.z) cell.z = c.z;
      cells.push(cell);
    }
    return { name, hidden: false, range: ws["!ref"] || null, cells, merges: [], tables: [] };
  });
  const names = (wb.Workbook?.Names || []).map((n) => ({ name: n.Name, ref: n.Ref, ...(n.Sheet != null ? { sheet: wb.SheetNames[n.Sheet] } : {}) }));
  return { sheets, names };
}

/** Build a small workbook by hand: sheets = {Name: {A1: 5, B1: "=A1*2", ...}} (strings starting with "=" are formulas). */
export function makeWorkbook(sheets, names = []) {
  return {
    sheets: Object.entries(sheets).map(([name, cellMap]) => ({
      name, hidden: false, range: null, merges: [], tables: [],
      cells: Object.entries(cellMap).map(([a, v]) => {
        if (typeof v === "string" && v.startsWith("=")) return { a, t: "empty", v: null, f: v.slice(1) };
        const t = typeof v === "number" ? "number" : typeof v === "boolean" ? "boolean" : "string";
        return { a, t, v };
      }),
    })),
    names,
  };
}

export { colLetters };
