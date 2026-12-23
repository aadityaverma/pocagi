#!/usr/bin/env node
// Generates the three landing-page sample workbooks into samples/ (build.sh copies them to
// web_demo/samples/). Deterministic: no randomness, fixed values.
//
//   node scripts/make_samples.mjs
//
//   gst_invoice_register.xlsx      20 invoices, CGST/SGST; PLANTED: one total hard-coded over its
//                                  formula, and the totals row stops one row short.
//   monthly_budget_vs_actual.xlsx  12 months x 8 cost lines, variance and percent (clean).
//   loan_emi_schedule.xlsx         inputs -> PMT -> 60-month schedule (clean).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import XLSX from "xlsx";
import { parseWorkbook } from "../src/docs/ingest/xlsx.js";
import { buildGraph, recalc, matchReport } from "../src/docs/formula/index.js";

XLSX.set_fs(fs);
const OUT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "samples");
fs.mkdirSync(OUT, { recursive: true });

const col = (i) => XLSX.utils.encode_col(i);
const INR = '"₹"#,##0';
const INR2 = '"₹"#,##0.00';

/** cells: {A1: 5 | "=B1*2" | "text"}; fmt: {A1: numberFormat}. */
function sheet(cells, fmt = {}, widths = []) {
  const ws = {};
  let maxR = 1, maxC = 0;
  for (const [a, v] of Object.entries(cells)) {
    const p = XLSX.utils.decode_cell(a);
    maxR = Math.max(maxR, p.r + 1);
    maxC = Math.max(maxC, p.c);
    if (typeof v === "number") ws[a] = { t: "n", v };
    else if (typeof v === "string" && v.startsWith("=")) ws[a] = { t: "n", f: v.slice(1) };
    else ws[a] = { t: "s", v: String(v) };
    if (fmt[a] && ws[a].t === "n") ws[a].z = fmt[a];
  }
  ws["!ref"] = `A1:${col(maxC)}${maxR}`;
  if (widths.length) ws["!cols"] = widths.map((wch) => ({ wch }));
  return ws;
}
/**
 * SheetJS writes formulas without results, so a saved file would show "#ERROR!" in every formula
 * cell until Excel recalculates it. Load the workbook through the app's own ingest path, recalculate
 * it with the app's formula engine, and store each formula's result as its cached value (`v`, `t`).
 * Refuses to write a sample whose engine does not match its own values (100% required).
 */
async function withCachedValues(file, wb) {
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const parsed = await parseWorkbook(new Uint8Array(buf), file);
  const { values } = recalc(buildGraph(parsed.workbook));
  const T = { number: "n", string: "s", boolean: "b" };
  let n = 0;
  for (const [name, ws] of Object.entries(wb.Sheets)) {
    for (const a of Object.keys(ws)) {
      if (a.startsWith("!") || !ws[a].f) continue;
      const r = values[`${name}!${a}`];
      if (!r || r.t === "error" || r.t === "empty" || !T[r.t]) throw new Error(`${file} ${name}!${a}: no usable result (${r ? r.t : "missing"})`);
      ws[a] = { ...ws[a], t: T[r.t], v: r.v };
      n++;
    }
  }
  // Round-trip: the saved values must agree with a fresh recalculation (the same check the app runs).
  const check = await parseWorkbook(new Uint8Array(XLSX.write(wb, { type: "buffer", bookType: "xlsx" })), file);
  const rep = matchReport(buildGraph(check.workbook));
  if (rep.matchRate !== 1) throw new Error(`${file}: engine match ${(rep.matchRate * 100).toFixed(1)}% (${rep.mismatch} mismatches)`);
  console.log(`${file}: ${n} formulas cached, engine match 100%`);
  return wb;
}
async function write(file, sheets) {
  const wb = XLSX.utils.book_new();
  for (const [n, ws] of Object.entries(sheets)) XLSX.utils.book_append_sheet(wb, ws, n);
  await withCachedValues(file, wb);
  XLSX.writeFile(wb, path.join(OUT, file));
}
const serial = (y, m, d) => (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000;

// ---- 1. GST invoice register --------------------------------------------------------------------
{
  const customers = ["Shree Traders", "Kaveri Textiles", "Mehta & Sons", "Om Sai Hardware", "Patel Agro", "Sundaram Foods", "Rao Electricals", "Nair Stationers", "Gupta Plastics", "Lakshmi Silks"];
  const states = ["Maharashtra", "Karnataka", "Gujarat", "Tamil Nadu", "Gujarat", "Kerala", "Telangana", "Kerala", "Delhi", "Tamil Nadu"];
  const rates = [0.18, 0.12, 0.18, 0.18, 0.05, 0.05, 0.18, 0.12, 0.18, 0.05];
  const c = {};
  ["Invoice no", "Date", "Customer", "State", "Taxable value", "GST rate", "CGST", "SGST", "Invoice total"].forEach((h, i) => (c[`${col(i)}1`] = h));
  const fmt = {};
  const N = 20;
  for (let i = 0; i < N; i++) {
    const r = i + 2;
    const k = i % 10;
    c[`A${r}`] = `INV-2025-${String(101 + i).padStart(4, "0")}`;
    c[`B${r}`] = serial(2025, 4 + Math.floor(i / 7), 3 + ((i * 4) % 25));
    fmt[`B${r}`] = "yyyy-mm-dd";
    c[`C${r}`] = customers[k];
    c[`D${r}`] = states[k];
    c[`E${r}`] = 18000 + ((i * 7919) % 90) * 1000 + (i % 4) * 250;
    c[`F${r}`] = rates[k];
    fmt[`F${r}`] = "0%";
    c[`G${r}`] = `=ROUND(E${r}*F${r}/2,2)`;
    c[`H${r}`] = `=ROUND(E${r}*F${r}/2,2)`;
    c[`I${r}`] = `=E${r}+G${r}+H${r}`;
    for (const x of "EGHI") fmt[`${x}${r}`] = INR2;
  }
  // PLANTED 1: a typed-over total (looks right, never updates)
  const bad = 13; // row 13 => INV-2025-0112
  const rowVal = c[`E${bad}`] * (1 + c[`F${bad}`]);
  c[`I${bad}`] = Math.round(rowVal) + 1500;
  // totals row: PLANTED 2, SUM stops one row short (omits the last invoice)
  const t = N + 3;
  c[`A${t}`] = "Total";
  for (const x of "EGHI") {
    c[`${x}${t}`] = `=SUM(${x}2:${x}${N})`;
    fmt[`${x}${t}`] = INR2;
  }
  await write("gst_invoice_register.xlsx", { Invoices: sheet(c, fmt, [16, 12, 20, 14, 15, 9, 13, 13, 15]) });
}

// ---- 2. Monthly budget vs actual (clean) --------------------------------------------------------
{
  const months = ["Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec", "Jan", "Feb", "Mar"];
  const lines = [["Salaries", 420000], ["Rent", 90000], ["Utilities", 28000], ["Marketing", 60000], ["Travel", 35000], ["Software", 42000], ["Professional fees", 25000], ["Office supplies", 12000]];
  const budget = {}, actual = {}, summary = {};
  const fmtB = {}, fmtA = {}, fmtS = {};
  for (const [name, sh, fm] of [["Line", budget, fmtB], ["Line", actual, fmtA]]) {
    sh.A1 = name;
    months.forEach((m, i) => (sh[`${col(i + 1)}1`] = m));
    sh[`${col(13)}1`] = "Year";
  }
  lines.forEach(([n, base], r) => {
    const row = r + 2;
    budget[`A${row}`] = actual[`A${row}`] = n;
    months.forEach((m, i) => {
      const cc = col(i + 1);
      budget[`${cc}${row}`] = Math.round(base * (1 + (i >= 9 ? 0.03 : 0)));
      // actuals drift: marketing and travel overspend late in the year
      const drift = 1 + (((r * 5 + i * 3) % 9) - 4) / 100 + (["Marketing", "Travel"].includes(n) && i > 5 ? 0.12 : 0);
      actual[`${cc}${row}`] = Math.round(base * drift);
      fmtB[`${cc}${row}`] = fmtA[`${cc}${row}`] = INR;
    });
    budget[`${col(13)}${row}`] = `=SUM(B${row}:M${row})`;
    actual[`${col(13)}${row}`] = `=SUM(B${row}:M${row})`;
    fmtB[`${col(13)}${row}`] = fmtA[`${col(13)}${row}`] = INR;
    summary[`A${row}`] = n;
    summary[`B${row}`] = `=Budget!N${row}`;
    summary[`C${row}`] = `=Actual!N${row}`;
    summary[`D${row}`] = `=C${row}-B${row}`;
    summary[`E${row}`] = `=ROUND(D${row}/B${row},4)`;
    for (const x of "BCD") fmtS[`${x}${row}`] = INR;
    fmtS[`E${row}`] = "0.0%";
  });
  const tr = lines.length + 2;
  for (const sh of [budget, actual]) {
    sh[`A${tr}`] = "Total";
    for (let i = 1; i <= 13; i++) sh[`${col(i)}${tr}`] = `=SUM(${col(i)}2:${col(i)}${tr - 1})`;
  }
  for (let i = 1; i <= 13; i++) fmtB[`${col(i)}${tr}`] = fmtA[`${col(i)}${tr}`] = INR;
  Object.assign(summary, { A1: "Cost line", B1: "Budget", C1: "Actual", D1: "Variance", E1: "Variance %", [`A${tr}`]: "Total" });
  for (const x of "BCD") { summary[`${x}${tr}`] = `=SUM(${x}2:${x}${tr - 1})`; fmtS[`${x}${tr}`] = INR; }
  summary[`E${tr}`] = `=ROUND(D${tr}/B${tr},4)`;
  fmtS[`E${tr}`] = "0.0%";
  await write("monthly_budget_vs_actual.xlsx", {
    Summary: sheet(summary, fmtS, [20, 14, 14, 14, 12]),
    Budget: sheet(budget, fmtB, [20]),
    Actual: sheet(actual, fmtA, [20]),
  });
}

// ---- 3. Loan EMI schedule (clean) ---------------------------------------------------------------
{
  const inp = { A1: "Loan amount", B1: 2500000, A2: "Annual interest rate", B2: 0.0925, A3: "Tenure (months)", B3: 60, A4: "Monthly EMI", B4: "=-PMT(B2/12,B3,B1)", A5: "Total interest", B5: "=B4*B3-B1" };
  const fi = { B1: INR, B2: "0.00%", B4: INR2, B5: INR2 };
  const s = { A1: "Month", B1: "Opening balance", C1: "EMI", D1: "Interest", E1: "Principal", F1: "Closing balance" };
  const fs_ = {};
  for (let m = 1; m <= 60; m++) {
    const r = m + 1;
    s[`A${r}`] = m;
    s[`B${r}`] = m === 1 ? "=Inputs!B1" : `=F${r - 1}`;
    s[`C${r}`] = "=Inputs!$B$4";
    s[`D${r}`] = `=B${r}*Inputs!$B$2/12`;
    s[`E${r}`] = `=C${r}-D${r}`;
    s[`F${r}`] = `=B${r}-E${r}`;
    for (const x of "BCDEF") fs_[`${x}${r}`] = INR2;
  }
  await write("loan_emi_schedule.xlsx", { Inputs: sheet(inp, fi, [22, 16]), Schedule: sheet(s, fs_, [8, 16, 14, 14, 14, 16]) });
}
console.log("wrote", fs.readdirSync(OUT).join(", "));
