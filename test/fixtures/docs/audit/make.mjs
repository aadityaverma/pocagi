// Generates the audit fixture workbooks and manifest.json (run: node test/fixtures/docs/audit/make.mjs).
// Clean workbooks must produce no findings; fault workbooks carry planted faults listed in the manifest.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import XLSX from "xlsx";

XLSX.set_fs(fs);
const here = path.dirname(fileURLToPath(import.meta.url));
const manifest = [];

/** sheets: {Name: {A1: 5 | "=B1*2" | "text" | {err: 23}}}; opts: {hiddenSheets, hiddenRows:{Sheet:[rows]}, names:[{Name, Ref}]} */
function book(file, sheets, meta, opts = {}) {
  const wb = XLSX.utils.book_new();
  for (const [name, cells] of Object.entries(sheets)) {
    const ws = {};
    let maxR = 1, maxC = 0;
    for (const [a, v] of Object.entries(cells)) {
      const p = XLSX.utils.decode_cell(a);
      maxR = Math.max(maxR, p.r + 1);
      maxC = Math.max(maxC, p.c);
      if (typeof v === "number") ws[a] = { t: "n", v };
      else if (typeof v === "string" && v.startsWith("=")) ws[a] = { t: "n", f: v.slice(1) };
      else if (v && typeof v === "object" && "err" in v) ws[a] = { t: "e", v: v.err, f: v.f };
      else ws[a] = { t: "s", v: String(v) };
    }
    ws["!ref"] = `A1:${XLSX.utils.encode_col(maxC)}${maxR}`;
    const hr = opts.hiddenRows?.[name];
    if (hr) ws["!rows"] = Array.from({ length: Math.max(...hr) }, (_, i) => (hr.includes(i + 1) ? { hidden: true } : {}));
    XLSX.utils.book_append_sheet(wb, ws, name);
  }
  wb.Workbook = {
    Sheets: Object.keys(sheets).map((n) => ({ Hidden: opts.hiddenSheets?.includes(n) ? 1 : 0 })),
    Names: opts.names || [],
  };
  XLSX.writeFile(wb, path.join(here, file));
  manifest.push({ file, clean: !meta.expected, expected: meta.expected || [], acceptable: meta.acceptable || [] });
}

const col = (i) => XLSX.utils.encode_col(i);

// ---- clean 1: a quarterly P&L with everything a careful analyst does ---------------------------------------------
{
  const pl = { A1: "Item", F1: "Total" };
  ["Q1", "Q2", "Q3", "Q4"].forEach((q, i) => (pl[`${col(i + 1)}1`] = q));
  const items = ["Licences", "Services", "Support", "Hardware", "Training", "Other", "Refunds"];
  items.forEach((it, r) => {
    pl[`A${r + 2}`] = it;
    for (let c = 1; c <= 4; c++) pl[`${col(c)}${r + 2}`] = 1000 * (r + 1) + c * 137;
    pl[`F${r + 2}`] = `=SUM(B${r + 2}:E${r + 2})`;
  });
  pl.A9 = "Total revenue";
  for (let c = 1; c <= 5; c++) pl[`${col(c)}9`] = `=SUM(${col(c)}2:${col(c)}8)`;
  pl.A10 = "Tax";
  for (let c = 1; c <= 5; c++) pl[`${col(c)}10`] = `=${col(c)}9*Inputs!$B$1`;
  pl.A11 = "Annualised";
  for (let c = 1; c <= 4; c++) pl[`${col(c)}11`] = `=${col(c)}9*12`;
  pl.A12 = "Per cent of total";
  for (let c = 1; c <= 4; c++) pl[`${col(c)}12`] = `=ROUND(${col(c)}9/$F$9*100,2)`;
  pl.A13 = "Flag";
  for (let c = 1; c <= 4; c++) pl[`${col(c)}13`] = `=IF(${col(c)}9>0,1,0)`;
  pl.A14 = "Label";
  for (let c = 1; c <= 4; c++) pl[`${col(c)}14`] = `="Revenue 18% of "&${col(c)}9`;
  pl.A15 = "Magnitude";
  for (let c = 1; c <= 4; c++) pl[`${col(c)}15`] = `=LOG10(${col(c)}9)`;
  pl.A16 = "Lookup";
  pl.B16 = "=VLOOKUP(A2,Inputs!A5:B7,2,FALSE)";
  pl.C16 = "=VLOOKUP(A3,Inputs!A5:B7,2,FALSE)";
  pl.D16 = "=VLOOKUP(A4,Inputs!A5:B7,2,FALSE)";
  pl.E16 = "=VLOOKUP(A5,Inputs!A5:B7,2,FALSE)";
  const inputs = { A1: "Tax rate", B1: 0.18, A5: "Licences", B5: 3, A6: "Services", B6: 4, A7: "Support", B7: 5 };
  const years = { A1: "Year" };
  [2021, 2022, 2023, 2024].forEach((y, i) => (years[`${col(i + 1)}1`] = y));
  for (let r = 2; r <= 6; r++) for (let c = 1; c <= 4; c++) years[`${col(c)}${r}`] = 100 * r + c * 10;
  for (let c = 1; c <= 4; c++) years[`${col(c)}7`] = `=SUM(${col(c)}2:${col(c)}6)`;
  const seg = { A1: "Segment" };
  [10, 20, 30, 15, 25, 35].forEach((v, i) => (seg[`B${i < 3 ? i + 2 : i + 3}`] = v));
  seg.A5 = "Subtotal A"; seg.B5 = "=SUM(B2:B4)";
  seg.A9 = "Subtotal B"; seg.B9 = "=SUM(B6:B8)";
  seg.A10 = "Grand total"; seg.B10 = "=B5+B9";
  seg.A12 = "Visible total"; seg.B12 = "=SUBTOTAL(9,B2:B9)";
  book("clean_budget.xlsx", { "P&L": pl, Inputs: inputs, Years: years, Seg: seg }, {});
}

// ---- clean 2: loan schedule (first row differs, totals at the bottom, a rate input) ---------------------------
{
  const s = { A1: "Period", B1: "Opening", C1: "Interest", D1: "Principal", E1: "Closing", H1: "Rate", I1: 0.07, H2: "Loan", I2: 120000, H3: "Payment", I3: "=-PMT(I1/12,24,I2)" };
  for (let r = 2; r <= 13; r++) {
    s[`A${r}`] = r - 1;
    s[`B${r}`] = r === 2 ? "=I2" : `=E${r - 1}`;
    s[`C${r}`] = `=B${r}*$I$1/12`;
    s[`D${r}`] = `=$I$3-C${r}`;
    s[`E${r}`] = `=B${r}-D${r}`;
  }
  s.A14 = "Total"; s.C14 = "=SUM(C2:C13)"; s.D14 = "=SUM(D2:D13)";
  book("clean_loan.xlsx", { Loan: s }, {});
}

// ---- clean 3: a forecast row with growth, total at the right end, YoY ---------------------------------------------
{
  const s = { A1: "Year", A2: "Sales", A3: "Growth", A4: "Cost", A5: "Margin", A7: "Growth assumption", B7: 0.05 };
  for (let c = 1; c <= 8; c++) s[`${col(c)}1`] = 2020 + c;
  s.B2 = 5000;
  for (let c = 2; c <= 8; c++) s[`${col(c)}2`] = `=${col(c - 1)}2*(1+$B$7)`;
  for (let c = 2; c <= 8; c++) s[`${col(c)}3`] = `=${col(c)}2/${col(c - 1)}2-1`;
  for (let c = 1; c <= 8; c++) s[`${col(c)}4`] = 3000 + c * 111;
  for (let c = 1; c <= 8; c++) s[`${col(c)}5`] = `=${col(c)}2-${col(c)}4`;
  s.J1 = "Total"; s.J2 = "=SUM(B2:I2)"; s.J4 = "=SUM(B4:I4)"; s.J5 = "=SUM(B5:I5)";
  book("clean_forecast.xlsx", { Forecast: s }, {});
}

// ---- faults ------------------------------------------------------------------------------------------------------
book("fault_circular.xlsx", {
  Model: { A1: "x", B2: "=B3+1", B3: "=B2*2", B4: "=B2+B3", E1: "=E1+1", D1: 5 },
}, {
  expected: [
    { check: "circular", sheet: "Model", cell: "B2" }, { check: "circular", sheet: "Model", cell: "B3" }, { check: "circular", sheet: "Model", cell: "E1" },
    { check: "circular", sheet: "Model", cell: "B4" },
  ],
});

book("fault_external.xlsx", {
  Plan: { A1: 10, C2: "=[1]Sheet1!A1*2", C3: "='[Budget.xlsx]Plan'!B2+A1", C4: "=A1+1" },
}, {
  expected: [{ check: "external-link", sheet: "Plan", cell: "C2" }, { check: "external-link", sheet: "Plan", cell: "C3" }],
});

book("fault_ref.xlsx", {
  Calc: {
    A1: 5, B2: "=Gone!A1", B3: "=SUM(Gone!A1:A3)", B4: "=#REF!+1", C2: { err: 23, f: "#REF!" },
    B6: "=Hid!A1*2", A10: 1, A11: 2, A12: 3, A13: 4, B13: "=SUM(A10:A13)", D1: "=Rate*2",
  },
  Hid: { A1: 7 },
}, {
  expected: [
    { check: "ref-error", sheet: "Calc", cell: "B2" }, { check: "ref-error", sheet: "Calc", cell: "B3" }, { check: "ref-error", sheet: "Calc", cell: "B4" },
    { check: "ref-error", sheet: "Calc", cell: "C2" }, { check: "hidden", sheet: "Calc", cell: "B6" }, { check: "hidden", sheet: "Calc", cell: "B13" },
    { check: "hidden", sheet: "(workbook)", cell: "name:Rate" },
  ],
}, { hiddenSheets: ["Hid"], hiddenRows: { Calc: [12] }, names: [{ Name: "Rate", Ref: "Gone!$A$1" }] });

{
  const s = { A1: "Item", B1: "Net", C1: "Qty", D1: "Price", E1: "Gross", F1: "Adj" };
  for (let r = 2; r <= 8; r++) { s[`C${r}`] = r; s[`D${r}`] = 10 * r; s[`B${r}`] = `=C${r}*D${r}`; }
  s.E2 = "=B2*1.18"; s.E3 = "=B3*1.18"; s.E4 = "=B4*1.18"; s.F2 = "=C2+500";
  s.E5 = "=B5*C5"; s.E6 = "=B6*C6"; s.E7 = "=B7*C7"; s.E8 = "=B8*C8";
  for (const c of ["B", "C", "D", "E", "F"]) { s[`${c}10`] = 3; s[`${c}11`] = 4; }
  for (const c of ["B", "C", "E", "F"]) s[`${c}12`] = `=${c}10+${c}11`;
  s.D12 = 40;
  book("fault_hardcode.xlsx", { Model: s }, {
    expected: [
      { check: "hard-coded", sheet: "Model", cell: "E2" }, { check: "hard-coded", sheet: "Model", cell: "E3" }, { check: "hard-coded", sheet: "Model", cell: "E4" },
      { check: "hard-coded", sheet: "Model", cell: "F2" }, { check: "hard-coded", sheet: "Model", cell: "D12" },
    ],
  });
}

{
  const s = { A1: "Item", B1: "Qty", C1: "Price", D1: "Total" };
  for (let r = 2; r <= 9; r++) { s[`B${r}`] = r; s[`C${r}`] = 5 + r; s[`D${r}`] = `=B${r}*C${r}`; }
  s.D6 = "=B6+C6";
  for (const c of ["B", "C", "D", "E", "F", "G"]) { s[`${c}12`] = 7; s[`${c}13`] = 2; }
  for (const c of ["B", "C", "D", "F", "G"]) s[`${c}14`] = `=${c}12+${c}13`;
  s.E14 = "=E12-E13";
  book("fault_pattern.xlsx", { Model: s }, {
    expected: [{ check: "pattern-break", sheet: "Model", cell: "D6" }, { check: "pattern-break", sheet: "Model", cell: "E14" }],
  });
}

{
  const s = { A1: "x" };
  for (let r = 2; r <= 12; r++) s[`B${r}`] = r * 10;
  s.B13 = "=SUM(B2:B11)";
  for (let r = 2; r <= 9; r++) s[`C${r}`] = r * 3;
  s.C10 = "=SUM(C2:C4)+SUM(C6:C9)";
  [5, 6, 7].forEach((v, i) => { s[`D${i + 2}`] = v; });
  s.D5 = "=SUM(D2:D4)";
  [8, 9, 10].forEach((v, i) => { s[`D${i + 6}`] = v; });
  s.D9 = "=SUM(D6:D8)";
  s.D10 = "=SUM(D2:D9)";
  book("fault_totals.xlsx", { S: s }, {
    expected: [{ check: "total-range", sheet: "S", cell: "B13" }, { check: "total-range", sheet: "S", cell: "C10" }, { check: "total-range", sheet: "S", cell: "D10" }],
  });
}

fs.writeFileSync(path.join(here, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
console.log(`wrote ${manifest.length} workbooks`);
