#!/usr/bin/env node
// Generates the document-chat test fixtures and the evaluation question set.
//
//   node scripts/make_doc_fixtures.mjs
//
// Everything is seeded and deterministic. The only non-reproducible bytes are the metadata
// Microsoft Excel writes when it re-saves each workbook (that save is what puts Excel's own
// cached formula values in the file; they are the gold answers).
//
// Needs: macOS with Microsoft Excel (driven by osascript, no GUI input), `qlmanage` and `sips`.
// Writes into test/fixtures/docs/ (never touches its excel-ref/ and excel-a/ folders):
//   workbooks  sales_ledger, budget_vs_actuals, loan_model, inventory (.xlsx)
//   documents  service_terms.docx, meeting_notes.docx
//   pdfs       ops_report_q3.pdf, service_terms.pdf, scanned_invoice.pdf; ops_report_p2.png
//   questions  docs_questions.json (60 questions)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import XLSX from "xlsx";
import * as docx from "docx";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

XLSX.set_fs(fs);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT = path.join(ROOT, "test/fixtures/docs");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "docfix-"));
const FIXED_MS = Date.UTC(2025, 11, 1, 9, 0, 0);

fs.mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------- helpers
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const serial = (y, m, d) => (Date.UTC(y, m - 1, d) - Date.UTC(1899, 11, 30)) / 86400000;
const fromSerial = (s) => new Date(Date.UTC(1899, 11, 30) + Math.round(s) * 86400000);
const round2 = (x) => Math.round(x * 100) / 100;
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const INR = '"₹"#,##0';
const INR2 = '"₹"#,##0.00';
const DATE = "yyyy-mm-dd";

class Sheet {
  constructor(name) {
    this.name = name;
    this.cells = {};
    this.merges = [];
    this.hidden = false;
    this.cols = [];
  }
  v(addr, value, z) {
    this.cells[addr] = { v: value, z };
    return this;
  }
  f(addr, formula, z) {
    this.cells[addr] = { f: formula, z };
    return this;
  }
  merge(range) {
    this.merges.push(range);
    return this;
  }
}

function writeWorkbook(file, sheets, names = []) {
  const wb = XLSX.utils.book_new();
  for (const s of sheets) {
    const ws = {};
    let mr = 0, mc = 0;
    for (const [a, c] of Object.entries(s.cells)) {
      const cell = {};
      if (c.f !== undefined) {
        cell.t = "n";
        cell.f = c.f;
      } else {
        cell.v = c.v;
        cell.t = typeof c.v === "number" ? "n" : typeof c.v === "boolean" ? "b" : "s";
      }
      if (c.z) cell.z = c.z;
      ws[a] = cell;
      const d = XLSX.utils.decode_cell(a);
      mr = Math.max(mr, d.r);
      mc = Math.max(mc, d.c);
    }
    ws["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: mr, c: mc } });
    if (s.merges.length) ws["!merges"] = s.merges.map((m) => XLSX.utils.decode_range(m));
    ws["!cols"] = s.cols.length ? s.cols.map((w) => ({ wch: w })) : undefined;
    XLSX.utils.book_append_sheet(wb, ws, s.name);
  }
  wb.Workbook = { Names: names.map(([Name, Ref]) => ({ Name, Ref })), Sheets: sheets.map((s) => ({ Hidden: s.hidden ? 1 : 0 })) };
  XLSX.writeFile(wb, file);
}

// ---- Excel (AppleScript, no GUI input)
const EXCEL_RECALC = `
on run argv
  set inp to item 1 of argv
  set outp to item 2 of argv
  set shName to item 3 of argv
  set addr to item 4 of argv
  set vtype to item 5 of argv
  set payload to item 6 of argv
  tell application "Microsoft Excel"
    set display alerts to false
    open POSIX file inp
    set wb to active workbook
    if shName is not "" then
      if vtype is "n" then
        set value of range addr of worksheet shName of wb to (payload as real)
      else
        set value of range addr of worksheet shName of wb to payload
      end if
    end if
    calculate full
    save workbook as wb filename outp file format Excel XML file format
    close wb saving no
  end tell
end run`;
function excelRecalc(inp, outp, edit) {
  try {
    execFileSync("osascript", ["-", inp, outp, edit?.sheet ?? "", edit?.cell ?? "", edit ? "n" : "", edit ? String(edit.value) : ""], {
      input: EXCEL_RECALC,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 180000,
    });
  } catch (e) {
    console.error("Excel automation failed:", e.stderr?.toString() || e.message);
    process.exit(2);
  }
  if (!fs.existsSync(outp)) {
    console.error("Excel automation produced no file:", outp);
    process.exit(2);
  }
}
const readWb = (p) => XLSX.read(fs.readFileSync(p), { type: "buffer" });
const cellV = (wb, sheet, a) => wb.Sheets[sheet]?.[a]?.v;
const colL = (i) => XLSX.utils.encode_col(i);

let crossChecks = 0;
function same(label, a, b, tol = 1e-6) {
  crossChecks++;
  const ok = typeof a === "number" && typeof b === "number" ? Math.abs(a - b) <= tol * Math.max(1, Math.abs(a)) : String(a) === String(b);
  if (!ok) throw new Error(`cross-check failed: ${label}: ${a} vs ${b}`);
}

// ================================================================= 1. sales ledger
const SALES_PRODUCTS = [
  ["Widget", "Hardware", 120],
  ["Gadget", "Electronics", 450],
  ["Gizmo", "Electronics", 800],
  ["Doohickey", "Hardware", 75],
  ["Thingamajig", "Machinery", 1500],
];
const REGIONS = ["North", "South", "East", "West"];

function genSales() {
  const r = rng(20251);
  const rows = [];
  for (let i = 0; i < 300; i++) {
    const p = SALES_PRODUCTS[Math.floor(r() * 5)];
    rows.push({
      date: serial(2025, 1, 1) + Math.floor(r() * 365),
      region: REGIONS[Math.floor(r() * 4)],
      product: p[0],
      units: 1 + Math.floor(r() * 40),
      price: Math.round(p[2] * (0.9 + 0.2 * r())),
    });
  }
  rows.sort((a, b) => a.date - b.date);
  for (const x of rows) x.revenue = x.units * x.price;
  return rows;
}
function salesFacts(rows) {
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  const by = (key) => {
    const m = {};
    for (const x of rows) m[x[key]] = (m[x[key]] || 0) + x.revenue;
    return m;
  };
  const total = sum(rows.map((x) => x.revenue));
  const prod = Object.entries(by("product")).sort((a, b) => b[1] - a[1]);
  const reg = by("region");
  const inRange = (x, a, b) => x.date >= a && x.date <= b;
  const gz = rows.filter((x) => x.product === "Gizmo");
  return {
    total,
    units: sum(rows.map((x) => x.units)),
    orders: rows.length,
    aov: round2(total / rows.length),
    west: reg.West,
    top3: prod.slice(0, 3).map((p) => p[0]),
    top3rev: prod.slice(0, 3).map((p) => p[1]),
    gadgetEast: rows.filter((x) => x.region === "East" && x.product === "Gadget").length,
    gizmoAvg: sum(gz.map((x) => x.revenue)) / gz.length,
    q1: sum(rows.filter((x) => inRange(x, serial(2025, 1, 1), serial(2025, 3, 31))).map((x) => x.revenue)),
    julyUnits: sum(rows.filter((x) => inRange(x, serial(2025, 7, 1), serial(2025, 7, 31))).map((x) => x.units)),
    northShare: (reg.North / total) * 100,
    maxOrder: Math.max(...rows.map((x) => x.revenue)),
    widgetNorthUnits: sum(rows.filter((x) => x.region === "North" && x.product === "Widget").map((x) => x.units)),
    bestRegion: Object.entries(reg).sort((a, b) => b[1] - a[1])[0][0],
    lastDate: Math.max(...rows.map((x) => x.date)),
    margin: sum(rows.map((x) => x.revenue - x.units * SALES_PRODUCTS.find((p) => p[0] === x.product)[2] * 0.6)),
  };
}
function buildSales(rows, file, target) {
  const N = rows.length, first = 4, last = first + N - 1; // 4..303
  const S = new Sheet("Sales");
  S.cols = [12, 10, 14, 8, 10, 14, 3, 10, 14, 8];
  S.v("A1", "Northwind Traders - Sales Ledger FY2025").merge("A1:F1");
  ["Date", "Region", "Product", "Units", "Price", "Revenue"].forEach((h, i) => S.v(colL(i) + "3", h));
  rows.forEach((x, i) => {
    const r = first + i;
    S.v("A" + r, x.date, DATE).v("B" + r, x.region).v("C" + r, x.product).v("D" + r, x.units).v("E" + r, x.price, INR);
    S.f("F" + r, `D${r}*E${r}`, INR);
  });
  const tot = last + 2; // blank row between data and total
  S.v("A" + tot, "Total").f("D" + tot, `SUM(D${first}:D${last})`).f("F" + tot, `SUM(F${first}:F${last})`, INR);
  // second table on the same sheet
  ["Region", "Revenue", "Share"].forEach((h, i) => S.v(colL(7 + i) + "3", h));
  REGIONS.forEach((g, i) => {
    const r = 4 + i;
    S.v("H" + r, g).f("I" + r, `SUMIFS($F$${first}:$F$${last},$B$${first}:$B$${last},H${r})`, INR);
    S.f("J" + r, `I${r}/SUM($I$4:$I$7)`, "0.0%");
  });
  const L = new Sheet("Lookup");
  ["Product", "Category", "List Price", "Unit Cost"].forEach((h, i) => L.v(colL(i) + "1", h));
  SALES_PRODUCTS.forEach((p, i) => L.v("A" + (2 + i), p[0]).v("B" + (2 + i), p[1]).v("C" + (2 + i), p[2], INR).v("D" + (2 + i), p[2] * 0.6, INR2));
  const C = new Sheet("Calc");
  C.hidden = true;
  ["Product", "Revenue", "Units", "Cost", "Margin"].forEach((h, i) => C.v(colL(i) + "1", h));
  SALES_PRODUCTS.forEach((p, i) => {
    const r = 2 + i;
    C.f("A" + r, `Lookup!A${r}`).f("B" + r, `SUMIFS(SalesRevenue,SalesProduct,A${r})`, INR);
    C.f("C" + r, `SUMIFS(SalesUnits,SalesProduct,A${r})`).f("D" + r, `C${r}*Lookup!D${r}`, INR2).f("E" + r, `B${r}-D${r}`, INR2);
  });
  const M = new Sheet("Summary");
  M.cols = [30, 18, 4, 4];
  M.v("A1", "FY2025 Sales Summary").merge("A1:D1");
  M.v("A3", "Commission rate").v("B3", 0.05, "0.0%").v("A4", "Target revenue").v("B4", target, INR);
  M.v("A6", "Metric").v("B6", "Value");
  const lines = [
    ["Total revenue", "SUM(SalesRevenue)", INR],
    ["Total units", "SUM(SalesUnits)", "#,##0"],
    ["Number of orders", "COUNTA(SalesProduct)", "0"],
    ["Average order value", "ROUND(AVERAGE(SalesRevenue),2)", INR2],
    ["Commission payable", "ROUND(B7*B3,2)", INR2],
    ["Target achievement", "B7/B4", "0.0%"],
    ["West region revenue", 'SUMIFS(SalesRevenue,SalesRegion,"West")', INR],
    ["Widget units in North", 'SUMIFS(SalesUnits,SalesRegion,"North",SalesProduct,"Widget")', "#,##0"],
    ["Gadget orders in East", 'COUNTIFS(SalesRegion,"East",SalesProduct,"Gadget")', "0"],
    ["Average Gizmo order value", 'AVERAGEIFS(SalesRevenue,SalesProduct,"Gizmo")', INR2],
    ["Q1 revenue", 'SUMIFS(SalesRevenue,SalesDate,">="&DATE(2025,1,1),SalesDate,"<="&DATE(2025,3,31))', INR],
    ["Best region", "_xlfn.XLOOKUP(MAX(Sales!I4:I7),Sales!I4:I7,Sales!H4:H7)", null],
    ["Widget list price", 'VLOOKUP("Widget",Lookup!A2:D6,3,FALSE)', INR],
    ["Gizmo category", 'INDEX(Lookup!B2:B6,MATCH("Gizmo",Lookup!A2:A6,0))', null],
    ["Gross margin", "SUM(Calc!E2:E6)", INR2],
    ["Last sale date", "MAX(SalesDate)", DATE],
    ["First half ends", "EOMONTH(DATE(2025,1,1),5)", DATE],
    ["Unknown product check", 'IFERROR(VLOOKUP("Sprocket",Lookup!A2:D6,3,FALSE),"not listed")', null],
  ];
  lines.forEach(([label, fm, z], i) => M.v("A" + (7 + i), label).f("B" + (7 + i), fm, z));
  writeWorkbook(file, [S, M, L, C], [
    ["SalesDate", `Sales!$A$${first}:$A$${last}`],
    ["SalesRegion", `Sales!$B$${first}:$B$${last}`],
    ["SalesProduct", `Sales!$C$${first}:$C$${last}`],
    ["SalesUnits", `Sales!$D$${first}:$D$${last}`],
    ["SalesRevenue", `Sales!$F$${first}:$F$${last}`],
    ["CommissionRate", "Summary!$B$3"],
  ]);
}

// ================================================================= 2. budget vs actuals
const DEPTS = ["Engineering", "Sales", "Marketing", "Operations", "HR", "Finance"];
const SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const HEADS = [["Engineering", "Ravi Menon", 48], ["Sales", "Neha Kapoor", 31], ["Marketing", "Sameer Joshi", 14], ["Operations", "Anita Desai", 37], ["HR", "Farhan Qureshi", 9], ["Finance", "Meera Iyer", 12]];
function genBudget() {
  const r = rng(77031);
  const base = [620000, 380000, 210000, 450000, 90000, 150000];
  const budget = base.map((b) => SHORT.map(() => Math.round((b * (0.85 + 0.3 * r())) / 100) * 100));
  const actual = budget.map((row) => row.map((x) => Math.round((x * (0.88 + 0.24 * r())) / 100) * 100));
  return { budget, actual };
}
function budgetFacts({ budget, actual }, contingency = 0.03) {
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  const fyB = budget.map(sum), fyA = actual.map(sum);
  const totB = sum(fyB), totA = sum(fyA);
  const over = DEPTS.map((d, i) => [d, fyA[i] - fyB[i]]);
  return {
    totB, totA,
    varPct: ((totA - totB) / totB) * 100,
    overCount: over.filter((x) => x[1] > 0).length,
    topOver: [...over].sort((a, b) => b[1] - a[1])[0][0],
    topOverAmt: [...over].sort((a, b) => b[1] - a[1])[0][1],
    salesMarActual: actual[1][2],
    mktgQ2Budget: sum(budget[2].slice(3, 6)),
    hrAvgActual: sum(actual[4]) / 12,
    withCont: Math.round(totB * (1 + contingency)),
    maxActualDept: DEPTS[fyA.indexOf(Math.max(...fyA))],
    q1Actual: sum(actual.map((row) => sum(row.slice(0, 3)))),
  };
}
function buildBudget(data, file) {
  const mk = (name, title, arr) => {
    const S = new Sheet(name);
    S.cols = [16, ...SHORT.map(() => 10), 14];
    S.v("A1", title).merge("A1:N1");
    S.v("B2", name === "Budget" ? "Monthly budget (INR)" : "Monthly actuals (INR)").merge("B2:M2");
    S.v("A3", "Department");
    SHORT.forEach((m, i) => S.v(colL(1 + i) + "3", m));
    S.v("N3", "FY Total");
    DEPTS.forEach((d, i) => {
      const r = 4 + i;
      S.v("A" + r, d);
      arr[i].forEach((x, j) => S.v(colL(1 + j) + r, x, INR));
      S.f("N" + r, `SUM(B${r}:M${r})`, INR);
    });
    S.v("A10", "Total");
    for (let c = 1; c <= 13; c++) S.f(colL(c) + "10", `SUM(${colL(c)}4:${colL(c)}9)`, INR);
    return S;
  };
  const B = mk("Budget", "FY2025 Department Budget", data.budget);
  // second table below, after blank rows
  B.v("A13", "Department").v("B13", "Head").v("C13", "Headcount");
  HEADS.forEach((h, i) => B.v("A" + (14 + i), h[0]).v("B" + (14 + i), h[1]).v("C" + (14 + i), h[2]));
  const A = mk("Actuals", "FY2025 Department Actuals", data.actual);
  const V = new Sheet("Variance");
  V.cols = [16, 14, 14, 14, 12, 16];
  ["Department", "Budget FY", "Actual FY", "Variance", "Variance %", "Status"].forEach((h, i) => V.v(colL(i) + "1", h));
  DEPTS.forEach((d, i) => {
    const r = 2 + i, s = 4 + i;
    V.f("A" + r, `Budget!A${s}`).f("B" + r, `Budget!N${s}`, INR).f("C" + r, `Actuals!N${s}`, INR).f("D" + r, `C${r}-B${r}`, INR);
    V.f("E" + r, `IFERROR(D${r}/B${r},0)`, "0.0%").f("F" + r, `IF(D${r}>0,"Over budget","Within budget")`);
  });
  V.v("A8", "Total").f("B8", "SUM(B2:B7)", INR).f("C8", "SUM(C2:C7)", INR).f("D8", "C8-B8", INR).f("E8", "IFERROR(D8/B8,0)", "0.0%");
  const N = new Sheet("Notes");
  N.hidden = true;
  N.v("A1", "Budget approved by the board on 14 January 2025.").v("A2", "Actuals are posted by Finance on the 5th working day.");
  const M = new Sheet("Summary");
  M.cols = [34, 18];
  M.v("A1", "Budget Summary FY2025").merge("A1:B1");
  M.v("A3", "Contingency %").v("B3", 0.03, "0.0%");
  const lines = [
    ["Total budget", "TotalBudget", INR],
    ["Total actual", "TotalActual", INR],
    ["Total variance", "B5-B4", INR],
    ["Departments over budget", 'COUNTIF(Variance!F2:F7,"Over budget")', "0"],
    ["Highest spending department", "_xlfn.XLOOKUP(MAX(Variance!C2:C7),Variance!C2:C7,Variance!A2:A7)", null],
    ["Q1 actual spend", "SUM(Actuals!B10:D10)", INR],
    ["Marketing head", 'VLOOKUP("Marketing",Budget!A14:C19,2,FALSE)', null],
    ["Total headcount", "SUM(Budget!C14:C19)", "0"],
    ["Budget incl. contingency", "ROUND(TotalBudget*(1+B3),0)", INR],
    ["Sales actual in March", 'INDEX(Actuals!B4:M9,MATCH("Sales",Actuals!A4:A9,0),MATCH("Mar",Actuals!B3:M3,0))', INR],
    ["Total variance %", "Variance!E8", "0.00%"],
  ];
  M.v("A4", "x"); // placeholder replaced below so rows start at 4
  lines.forEach(([label, fm, z], i) => M.v("A" + (4 + i), label).f("B" + (4 + i), fm, z));
  writeWorkbook(file, [B, A, V, M, N], [["TotalBudget", "Budget!$N$10"], ["TotalActual", "Actuals!$N$10"]]);
}

// ================================================================= 3. loan model
function pmt(rate, n, pv) {
  return (pv * rate) / (1 - Math.pow(1 + rate, -n));
}
function loanFacts(p = {}) {
  const P = p.amount ?? 5000000, rate = p.rate ?? 0.085, years = p.years ?? 15, income = p.income ?? 150000;
  const n = years * 12, emi = pmt(rate / 12, n, P);
  let bal = P, int1 = 0;
  for (let i = 1; i <= 36; i++) {
    const it = (bal * rate) / 12;
    if (i <= 12) int1 += it;
    bal -= emi - it;
  }
  return { emi, totalPayable: emi * n, totalInterest: emi * n - P, ratio: (emi / income) * 100, int1, bal36: bal, fee: P * 0.01 };
}
function buildLoan(file) {
  const I = new Sheet("Inputs");
  I.cols = [26, 16];
  I.v("A1", "Home Loan Model");
  I.v("A3", "Loan amount").v("B3", 5000000, INR).v("A4", "Annual interest rate").v("B4", 0.085, "0.00%").v("A5", "Tenure (years)").v("B5", 15);
  I.v("A6", "Loan start date").v("B6", serial(2025, 4, 1), DATE).v("A7", "Processing fee %").v("B7", 0.01, "0.00%").v("A8", "Monthly income").v("B8", 150000, INR);
  const S = new Sheet("Schedule");
  ["Month", "Date", "Opening", "EMI", "Interest", "Principal", "Closing"].forEach((h, i) => S.v(colL(i) + "1", h));
  for (let m = 1; m <= 36; m++) {
    const r = m + 1;
    S.v("A" + r, m).f("B" + r, `EDATE(StartDate,A${r})`, DATE);
    if (m === 1) S.f("C" + r, "LoanAmount", INR2); else S.f("C" + r, `G${r - 1}`, INR2);
    S.f("D" + r, "Summary!$B$4", INR2).f("E" + r, `C${r}*AnnualRate/12`, INR2).f("F" + r, `D${r}-E${r}`, INR2).f("G" + r, `C${r}-F${r}`, INR2);
  }
  const R = new Sheet("Rates");
  R.hidden = true;
  R.v("A1", "Bank").v("B1", "Quoted rate");
  [["Alpha Bank", 0.0875], ["Beacon Finance", 0.0835], ["Crest Housing", 0.0855], ["Delta Credit", 0.0905]].forEach((x, i) => R.v("A" + (2 + i), x[0]).v("B" + (2 + i), x[1], "0.00%"));
  const M = new Sheet("Summary");
  M.cols = [28, 20];
  M.v("A1", "Loan Summary").v("A2", "All amounts in INR");
  const lines = [
    ["Monthly rate", "AnnualRate/12", "0.0000%"],
    ["Monthly EMI", "PMT(B3,TenureYears*12,-LoanAmount)", INR2],
    ["Total payable", "B4*TenureYears*12", INR],
    ["Total interest", "B5-LoanAmount", INR],
    ["Processing fee", "LoanAmount*Inputs!B7", INR],
    ["EMI to income ratio", "B4/Inputs!B8", "0.0%"],
    ["Loan end date", "EOMONTH(StartDate,TenureYears*12)", DATE],
    ["Balance after 36 months", "Schedule!G37", INR],
    ["Interest in year 1", "SUM(Schedule!E2:E13)", INR],
    ["Affordability", 'IF(B8<=0.4,"Affordable","Stretch")', null],
    ["First EMI date", "EDATE(StartDate,1)", DATE],
    ["Principal repaid in 3 years", "SUM(Schedule!F2:F37)", INR],
    ["Lowest quoted rate", "MIN(Rates!B2:B5)", "0.00%"],
    ["Lowest-rate bank", "INDEX(Rates!A2:A5,MATCH(MIN(Rates!B2:B5),Rates!B2:B5,0))", null],
  ];
  lines.forEach(([label, fm, z], i) => M.v("A" + (3 + i), label).f("B" + (3 + i), fm, z));
  writeWorkbook(file, [I, S, M, R], [["LoanAmount", "Inputs!$B$3"], ["AnnualRate", "Inputs!$B$4"], ["TenureYears", "Inputs!$B$5"], ["StartDate", "Inputs!$B$6"]]);
}

// ================================================================= 4. inventory
const CATS = {
  Electrical: ["Cable 1.5mm", "Cable 2.5mm", "Cable 4mm", "MCB 10A", "MCB 16A", "MCB 32A", "Switch 1-way", "Switch 2-way", "Socket 5A", "Socket 15A", "LED Bulb 9W", "LED Bulb 15W", "Tube Light 20W", "Fan Regulator", "Distribution Box", "Junction Box", "Conduit Pipe", "Insulation Tape", "Wire Connector", "Panel Light 12W"],
  Plumbing: ["PVC Pipe 1in", "PVC Pipe 2in", "CPVC Pipe 0.5in", "Elbow 90deg", "Tee Joint", "Ball Valve 0.5in", "Gate Valve 1in", "Brass Tap", "Shower Head", "Flush Tank", "Tank Float", "Teflon Tape", "Pipe Clamp", "Solvent Cement", "Gasket Set", "Bib Cock", "Angle Valve", "Waste Coupling", "Hose Pipe 10m", "Pressure Gauge"],
  Tools: ["Claw Hammer", "Screwdriver Set", "Adjustable Spanner", "Pliers", "Hacksaw", "Measuring Tape 5m", "Spirit Level", "Cordless Drill", "Drill Bit Set", "Angle Grinder", "Cutting Disc", "Safety Gloves", "Safety Goggles", "Utility Knife", "Wire Stripper", "Allen Key Set", "Pipe Wrench", "Crowbar", "Chisel Set", "Soldering Iron"],
  Fasteners: ["Wood Screw 1in", "Wood Screw 2in", "Machine Screw M4", "Machine Screw M6", "Hex Bolt M8", "Hex Bolt M10", "Hex Nut M8", "Hex Nut M10", "Washer M8", "Spring Washer M8", "Wall Plug 6mm", "Wall Plug 8mm", "Anchor Bolt", "Rivet 4mm", "Cable Tie 200mm", "Cable Tie 300mm", "Nail 2in", "Nail 3in", "Self Tapping Screw", "Eye Bolt"],
};
const COST_RANGE = { Electrical: [8, 450], Plumbing: [15, 600], Tools: [80, 4500], Fasteners: [1, 60] };
const SUPPLIER_OF = { Electrical: ["S01"], Plumbing: ["S02"], Tools: ["S03", "S05"], Fasteners: ["S04", "S05"] };
const SUPPLIERS = [["S01", "Apex Electricals", "Pune", 5], ["S02", "Bharat Pipes", "Mumbai", 9], ["S03", "Citadel Tools", "Nashik", 14], ["S04", "Delta Fasteners", "Pune", 3], ["S05", "Eastern Distributors", "Kolkata", 21]];
const MARKUP = { Electrical: 0.18, Plumbing: 0.22, Tools: 0.3, Fasteners: 0.35 };
function genInventory() {
  const r = rng(40412);
  const items = [];
  let n = 1;
  for (const [cat, names] of Object.entries(CATS)) {
    for (const name of names) {
      const [lo, hi] = COST_RANGE[cat];
      const sup = SUPPLIER_OF[cat];
      items.push({
        sku: "SKU" + String(1000 + n++),
        name, cat,
        qty: Math.floor(r() * 301),
        reorder: 10 + 5 * Math.floor(r() * 15),
        cost: lo + Math.floor(r() * (hi - lo + 1)),
        supplier: sup[Math.floor(r() * sup.length)],
      });
    }
  }
  // shuffle so categories interleave like a real list
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items.map((x, i) => ({ ...x, sku: "SKU" + (1001 + i) }));
}
function invFacts(items, factor = 1) {
  const need = (x) => x.qty <= x.reorder * factor;
  const sum = (a) => a.reduce((s, x) => s + x, 0);
  const val = (x) => x.qty * x.cost;
  const pl = items.filter((x) => x.cat === "Plumbing");
  const top = [...items].sort((a, b) => val(b) - val(a));
  return {
    reorderCount: items.filter(need).length,
    totalValue: sum(items.map(val)),
    elecValue: sum(items.filter((x) => x.cat === "Electrical").map(val)),
    toolsReorder: items.filter((x) => x.cat === "Tools" && need(x)).length,
    plumbAvgCost: sum(pl.map((x) => x.cost)) / pl.length,
    topItem: top[0].name,
    totalUnits: sum(items.map((x) => x.qty)),
    longestLead: SUPPLIERS.slice().sort((a, b) => b[3] - a[3])[0][1],
  };
}
function buildInventory(items, file) {
  const first = 4, last = 3 + items.length; // 4..83
  const S = new Sheet("Stock");
  S.cols = [9, 20, 11, 6, 8, 9, 9, 12, 9, 20];
  S.v("A1", "Warehouse Stock List").merge("A1:J1");
  ["SKU", "Item", "Category", "Qty", "Reorder Level", "Unit Cost", "Supplier ID", "Stock Value", "Status", "Supplier"].forEach((h, i) => S.v(colL(i) + "3", h));
  items.forEach((x, i) => {
    const r = first + i;
    S.v("A" + r, x.sku).v("B" + r, x.name).v("C" + r, x.cat).v("D" + r, x.qty).v("E" + r, x.reorder).v("F" + r, x.cost, INR).v("G" + r, x.supplier);
    S.f("H" + r, `D${r}*F${r}`, INR).f("I" + r, `IF(D${r}<=E${r}*SafetyFactor,"Reorder","OK")`);
    S.f("J" + r, `VLOOKUP(G${r},Suppliers!$A$4:$D$8,2,FALSE)`);
  });
  const tot = last + 2;
  S.v("A" + tot, "Total").f("D" + tot, `SUM(D${first}:D${last})`).f("H" + tot, `SUM(H${first}:H${last})`, INR);
  const P = new Sheet("Suppliers");
  P.cols = [12, 24, 12, 10];
  P.v("A1", "Approved Suppliers");
  ["Supplier ID", "Name", "City", "Lead Days"].forEach((h, i) => P.v(colL(i) + "3", h));
  SUPPLIERS.forEach((s, i) => s.forEach((v, j) => P.v(colL(j) + (4 + i), v)));
  P.v("A11", "Category").v("B11", "Markup %");
  Object.entries(MARKUP).forEach(([c, m], i) => P.v("A" + (12 + i), c).v("B" + (12 + i), m, "0%"));
  const A = new Sheet("Audit");
  A.hidden = true;
  A.v("A1", "Last stock count").v("B1", serial(2025, 9, 30), DATE);
  const M = new Sheet("Summary");
  M.cols = [32, 20];
  M.v("A1", "Inventory Summary").merge("A1:B1");
  M.v("A3", "Safety factor").v("B3", 1);
  const R = `Stock!`;
  const lines = [
    ["Items to reorder", `COUNTIF(${R}I${first}:I${last},"Reorder")`, "0"],
    ["Total stock value", `SUM(${R}H${first}:H${last})`, INR],
    ["Electrical stock value", `SUMIFS(${R}H${first}:H${last},${R}C${first}:C${last},"Electrical")`, INR],
    ["Tools items to reorder", `COUNTIFS(${R}C${first}:C${last},"Tools",${R}I${first}:I${last},"Reorder")`, "0"],
    ["Average Plumbing unit cost", `AVERAGEIFS(${R}F${first}:F${last},${R}C${first}:C${last},"Plumbing")`, INR2],
    ["Most valuable item", `INDEX(${R}B${first}:B${last},MATCH(MAX(${R}H${first}:H${last}),${R}H${first}:H${last},0))`, null],
    ["Lead days, supplier S03", "_xlfn.XLOOKUP(\"S03\",Suppliers!A4:A8,Suppliers!D4:D8)", "0"],
    ["Fasteners markup", 'VLOOKUP("Fasteners",Suppliers!A12:B15,2,FALSE)', "0%"],
    ["Total units in stock", `SUM(${R}D${first}:D${last})`, "#,##0"],
    ["Last stock count", "Audit!B1", DATE],
    ["Slowest supplier", "_xlfn.XLOOKUP(MAX(Suppliers!D4:D8),Suppliers!D4:D8,Suppliers!B4:B8)", null],
  ];
  lines.forEach(([label, fm, z], i) => M.v("A" + (5 + i), label).f("B" + (5 + i), fm, z));
  writeWorkbook(file, [S, M, P, A], [["SafetyFactor", "Summary!$B$3"]]);
}

// ================================================================= documents (content shared by docx and PDF)
const TERMS = [
  { t: "title", text: "Acme Cloud Services Subscription Agreement" },
  { t: "p", text: "This Agreement is made between Acme Cloud Ltd (\"Acme\") and the customer named in the order form (\"Customer\"). Version 3.2, effective 1 July 2025." },
  { t: "h1", text: "1. Definitions" },
  { t: "clause", n: "1.1", text: "\"Service\" means the hosted platform, APIs and support that Acme makes available to the Customer." },
  { t: "clause", n: "1.2", text: "\"Subscription Term\" means the period of 12 months starting on the date of the order form, renewing automatically for further periods of 12 months." },
  { t: "h1", text: "2. Plans and Fees" },
  { t: "clause", n: "2.1", text: "The Customer chooses one plan tier. The limits of each tier are set out in Table 1." },
  {
    t: "table", caption: "Table 1: Plan limits",
    rows: [
      ["Plan", "Users", "Storage (GB)", "API calls per month", "Price per month (USD)", "Support response (hours)"],
      ["Starter", "5", "50", "10,000", "49", "48"],
      ["Pro", "25", "500", "100,000", "199", "24"],
      ["Business", "100", "2,000", "1,000,000", "799", "8"],
      ["Enterprise", "500", "10,000", "10,000,000", "2,499", "1"],
    ],
  },
  { t: "clause", n: "2.2", text: "Fees are invoiced monthly in advance and are payable within 30 days of the invoice date." },
  { t: "clause", n: "2.3", text: "Late payments accrue interest at 1.5% per month on the overdue amount." },
  { t: "clause", n: "2.4", text: "On renewal Acme may increase fees by no more than 7% over the previous term." },
  { t: "h1", text: "3. Data and Security" },
  { t: "h2", text: "3.1 Customer Data" },
  { t: "clause", n: "3.1.1", text: "The Customer owns all Customer Data. Acme uses it only to provide the Service." },
  { t: "clause", n: "3.1.2", text: "Acme takes backups every day and keeps each backup for 35 days." },
  { t: "h2", text: "3.2 Security Measures" },
  { t: "p", text: "Acme maintains the following measures:" },
  { t: "li", text: "AES-256 encryption for data at rest" },
  { t: "li", text: "TLS 1.3 for data in transit" },
  { t: "li", text: "An independent SOC 2 Type II audit every year" },
  { t: "li", text: "Notification of a confirmed data breach within 72 hours" },
  { t: "h1", text: "4. Termination" },
  { t: "clause", n: "4.1", text: "Either party may terminate this Agreement for convenience by giving 60 days written notice." },
  { t: "clause", n: "4.2", text: "Either party may terminate for cause if the other party fails to remedy a material breach within 30 days of written notice." },
  { t: "clause", n: "4.3", text: "After termination the Customer may export its data for 45 days, after which Acme deletes it." },
  { t: "h1", text: "5. Liability and Service Levels" },
  { t: "clause", n: "5.1", text: "Acme's total liability is limited to the fees the Customer paid in the 12 months before the claim." },
  { t: "clause", n: "5.2", text: "If monthly uptime falls below 99.9%, the Customer receives a service credit of 10% of that month's fee. If uptime falls below 99%, the credit is 25%." },
  { t: "h1", text: "6. General" },
  { t: "clause", n: "6.1", text: "This Agreement is governed by the laws of the State of Delaware." },
];
const NOTES = [
  { t: "title", text: "Project Falcon - Weekly Sync" },
  { t: "p", text: "Date: 12 November 2025, 10:00. Location: Meeting Room 4 and video call." },
  { t: "h1", text: "Attendees" },
  { t: "li", text: "Priya Nair (Project Manager)" },
  { t: "li", text: "Tom Becker (Engineering Lead)" },
  { t: "li", text: "Aisha Khan (Design)" },
  { t: "li", text: "Luis Ortega (QA)" },
  { t: "h1", text: "Agenda" },
  { t: "ol", text: "Status of the login rewrite" },
  { t: "ol", text: "Beta launch date" },
  { t: "ol", text: "Budget request" },
  { t: "h1", text: "Discussion" },
  { t: "h2", text: "Login rewrite" },
  { t: "p", text: "Tom reported that the new login flow passes all unit tests, but a bug on Safari still logs users out after 15 minutes. Luis will re-run the full regression suite once the fix lands." },
  { t: "h2", text: "Beta launch" },
  { t: "p", text: "The team agreed the original launch date of 3 December 2025 is too tight. The beta will open to a cohort of 200 users." },
  { t: "h1", text: "Decisions" },
  { t: "li", text: "Launch date moved from 3 December to 10 December 2025." },
  { t: "li", text: "Beta cohort fixed at 200 users." },
  { t: "li", text: "A budget increase of 12,000 USD for extra device testing was approved." },
  { t: "h1", text: "Action Items" },
  {
    t: "table", caption: "",
    rows: [
      ["Task", "Owner", "Due"],
      ["Fix the Safari login bug", "Tom Becker", "19 November"],
      ["Update onboarding screens", "Aisha Khan", "21 November"],
      ["Send beta invitations", "Priya Nair", "24 November"],
      ["Run the regression suite", "Luis Ortega", "3 December"],
    ],
  },
  { t: "p", text: "Next meeting: 19 November 2025 at 10:00." },
];
const REPORT_PAGES = [
  [
    { t: "title", text: "Quarterly Operations Report - Q3 2025" },
    { t: "p", text: "Prepared by the Operations Office for the leadership team. All figures are for July to September 2025." },
    { t: "h1", text: "1. Executive Summary" },
    { t: "p", text: "Revenue for the quarter grew 12.4% year on year to USD 8.6 million. On-time delivery reached 94.2%, up from 91.0% in the previous quarter. Headcount at the end of September stood at 212." },
    { t: "p", text: "The main risk is the shortage of drivers in the western region, which is discussed in section 3." },
  ],
  [
    { t: "h1", text: "2. Operations" },
    { t: "h2", text: "2.1 Warehouse" },
    { t: "p", text: "The warehouse shipped 48,500 orders in the quarter. The picking error rate fell to 0.8%." },
    { t: "h2", text: "2.2 Customer Support" },
    { t: "p", text: "Support handled 12,340 tickets. The average first response time was 3.4 hours and customer satisfaction was 4.6 out of 5." },
  ],
  "COLUMNS",
  [
    { t: "h1", text: "4. Outlook" },
    { t: "p", text: "The revenue target for Q4 is USD 9.4 million. Operations plans to hire 15 people, mostly drivers. The largest risk to the plan is fuel cost volatility." },
  ],
];
const REPORT_COLS = {
  title: "3. Regional Review",
  left: [
    ["h2", "3.1 North"],
    ["p", "North region revenue fell 6% against the previous quarter because two large accounts paused orders. Both accounts are expected to resume in October."],
    ["h2", "3.2 East"],
    ["p", "East delivered the best on-time rate at 96.5%, helped by the new Kolkata cross-dock."],
  ],
  right: [
    ["h2", "3.3 South"],
    ["p", "South opened a new site in Pune with 85 staff and processed its first orders in August."],
    ["h2", "3.4 West"],
    ["p", "West lost 11 drivers during the quarter, which pushed its on-time rate down to 89.7%. Recruitment is under way."],
  ],
};
const INVOICE_LINES = [
  "BRIGHT SUPPLIES PVT LTD",
  "14 Industrial Estate, Pune 411019",
  "",
  "INVOICE No. INV-2025-0417",
  "Invoice date: 18 September 2025",
  "Due date: 18 October 2025",
  "Bill to: Kestrel Hospitality LLP",
  "",
  "Item                          Qty     Amount",
  "Cleaning supplies              40      18,400",
  "Paper towels                   25       7,250",
  "Hand sanitiser 5L              12       9,600",
  "",
  "Subtotal                              35,250",
  "GST 18%                                6,345",
  "TOTAL DUE                    INR      41,595",
];

// ---- docx
async function withFixedDate(fn) {
  const RealDate = Date;
  class FD extends RealDate {
    constructor(...a) {
      if (a.length === 0) super(FIXED_MS); else super(...a);
    }
    static now() { return FIXED_MS; }
  }
  globalThis.Date = FD;
  try { return await fn(); } finally { globalThis.Date = RealDate; }
}
async function buildDocx(items, file, title) {
  const D = docx;
  const kids = [];
  const cell = (text, head) =>
    new D.TableCell({ children: [new D.Paragraph({ children: [new D.TextRun({ text, bold: head })] })], width: { size: 1500, type: D.WidthType.DXA } });
  for (const it of items) {
    if (it.t === "title") kids.push(new D.Paragraph({ text: it.text, heading: D.HeadingLevel.TITLE }));
    else if (it.t === "h1") kids.push(new D.Paragraph({ text: it.text, heading: D.HeadingLevel.HEADING_1 }));
    else if (it.t === "h2") kids.push(new D.Paragraph({ text: it.text, heading: D.HeadingLevel.HEADING_2 }));
    else if (it.t === "p") kids.push(new D.Paragraph({ text: it.text }));
    else if (it.t === "clause") kids.push(new D.Paragraph({ children: [new D.TextRun({ text: it.n + " ", bold: true }), new D.TextRun(it.text)] }));
    else if (it.t === "li") kids.push(new D.Paragraph({ text: it.text, bullet: { level: 0 } }));
    else if (it.t === "ol") kids.push(new D.Paragraph({ text: it.text, numbering: { reference: "agenda", level: 0 } }));
    else if (it.t === "table") {
      if (it.caption) kids.push(new D.Paragraph({ children: [new D.TextRun({ text: it.caption, italics: true })] }));
      kids.push(new D.Table({ rows: it.rows.map((r, i) => new D.TableRow({ children: r.map((c) => cell(c, i === 0)) })) }));
      kids.push(new D.Paragraph({ text: "" }));
    }
  }
  const mkDoc = () => new D.Document({
    creator: "pocagi fixtures", title, description: "test fixture",
    numbering: { config: [{ reference: "agenda", levels: [{ level: 0, format: D.LevelFormat.DECIMAL, text: "%1.", alignment: D.AlignmentType.START }] }] },
    sections: [{ children: kids }],
  });
  const buf = await withFixedDate(() => D.Packer.toBuffer(mkDoc()));
  fs.writeFileSync(file, buf);
}

// ---- pdf
class PdfWriter {
  constructor(doc, font, bold) {
    this.doc = doc; this.font = font; this.bold = bold;
    this.W = 612; this.H = 792; this.M = 56;
    this.pageNo = 0; this.where = {};
    this.newPage();
  }
  newPage() { this.page = this.doc.addPage([this.W, this.H]); this.pageNo++; this.y = this.H - this.M; }
  wrap(text, size, font, width) {
    const out = []; let line = "";
    for (const w of text.split(/\s+/)) {
      const t = line ? line + " " + w : w;
      if (font.widthOfTextAtSize(t, size) > width && line) { out.push(line); line = w; } else line = t;
    }
    if (line) out.push(line);
    return out;
  }
  line(text, { size = 11, font = this.font, x = this.M, width = this.W - 2 * this.M, gap = 4, key } = {}) {
    const lines = this.wrap(text, size, font, width);
    if (this.y - lines.length * (size + gap) < this.M) this.newPage();
    if (key) this.where[key] = this.pageNo;
    for (const l of lines) {
      this.page.drawText(l, { x, y: this.y - size, size, font, color: rgb(0, 0, 0) });
      this.y -= size + gap;
    }
    return lines.length;
  }
  gapY(n) { this.y -= n; }
  item(it, keyOf) {
    const key = keyOf?.(it);
    if (it.t === "title") { this.line(it.text, { size: 20, font: this.bold, gap: 6, key }); this.gapY(8); }
    else if (it.t === "h1") { this.gapY(8); this.line(it.text, { size: 15, font: this.bold, key }); this.gapY(4); }
    else if (it.t === "h2") { this.gapY(4); this.line(it.text, { size: 12.5, font: this.bold, key }); this.gapY(2); }
    else if (it.t === "p") { this.line(it.text, { key }); this.gapY(4); }
    else if (it.t === "clause") { this.line(it.n + "  " + it.text, { key }); this.gapY(3); }
    else if (it.t === "li") { this.line("-  " + it.text, { x: this.M + 14, width: this.W - 2 * this.M - 14, key }); }
    else if (it.t === "table") {
      if (it.caption) this.line(it.caption, { font: this.bold, key });
      const cw = (this.W - 2 * this.M) / it.rows[0].length;
      it.rows.forEach((row, ri) => {
        if (this.y - 16 < this.M) this.newPage();
        row.forEach((c, ci) => this.page.drawText(c, { x: this.M + ci * cw, y: this.y - 10, size: 9, font: ri === 0 ? this.bold : this.font }));
        this.y -= 16;
      });
      this.gapY(6);
    }
  }
}
async function newPdf(title) {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle(title); doc.setProducer("pocagi fixtures"); doc.setCreator("pocagi fixtures");
  doc.setCreationDate(new Date(FIXED_MS)); doc.setModificationDate(new Date(FIXED_MS));
  const font = await doc.embedFont(StandardFonts.Helvetica), bold = await doc.embedFont(StandardFonts.HelveticaBold);
  return { doc, font, bold };
}
async function buildReportPdf(file) {
  const { doc, font, bold } = await newPdf("Quarterly Operations Report Q3 2025");
  const w = new PdfWriter(doc, font, bold);
  REPORT_PAGES.forEach((pg, i) => {
    if (i > 0) w.newPage();
    if (pg === "COLUMNS") {
      w.line(REPORT_COLS.title, { size: 15, font: bold });
      w.gapY(10);
      const top = w.y, colW = (w.W - 2 * w.M - 24) / 2;
      let yEnd = top;
      for (const [side, x] of [["left", w.M], ["right", w.M + colW + 24]]) {
        w.y = top;
        for (const [k, text] of REPORT_COLS[side]) {
          if (k === "h2") { w.gapY(4); w.line(text, { size: 12.5, font: bold, x, width: colW }); w.gapY(2); }
          else { w.line(text, { x, width: colW }); w.gapY(4); }
        }
        yEnd = Math.min(yEnd, w.y);
      }
    } else pg.forEach((it) => w.item(it));
  });
  const bytes = await doc.save({ useObjectStreams: false });
  fs.writeFileSync(file, bytes);
  return w.pageNo;
}
async function buildTermsPdf(file) {
  const { doc, font, bold } = await newPdf("Acme Cloud Services Subscription Agreement");
  const w = new PdfWriter(doc, font, bold);
  const keyOf = (it) => it.n || (it.text?.match(/^\d(\.\d)?/)?.[0]) || undefined;
  TERMS.forEach((it) => w.item(it, keyOf));
  fs.writeFileSync(file, await doc.save({ useObjectStreams: false }));
  return w.where;
}
function renderPng(pdfPath, pngPath) {
  // qlmanage rasterises at a requested size (sips renders PDFs at 72 dpi only); sips normalises the result.
  execFileSync("qlmanage", ["-t", "-s", "1700", "-o", TMP, pdfPath], { stdio: "ignore" });
  const ql = path.join(TMP, path.basename(pdfPath) + ".png");
  execFileSync("sips", ["-s", "format", "png", ql, "--out", pngPath], { stdio: "ignore" });
}
async function buildScannedAndPng(reportPdf, scannedFile, pngFile) {
  // scanned invoice: text page -> PNG -> a PDF whose only content is that image
  const src = await newPdf("invoice source");
  const p = src.doc.addPage([612, 792]);
  const mono = await src.doc.embedFont(StandardFonts.Courier);
  let y = 730;
  for (const l of INVOICE_LINES) {
    const head = l === INVOICE_LINES[0] || l.startsWith("INVOICE") || l.startsWith("TOTAL");
    p.drawText(l, { x: 50, y, size: head ? 15 : 13, font: head ? await src.doc.embedFont(StandardFonts.CourierBold) : mono });
    y -= 26;
  }
  const srcPdf = path.join(TMP, "invoice_src.pdf"), srcPng = path.join(TMP, "invoice_src.png");
  fs.writeFileSync(srcPdf, await src.doc.save());
  renderPng(srcPdf, srcPng);
  const out = await newPdf("Scanned invoice");
  const img = await out.doc.embedPng(fs.readFileSync(srcPng));
  const page = out.doc.addPage([612, 792]);
  const scale = Math.min(612 / img.width, 792 / img.height);
  page.drawImage(img, { x: 0, y: 792 - img.height * scale, width: img.width * scale, height: img.height * scale });
  fs.writeFileSync(scannedFile, await out.doc.save({ useObjectStreams: false }));
  // PNG of report page 2
  const rep = await PDFDocument.load(fs.readFileSync(reportPdf));
  const one = await PDFDocument.create();
  const [pg] = await one.copyPages(rep, [1]);
  one.addPage(pg);
  const onePdf = path.join(TMP, "report_p2.pdf");
  fs.writeFileSync(onePdf, await one.save());
  renderPng(onePdf, pngFile);
}

// ================================================================= main
const fx = (f) => path.join(OUT, f);
const EXCEL = process.argv.includes("--excel");
// Without --excel the workbooks have no cached formula values: they go to pending-excel/ and the
// questions that need Excel's values carry gold_pending. With --excel, Excel recalculates them
// into the fixtures folder and the pending folder is removed.
const PENDING = path.join(OUT, "pending-excel");
const ex = (name) => (EXCEL ? path.join(TMP, name + ".raw.xlsx") : path.join(PENDING, name + ".xlsx"));
const WB_NAMES = ["sales_ledger", "budget_vs_actuals", "loan_model", "inventory"];

async function main() {
  // --- data
  const salesRows = genSales();
  const sf = salesFacts(salesRows);
  const target = Math.round((sf.total * 1.08) / 100000) * 100000;
  const bud = genBudget();
  const items = genInventory();

  // uniqueness guards so gold answers are unambiguous
  const ranked = Object.entries(salesRows.reduce((m, x) => ((m[x.product] = (m[x.product] || 0) + x.revenue), m), {})).sort((a, b) => b[1] - a[1]);
  if (ranked[2][1] === ranked[3][1]) throw new Error("tie in top-3 products");
  const mxs = salesRows.filter((x) => x.revenue === sf.maxOrder);
  if (mxs.length !== 1) throw new Error("tie for max order");
  const iv = items.map((x) => x.qty * x.cost).sort((a, b) => b - a);
  if (iv[0] === iv[1]) throw new Error("tie for most valuable item");

  // --- workbooks: write raw (no cached values), let Excel calculate and save
  if (!EXCEL) fs.mkdirSync(PENDING, { recursive: true });
  buildSales(salesRows, ex("sales_ledger"), target);
  buildBudget(bud, ex("budget_vs_actuals"));
  buildLoan(ex("loan_model"));
  buildInventory(items, ex("inventory"));
  let W = {};
  if (EXCEL) {
    for (const n of WB_NAMES) {
      excelRecalc(ex(n), fx(n + ".xlsx"));
      console.log("excel recalculated", n);
    }
    W = Object.fromEntries(WB_NAMES.map((n) => [n, readWb(fx(n + ".xlsx"))]));
    fs.rmSync(PENDING, { recursive: true, force: true });
  }

  // --- documents
  await buildDocx(TERMS, fx("service_terms.docx"), "Acme Cloud Services Subscription Agreement");
  await buildDocx(NOTES, fx("meeting_notes.docx"), "Project Falcon Weekly Sync");
  const reportPages = await buildReportPdf(fx("ops_report_q3.pdf"));
  const termsPages = await buildTermsPdf(fx("service_terms.pdf"));
  await buildScannedAndPng(fx("ops_report_q3.pdf"), fx("scanned_invoice.pdf"), fx("ops_report_p2.png"));
  console.log("report pages", reportPages, "terms clause pages", JSON.stringify(termsPages));

  const commission = round2(sf.total * 0.05);
  const bf = budgetFacts(bud), if1 = invFacts(items, 1), lf = loanFacts();
  const WHATIFS = WHATIFS_DEF();
  const whatifGold = {};
  // --- independent cross-checks: facts computed from generation data vs Excel's cached values
  if (EXCEL) {
  const sx = W.sales_ledger;
  const reread = [];
  for (let r = 4; r <= 303; r++) {
    reread.push({ date: cellV(sx, "Sales", "A" + r), region: cellV(sx, "Sales", "B" + r), product: cellV(sx, "Sales", "C" + r), units: cellV(sx, "Sales", "D" + r), price: cellV(sx, "Sales", "E" + r), revenue: cellV(sx, "Sales", "F" + r) });
  }
  const sf2 = salesFacts(reread);
  for (const k of ["total", "units", "orders", "aov", "west", "gadgetEast", "gizmoAvg", "q1", "julyUnits", "northShare", "maxOrder", "widgetNorthUnits", "lastDate"]) same("sales." + k, sf[k], sf2[k]);
  same("sales.top3", sf.top3.join(), sf2.top3.join());
  const SM = (a) => cellV(sx, "Summary", a);
  same("Summary total", SM("B7"), sf.total); same("Summary units", SM("B8"), sf.units); same("Summary orders", SM("B9"), sf.orders);
  same("Summary aov", SM("B10"), sf.aov); same("Summary west", SM("B13"), sf.west); same("Summary widgetNorth", SM("B14"), sf.widgetNorthUnits);
  same("Summary gadgetEast", SM("B15"), sf.gadgetEast); same("Summary gizmoAvg", SM("B16"), sf.gizmoAvg); same("Summary q1", SM("B17"), sf.q1);
  same("Summary bestRegion", SM("B18"), sf.bestRegion); same("Summary margin", SM("B21"), sf.margin, 1e-9); same("Summary lastDate", SM("B22"), sf.lastDate);
  same("Sales share North", cellV(sx, "Sales", "J4") * 100, sf.northShare);
  same("commission", SM("B11"), commission);

  const bx = W.budget_vs_actuals;
  const bd2 = { budget: [], actual: [] };
  DEPTS.forEach((d, i) => {
    bd2.budget.push(SHORT.map((_, j) => cellV(bx, "Budget", colL(1 + j) + (4 + i))));
    bd2.actual.push(SHORT.map((_, j) => cellV(bx, "Actuals", colL(1 + j) + (4 + i))));
  });
  const bf2 = budgetFacts(bd2);
  for (const k of ["totB", "totA", "varPct", "overCount", "topOver", "salesMarActual", "mktgQ2Budget", "hrAvgActual", "withCont", "maxActualDept", "q1Actual"]) same("budget." + k, bf[k], bf2[k]);
  const BM = (a) => cellV(bx, "Summary", a);
  same("B total budget", BM("B4"), bf.totB); same("B total actual", BM("B5"), bf.totA); same("B over", BM("B7"), bf.overCount);
  same("B highest", BM("B8"), bf.maxActualDept); same("B q1", BM("B9"), bf.q1Actual); same("B cont", BM("B12"), bf.withCont);
  same("B sales mar", BM("B13"), bf.salesMarActual); same("B var%", BM("B14") * 100, bf.varPct);

  const ix = W.inventory;
  const inv2 = [];
  for (let r = 4; r <= 83; r++) inv2.push({ name: cellV(ix, "Stock", "B" + r), cat: cellV(ix, "Stock", "C" + r), qty: cellV(ix, "Stock", "D" + r), reorder: cellV(ix, "Stock", "E" + r), cost: cellV(ix, "Stock", "F" + r) });
  const if2 = invFacts(inv2.map((x) => ({ ...x })), 1);
  for (const k of ["reorderCount", "totalValue", "elecValue", "toolsReorder", "plumbAvgCost", "topItem", "totalUnits"]) same("inv." + k, if1[k], if2[k]);
  const IM = (a) => cellV(ix, "Summary", a);
  same("I reorder", IM("B5"), if1.reorderCount); same("I value", IM("B6"), if1.totalValue); same("I elec", IM("B7"), if1.elecValue);
  same("I tools", IM("B8"), if1.toolsReorder); same("I plumb", IM("B9"), if1.plumbAvgCost); same("I top", IM("B10"), if1.topItem);
  same("I units", IM("B13"), if1.totalUnits); same("I slowest", IM("B15"), if1.longestLead);

  const lx = W.loan_model;
  const LM = (a) => cellV(lx, "Summary", a);
  same("L emi", LM("B4"), lf.emi); same("L payable", LM("B5"), lf.totalPayable); same("L interest", LM("B6"), lf.totalInterest);
  same("L ratio", LM("B8") * 100, lf.ratio); same("L int1", LM("B11"), lf.int1); same("L bal36", LM("B10"), lf.bal36, 1e-9);
  same("L fee", LM("B7"), lf.fee);

  // --- what-if runs: apply the edit to a copy, Excel recalculates, read the result
  }
  function WHATIFS_DEF() { return [
    { id: "whatif-loan-rate-9", file: "loan_model", edit: { sheet: "Inputs", cell: "B4", value: 0.09 }, out: ["Summary", "B4"], js: () => loanFacts({ rate: 0.09 }).emi,
      q: "if the interest rate were 9%, what would my monthly EMI be?", unit: "currency" },
    { id: "whatif-loan-amount-60l", file: "loan_model", edit: { sheet: "Inputs", cell: "B3", value: 6000000 }, out: ["Summary", "B4"], js: () => loanFacts({ amount: 6000000 }).emi,
      q: "what happens to the EMI if I borrow 60 lakh instead?", unit: "currency" },
    { id: "whatif-loan-tenure-20", file: "loan_model", edit: { sheet: "Inputs", cell: "B5", value: 20 }, out: ["Summary", "B6"], js: () => loanFacts({ years: 20 }).totalInterest,
      q: "If I stretch the loan to 20 years, how much interest will I pay overall?", unit: "currency" },
    { id: "whatif-loan-tenure-10", file: "loan_model", edit: { sheet: "Inputs", cell: "B5", value: 10 }, out: ["Summary", "B4"], js: () => loanFacts({ years: 10 }).emi,
      q: "Suppose the tenure was only 10 years, what's the new monthly payment?", unit: "currency" },
    { id: "whatif-loan-income", file: "loan_model", edit: { sheet: "Inputs", cell: "B8", value: 100000 }, out: ["Summary", "B8"], js: () => loanFacts({ income: 100000 }).ratio / 100,
      q: "What would the EMI to income ratio be if my monthly income dropped to 1 lakh?", unit: "percent", scale100: true },
    { id: "whatif-sales-commission-7", file: "sales_ledger", edit: { sheet: "Summary", cell: "B3", value: 0.07 }, out: ["Summary", "B11"], js: () => round2(sf.total * 0.07),
      q: "If we paid 7% commission instead of 5%, how much would the commission come to?", unit: "currency" },
    { id: "whatif-budget-contingency-5", file: "budget_vs_actuals", edit: { sheet: "Summary", cell: "B3", value: 0.05 }, out: ["Summary", "B12"], js: () => budgetFacts(bud, 0.05).withCont,
      q: "What would the budget including contingency be with a 5% buffer?", unit: "currency" },
    { id: "whatif-budget-eng-jan", file: "budget_vs_actuals", edit: { sheet: "Budget", cell: "B4", value: 900000 }, out: ["Summary", "B4"],
      js: () => { const b = JSON.parse(JSON.stringify(bud)); b.budget[0][0] = 900000; return budgetFacts(b).totB; },
      q: "Say Engineering's January budget was 9 lakh. What would the total annual budget be then?", unit: "currency" },
    { id: "whatif-inv-safety-1.5", file: "inventory", edit: { sheet: "Summary", cell: "B3", value: 1.5 }, out: ["Summary", "B5"], js: () => invFacts(items, 1.5).reorderCount,
      q: "If we kept a 50% safety cushion over the reorder levels, how many items would need reordering?", unit: "count" },
    { id: "whatif-inv-safety-2", file: "inventory", edit: { sheet: "Summary", cell: "B3", value: 2 }, out: ["Summary", "B8"], js: () => invFacts(items, 2).toolsReorder,
      q: "And with the safety factor doubled, how many tools would be flagged to reorder?", unit: "count" },
  ]; }
  if (!EXCEL) for (const w of WHATIFS) whatifGold[w.id] = w.scale100 ? w.js() * 100 : w.js();
  if (EXCEL) for (const w of WHATIFS) {
    const copy = path.join(TMP, w.id + ".xlsx");
    excelRecalc(ex(w.file), copy, w.edit);
    const val = cellV(readWb(copy), w.out[0], w.out[1]);
    const js = w.js();
    same(w.id + " excel vs js", w.scale100 ? val : val, js, 1e-9);
    whatifGold[w.id] = w.scale100 ? val * 100 : val;
    console.log("what-if", w.id, val);
  }

  // --- questions
  const Q = [];
  const num = (value, unit = "number", o = {}) => ({ kind: "number", value: unit === "percent" ? Math.round(value * 100) / 100 : unit === "count" ? value : round2(value), unit, rel_tol: o.rel ?? (unit === "count" ? 0 : 0.005), abs_tol: o.abs ?? (unit === "percent" ? 0.1 : unit === "count" ? 0 : 0.01) });
  const text = (...facts) => ({ kind: "text", facts: facts.map((f) => (Array.isArray(f) ? f : [f])).map((f) => f.map((s) => s.toLowerCase())) });
  const dateAlts = (s) => {
    const d = fromSerial(s), iso = d.toISOString().slice(0, 10), M = MONTHS[d.getUTCMonth()], day = d.getUTCDate(), y = d.getUTCFullYear();
    const dd = String(day).padStart(2, "0"), mm = String(d.getUTCMonth() + 1).padStart(2, "0");
    return [iso, `${day} ${M} ${y}`, `${M} ${day}, ${y}`, `${dd}/${mm}/${y}`, `${M.slice(0, 3)} ${day}, ${y}`, `${day} ${M.slice(0, 3)} ${y}`, `${M} ${day} ${y}`];
  };
  const add = (id, category, files, question, gold, source) => Q.push({ id, category, files, question, gold, source });
  const cellSrc = (file, sheet, range) => ({ file, sheet, range });

  // data (25)
  const SL = "sales_ledger.xlsx", BU = "budget_vs_actuals.xlsx", IN = "inventory.xlsx", LO = "loan_model.xlsx";
  add("data-01", "data", [SL], "how much did we sell in total this year?", num(sf.total, "currency"), cellSrc(SL, "Sales", "F4:F303"));
  add("data-02", "data", [SL], "what's the West region's revenue", num(sf.west, "currency"), cellSrc(SL, "Sales", "B4:B303"));
  add("data-03", "data", [SL], "which three products brought in the most money?", text(...sf.top3), cellSrc(SL, "Sales", "C4:C303"));
  add("data-04", "data", [SL], "how many Gadget orders came from the East?", num(sf.gadgetEast, "count"), cellSrc(SL, "Sales", "B4:C303"));
  add("data-05", "data", [SL], "on average, how much is a Gizmo order worth?", num(sf.gizmoAvg, "currency"), cellSrc(SL, "Sales", "F4:F303"));
  add("data-06", "data", [SL], "revenue for the first quarter of 2025", num(sf.q1, "currency"), cellSrc(SL, "Sales", "A4:F303"));
  add("data-07", "data", [SL], "how many units did we ship in July?", num(sf.julyUnits, "count"), cellSrc(SL, "Sales", "A4:D303"));
  add("data-08", "data", [SL], "what share of our sales comes from the North?", num(sf.northShare, "percent"), cellSrc(SL, "Sales", "H4:J7"));
  add("data-09", "data", [SL], "what was the biggest single sale?", num(sf.maxOrder, "currency"), cellSrc(SL, "Sales", "F4:F303"));
  add("data-10", "data", [SL], "total Widget units sold up north", num(sf.widgetNorthUnits, "count"), cellSrc(SL, "Sales", "B4:D303"));
  add("data-11", "data", [BU], "how much did we actually spend across the whole year?", num(bf.totA, "currency"), cellSrc(BU, "Actuals", "N10"));
  add("data-12", "data", [BU], "which department blew its budget by the most?", text(bf.topOver), cellSrc(BU, "Variance", "A2:D7"));
  add("data-13", "data", [BU], "what did Sales actually spend in March?", num(bf.salesMarActual, "currency"), cellSrc(BU, "Actuals", "D5"));
  add("data-14", "data", [BU], "how many departments went over budget?", num(bf.overCount, "count"), cellSrc(BU, "Variance", "F2:F7"));
  add("data-15", "data", [BU], "what's Marketing's budget for Q2 (April to June)?", num(bf.mktgQ2Budget, "currency"), cellSrc(BU, "Budget", "E6:G6"));
  add("data-16", "data", [BU], "overall, are we over or under budget, and by what percent?", num(bf.varPct, "percent"), cellSrc(BU, "Variance", "E8"));
  add("data-17", "data", [BU], "average monthly actual for HR", num(bf.hrAvgActual, "currency"), cellSrc(BU, "Actuals", "B8:M8"));
  add("data-18", "data", [IN], "how many stock items need to be reordered right now?", num(if1.reorderCount, "count"), cellSrc(IN, "Stock", "I4:I83"));
  add("data-19", "data", [IN], "what is the total value of our electrical stock?", num(if1.elecValue, "currency"), cellSrc(IN, "Stock", "C4:H83"));
  add("data-20", "data", [IN], "which item do we have the most money tied up in?", text(if1.topItem), cellSrc(IN, "Stock", "B4:H83"));
  add("data-21", "data", [IN], "average cost of a plumbing item", num(if1.plumbAvgCost, "currency"), cellSrc(IN, "Stock", "C4:F83"));
  add("data-22", "data", [IN], "how many tool items are at or below their reorder level?", num(if1.toolsReorder, "count"), cellSrc(IN, "Stock", "C4:I83"));
  add("data-23", "data", [IN], "which supplier takes the longest to deliver?", text(if1.longestLead), cellSrc(IN, "Suppliers", "A4:D8"));
  add("data-24", "data", [LO], "how much interest will I pay over the life of the loan?", num(lf.totalInterest, "currency"), cellSrc(LO, "Summary", "B6"));
  add("data-25", "data", [LO], "how much of my payments in the first year is interest?", num(lf.int1, "currency"), cellSrc(LO, "Schedule", "E2:E13"));

  // cell / formula (10)
  add("cell-01", "cell", [SL], "what is the commission payable in the Summary sheet?", num(commission, "currency"), cellSrc(SL, "Summary", "B11"));
  add("cell-02", "cell", [SL], "how is the commission payable worked out?", text(["total revenue", "b7"], ["commission rate", "b3", "5%"]), cellSrc(SL, "Summary", "B11"));
  add("cell-03", "cell", [LO], "what's the monthly EMI on the Summary sheet?", num(lf.emi, "currency"), cellSrc(LO, "Summary", "B4"));
  add("cell-04", "cell", [LO], "how is the EMI calculated?", text(["pmt"], ["rate", "b3"], ["tenure", "years", "months", "tenureyears"], ["loan amount", "loanamount"]), cellSrc(LO, "Summary", "B4"));
  add("cell-05", "cell", [LO], "when does the loan end?", text(dateAlts(serial(2040, 4, 30))), cellSrc(LO, "Summary", "B9"));
  add("cell-06", "cell", [BU], "how is the variance percent calculated for each department?", text(["variance", "d2"], ["budget", "b2"], ["iferror", "divid", "/"]), cellSrc(BU, "Variance", "E2"));
  add("cell-07", "cell", [IN], "how does the Status column decide whether to reorder?", text(["reorder"], ["qty", "quantity", "d4"], ["safety factor", "safetyfactor"]), cellSrc(IN, "Stock", "I4"));
  add("cell-08", "cell", [SL], "what is the target achievement percentage in the summary?", num((sf.total / target) * 100, "percent"), cellSrc(SL, "Summary", "B12"));
  add("cell-09", "cell", [IN], "what is the lead time for supplier S03?", num(SUPPLIERS[2][3], "count"), cellSrc(IN, "Summary", "B11"));
  add("cell-10", "cell", [SL], "which cells does the Gross margin figure depend on?", text(["calc"], ["margin", "e2:e6"]), cellSrc(SL, "Summary", "B21"));

  // what-if (10)
  for (const w of WHATIFS) {
    const wif = { file: w.file + ".xlsx", sheet: w.out[0], range: w.out[1], edit: { sheet: w.edit.sheet, cell: w.edit.cell, value: w.edit.value } };
    add(w.id, "whatif", [w.file + ".xlsx"], w.q, num(whatifGold[w.id], w.unit), wif);
  }

  // document (15)
  const TS = "service_terms.docx", TP = "service_terms.pdf", MN = "meeting_notes.docx", RP = "ops_report_q3.pdf", PNG = "ops_report_p2.png", SC = "scanned_invoice.pdf";
  const sec = (file, section, quote, page) => ({ file, section, quote, ...(page ? { page } : {}) });
  add("doc-01", "document", [TS], "what interest do they charge if we pay late?", num(1.5, "percent", { abs: 0.01 }), sec(TS, "2.3", "interest at 1.5% per month"));
  add("doc-02", "document", [TS], "how much storage do I get on the Pro plan?", num(500, "count"), sec(TS, "Table 1", "Pro"));
  add("doc-03", "document", [TS], "how fast does support respond on the Enterprise tier?", text(["1 hour", "one hour", "1 hr", "within 1"]), sec(TS, "Table 1", "Enterprise"));
  add("doc-04", "document", [TS], "how much notice do I have to give to cancel the contract?", num(60, "count"), sec(TS, "4.1", "60 days written notice"));
  add("doc-05", "document", [TP], "how long are daily backups kept?", num(35, "count"), sec(TP, "3.1.2", "keeps each backup for 35 days", termsPages["3.1.2"]));
  add("doc-06", "document", [TS], "what service credit do we get if uptime drops under 99%?", num(25, "percent", { abs: 0.01 }), sec(TS, "5.2", "the credit is 25%"));
  add("doc-07", "document", [MN], "what's the new launch date that was agreed?", text(["10 december", "december 10", "dec 10", "2025-12-10", "10/12/2025"]), sec(MN, "Decisions", "Launch date moved from 3 December to 10 December 2025"));
  add("doc-08", "document", [MN], "who is fixing the login bug and by when?", text(["tom"], ["19 november", "november 19", "nov 19"]), sec(MN, "Action Items", "Fix the Safari login bug"));
  add("doc-09", "document", [MN], "how much extra budget did they approve?", num(12000, "currency"), sec(MN, "Decisions", "budget increase of 12,000 USD"));
  add("doc-10", "document", [PNG], "what was the average first response time for support?", num(3.4, "number", { abs: 0.01 }), { file: PNG, page: 1, section: "2.2 Customer Support", quote: null });
  add("doc-11", "document", [RP], "how many people did the new Pune site start with?", num(85, "count"), sec(RP, "3.3 South", "new site in Pune with 85 staff", 3));
  add("doc-12", "document", [SC], "what's the total due on the scanned invoice?", num(41595, "currency"), { file: SC, page: 1, section: null, quote: null });
  add("doc-13", "document", [TS], "who is the CEO of Acme Cloud?", { kind: "refusal" }, { file: TS, section: null, quote: null });
  add("doc-14", "document", [MN], "which office did they approve the extra budget for?", { kind: "refusal" }, { file: MN, section: null, quote: null });
  add("doc-15", "document", [RP], "what was the marketing spend in the quarter?", { kind: "refusal" }, { file: RP, section: null, quote: null });

  if (!EXCEL) for (const q of Q) if (q.category === "cell" || q.category === "whatif") q.gold_pending = "excel";
  const counts = Q.reduce((m, q) => ((m[q.category] = (m[q.category] || 0) + 1), m), {});
  if (Q.length !== 60 || counts.data !== 25 || counts.cell !== 10 || counts.whatif !== 10 || counts.document !== 15) throw new Error("wrong breakdown " + JSON.stringify(counts));
  const out = { version: 1, excel_recalculated: EXCEL, generated_by: "scripts/make_doc_fixtures.mjs", count: Q.length, questions: Q };
  const files = fs.readdirSync(OUT).filter((n) => /\.(docx|pdf|png)$/.test(n));
  const manifest = {
    note: "Generated by scripts/make_doc_fixtures.mjs. Workbooks with excel_recalculated=false have no cached formula values and sit in pending-excel/.",
    excel_recalculated: EXCEL,
    workbooks: Object.fromEntries(WB_NAMES.map((n) => [n + ".xlsx", { path: (EXCEL ? "" : "pending-excel/") + n + ".xlsx", excel_recalculated: EXCEL }])),
    documents: files,
  };
  fs.writeFileSync(fx("manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  fs.writeFileSync(fx("docs_questions.json"), JSON.stringify(out, null, 2) + "\n");
  console.log("questions", JSON.stringify(counts), "cross-checks passed:", crossChecks);
  fs.rmSync(TMP, { recursive: true, force: true });
}
main().catch((e) => { console.error(e); process.exit(1); });
