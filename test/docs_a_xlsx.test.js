import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as XLSX from "xlsx";
import { parseWorkbook } from "../src/docs/ingest/xlsx.js";
import { detectTables, currencyUnit } from "../src/docs/model/tables.js";
import { checkZip } from "../src/docs/ingest/zip_guard.js";
import { LIMITS, ParseError } from "../src/docs/model/types.js";

const FIX = new URL("./fixtures/docs/excel-a/", import.meta.url);
const fixture = (n) => new Uint8Array(fs.readFileSync(new URL(n, FIX)));

/** Build a workbook from {sheetName: {A1: cell, ..., "!merges": [...]}}. */
function build(sheets, { names, hidden = [], bookType = "xlsx" } = {}) {
  const wb = XLSX.utils.book_new();
  for (const [sn, cells] of Object.entries(sheets)) {
    const ws = {};
    let maxR = 0, maxC = 0;
    for (const [a, c] of Object.entries(cells)) {
      if (a.startsWith("!")) { ws[a] = c; continue; }
      ws[a] = c;
      const p = XLSX.utils.decode_cell(a);
      maxR = Math.max(maxR, p.r); maxC = Math.max(maxC, p.c);
    }
    ws["!ref"] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: maxR, c: maxC } });
    XLSX.utils.book_append_sheet(wb, ws, sn);
  }
  wb.Workbook = { Names: names || [], Sheets: Object.keys(sheets).map((n) => ({ Hidden: hidden.includes(n) ? 1 : 0 })) };
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType }));
}
const s = (v) => ({ t: "s", v });
const n = (v, z) => (z ? { t: "n", v, z } : { t: "n", v });
const get = (p, sheet, a) => p.workbook.sheets.find((x) => x.name === sheet).cells.find((c) => c.a === a);

test("cells: values, formulas, formats, errors, booleans, dates", async () => {
  const bytes = build({
    S: {
      A1: s("Item"), B1: s("Amount"), C1: s("When"), D1: s("Ok"),
      A2: s("a"), B2: n(1234.5, '"₹"#,##0.00'), C2: n(45658, "yyyy-mm-dd"), D2: { t: "b", v: true },
      A3: s("b"), B3: { t: "n", v: 2469, f: "B2*2", z: "General" }, C3: { t: "n", v: 45659, f: "C2+1", z: "dd/mm/yyyy" }, D3: { t: "e", v: 7, w: "#DIV/0!" },
    },
  });
  const p = await parseWorkbook(bytes, "x.xlsx");
  assert.equal(p.kind, "xlsx");
  assert.equal(p.size, bytes.length);
  assert.match(p.id, /^[0-9a-f]{64}$/);
  const b2 = get(p, "S", "B2");
  assert.deepEqual([b2.t, b2.v, b2.z], ["number", 1234.5, '"₹"#,##0.00']);
  assert.equal(b2.w, "₹1,234.50");
  const b3 = get(p, "S", "B3");
  assert.equal(b3.f, "B2*2");
  assert.equal(b3.v, 2469);
  assert.equal(get(p, "S", "C2").t, "date");
  assert.equal(get(p, "S", "C2").v, 45658);
  assert.equal(get(p, "S", "C3").t, "date");
  assert.equal(get(p, "S", "C3").f, "C2+1");
  assert.deepEqual([get(p, "S", "D2").t, get(p, "S", "D2").v], ["boolean", true]);
  assert.deepEqual([get(p, "S", "D3").t, get(p, "S", "D3").v], ["error", "#DIV/0!"]);
  assert.equal(p.workbook.sheets[0].range, "A1:D3");
  // JSON-safe
  assert.deepEqual(JSON.parse(JSON.stringify(p)), p);
});

test("hidden sheet, order, defined names with scope", async () => {
  const bytes = build(
    { First: { A1: s("x"), B1: n(1) }, Secret: { A1: s("y"), B1: n(2) }, Last: { A1: s("z"), B1: n(3) } },
    { hidden: ["Secret"], names: [{ Name: "Rate", Ref: "First!$B$1" }, { Name: "Local", Ref: "Last!$B$1", Sheet: 2 }] },
  );
  const p = await parseWorkbook(bytes, "h.xlsx");
  assert.deepEqual(p.workbook.sheets.map((x) => [x.name, x.hidden]), [["First", false], ["Secret", true], ["Last", false]]);
  assert.ok(p.issues.some((i) => /hidden/.test(i.message) && i.where === "Secret"));
  assert.deepEqual(p.workbook.names.find((x) => x.name === "Rate"), { name: "Rate", ref: "First!$B$1" });
  assert.deepEqual(p.workbook.names.find((x) => x.name === "Local"), { name: "Local", ref: "Last!$B$1", sheet: "Last" });
});

test("merges are kept; stacked merged headers join with ' / '", async () => {
  const bytes = build({
    S: {
      A1: s("Region"), B1: s("2024"), D1: s("2025"),
      B2: s("Q1"), C2: s("Q2"), D2: s("Q1"), E2: s("Q2"),
      A3: s("North"), B3: n(1), C3: n(2), D3: n(3), E3: n(4),
      A4: s("South"), B4: n(5), C4: n(6), D4: n(7), E4: n(8),
      "!merges": [XLSX.utils.decode_range("B1:C1"), XLSX.utils.decode_range("D1:E1"), XLSX.utils.decode_range("A1:A2")],
    },
  });
  const p = await parseWorkbook(bytes, "m.xlsx");
  assert.deepEqual(p.workbook.sheets[0].merges, ["B1:C1", "D1:E1", "A1:A2"]);
  const [t] = p.workbook.sheets[0].tables;
  assert.equal(p.workbook.sheets[0].tables.length, 1);
  assert.deepEqual(t.columns.map((c) => c.name), ["Region", "2024 / Q1", "2024 / Q2", "2025 / Q1", "2025 / Q2"]);
  assert.equal(t.range, "A1:E4");
  assert.equal(t.headerRow, 2);
  assert.equal(t.rows, 2);
});

test("two tables on one sheet, side by side and stacked, plus a title row", async () => {
  const bytes = build({
    S: {
      A1: s("Quarterly report"),
      A2: s("Name"), B2: s("Score"),
      A3: s("Ann"), B3: n(10), A4: s("Bob"), B4: n(20),
      D2: s("City"), E2: s("Pop"),
      D3: s("Pune"), E3: n(7), D4: s("Delhi"), E4: n(30), D5: s("Agra"), E5: n(2),
      A8: s("Item"), B8: s("Cost"), C8: s("Share"),
      A9: s("pen"), B9: n(5, '"$"#,##0'), C9: n(0.25, "0.0%"),
      A10: s("ink"), B10: n(15, '"$"#,##0'), C10: n(0.75, "0.0%"),
      "!merges": [XLSX.utils.decode_range("A1:E1")],
    },
  });
  const p = await parseWorkbook(bytes, "t.xlsx");
  const ts = p.workbook.sheets[0].tables;
  assert.deepEqual(ts.map((t) => t.range), ["A2:B4", "D2:E5", "A8:C10"]);
  assert.deepEqual(ts.map((t) => t.rows), [2, 3, 2]);
  assert.deepEqual(ts[0].columns.map((c) => c.type), ["text", "number"]);
  assert.equal(ts[2].id, "S!A8:C10");
  assert.deepEqual(ts[2].columns.map((c) => [c.type, c.unit]), [["text", undefined], ["currency", "USD"], ["percent", "%"]]);
});

test("column types: INR currency, percent, dates, boolean, mixed", async () => {
  const bytes = build({
    S: {
      A1: s("Fee"), B1: s("Rate"), C1: s("Day"), D1: s("Flag"), E1: s("Odd"),
      A2: n(100, '[$₹-4009]#,##0.00'), B2: n(0.1, "0%"), C2: n(45000, "d-mmm-yy"), D2: { t: "b", v: true }, E2: n(1),
      A3: n(200, '[$₹-4009]#,##0.00'), B3: n(0.2, "0%"), C3: n(45001, "d-mmm-yy"), D3: { t: "b", v: false }, E3: s("x"),
    },
  });
  const p = await parseWorkbook(bytes, "c.xlsx");
  const cols = p.workbook.sheets[0].tables[0].columns;
  assert.deepEqual(cols.map((c) => c.type), ["currency", "percent", "date", "boolean", "mixed"]);
  assert.equal(cols[0].unit, "INR");
  assert.equal(currencyUnit('[$€-407] #,##0'), "EUR");
  assert.equal(currencyUnit("0.00"), null);
});

test("Inputs-style label/value sheet becomes a 2-column table", async () => {
  const withHeader = build({ Inputs: { A1: s("Input"), B1: s("Value"), A2: s("Growth"), B2: n(0.05, "0.0%"), A3: s("Price"), B3: n(100) } });
  let p = await parseWorkbook(withHeader, "i.xlsx");
  let t = p.workbook.sheets[0].tables;
  assert.equal(t.length, 1);
  assert.deepEqual(t[0].columns.map((c) => c.name), ["Input", "Value"]);

  const noHeader = build({ Inputs: { A1: s("Growth"), B1: n(0.05, "0.0%"), A2: s("Price"), B2: n(100), A3: s("Units"), B3: n(10) } });
  p = await parseWorkbook(noHeader, "i2.xlsx");
  t = p.workbook.sheets[0].tables;
  assert.equal(t.length, 1);
  assert.equal(t[0].rows, 3);
  assert.equal(t[0].headerRow, 0);
  assert.deepEqual(t[0].columns.map((c) => c.name), ["Label", "Value"]);
  assert.ok(p.issues.some((i) => /no header/i.test(i.message)));
});

test("formulas that refer to other files are flagged", async () => {
  const bytes = build({ S: { A1: s("h"), A2: { t: "n", v: 5, f: "'[other.xlsx]Sheet1'!A1+1" } } });
  const p = await parseWorkbook(bytes, "e.xlsx");
  assert.ok(p.issues.some((i) => /other files/.test(i.message) && /S!A2/.test(i.where)));
});

test("CSV: semicolons, tabs, typed numbers, sheet named after the file", async () => {
  const csv = "Name;Qty;Price;Share\nAnn;3;1,5;10%\nBob;4;2;20%\n";
  const p = await parseWorkbook(new TextEncoder().encode("Name;Qty;Price\nAnn;3;7.5\nBob;4;2\n"), "sales 2025.csv");
  assert.equal(p.kind, "csv");
  const sh = p.workbook.sheets[0];
  assert.equal(sh.name, "sales 2025");
  assert.equal(get(p, "sales 2025", "B2").t, "number");
  assert.equal(get(p, "sales 2025", "C2").v, 7.5);
  assert.deepEqual(sh.tables[0].columns.map((c) => [c.name, c.type]), [["Name", "text"], ["Qty", "number"], ["Price", "number"]]);
  void csv;

  const tab = await parseWorkbook(new TextEncoder().encode("a\tb\tc\nx\t1\t2\ny\t3\t4\n"), "t.csv");
  assert.equal(tab.workbook.sheets[0].tables[0].columns.length, 3);

  const comma = await parseWorkbook(new TextEncoder().encode('Name,Note,N\n"Smith, J","a;b",1\nLee,"c",2\n'), "c.csv");
  assert.deepEqual(comma.workbook.sheets[0].tables[0].columns.map((c) => c.name), ["Name", "Note", "N"]);
});

test("CSV: percent and ISO dates are typed", async () => {
  const p = await parseWorkbook(new TextEncoder().encode("Day,Share\n2025-01-05,10%\n2025-01-06,20%\n"), "d.csv");
  const cols = p.workbook.sheets[0].tables[0].columns;
  assert.deepEqual(cols.map((c) => c.type), ["date", "percent"]);
  assert.equal(get(p, "d", "A2").v, 45662);
});

test("legacy .xls round-trips", async () => {
  const bytes = build({ S: { A1: s("k"), B1: s("v"), A2: s("a"), B2: n(1), A3: s("b"), B3: n(2) } }, { bookType: "biff8" });
  const p = await parseWorkbook(bytes, "old.xls");
  assert.equal(p.workbook.sheets[0].tables[0].rows, 2);
});

// --- safety -----------------------------------------------------------------

/** A syntactically valid zip whose central directory claims `claimed` uncompressed bytes. */
function fakeZip(claimed, { flags = 0 } = {}) {
  const name = new TextEncoder().encode("xl/worksheets/sheet1.xml");
  const local = new Uint8Array(30 + name.length);
  const ld = new DataView(local.buffer);
  ld.setUint32(0, 0x04034b50, true); ld.setUint16(4, 20, true); ld.setUint16(8, 8, true);
  local.set(name, 30);
  const cen = new Uint8Array(46 + name.length);
  const cd = new DataView(cen.buffer);
  cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, flags, true); cd.setUint16(10, 8, true);
  cd.setUint32(20, 10, true); cd.setUint32(24, claimed, true); cd.setUint16(28, name.length, true);
  cen.set(name, 46);
  const eocd = new Uint8Array(22);
  const ed = new DataView(eocd.buffer);
  ed.setUint32(0, 0x06054b50, true); ed.setUint16(8, 1, true); ed.setUint16(10, 1, true);
  ed.setUint32(12, cen.length, true); ed.setUint32(16, local.length, true);
  const out = new Uint8Array(local.length + cen.length + eocd.length);
  out.set(local, 0); out.set(cen, local.length); out.set(eocd, local.length + cen.length);
  return out;
}

test("zip guard: a zip claiming a huge uncompressed size is refused before parsing", async () => {
  await assert.rejects(parseWorkbook(fakeZip(0xfffffff0), "bomb.xlsx"), (e) => e instanceof ParseError && e.code === "zip_bomb");
  await assert.rejects(parseWorkbook(fakeZip(LIMITS.maxZipBytes + 1), "bomb.xlsx"), (e) => e.code === "zip_bomb");
  // under the byte cap but far over the ratio
  await assert.rejects(parseWorkbook(fakeZip(50 * 1024 * 1024), "bomb.xlsx"), (e) => e.code === "zip_bomb");
  // a modest claim passes the guard (then fails as a workbook, not as a bomb)
  assert.equal(checkZip(fakeZip(500)).uncompressed, 500);
  await assert.rejects(parseWorkbook(fakeZip(500), "x.xlsx"), (e) => e.code === "unsupported");
});

test("zip guard: normal workbooks pass; corrupt directory is a clean error", async () => {
  const ok = build({ S: { A1: s("a"), A2: n(1) } });
  await parseWorkbook(ok, "ok.xlsx");
  const broken = ok.slice(0, ok.length - 30);
  await assert.rejects(parseWorkbook(broken, "b.xlsx"), (e) => e instanceof ParseError);
});

test("encrypted: CFB EncryptedPackage", async () => {
  const cfb = new Uint8Array(2048);
  cfb.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
  "EncryptedPackage".split("").forEach((ch, i) => { cfb[600 + i * 2] = ch.charCodeAt(0); });
  await assert.rejects(parseWorkbook(cfb, "p.xlsx"), (e) => e.code === "encrypted");
});

test("limits: file size and cell count are too_large", async () => {
  await assert.rejects(parseWorkbook(new Uint8Array(LIMITS.maxFileBytes + 1), "big.csv"), (e) => e.code === "too_large");
  const rows = new Array(LIMITS.maxCells + 1).fill("1").join("\n");
  await assert.rejects(parseWorkbook(new TextEncoder().encode(rows), "many.csv"), (e) => e.code === "too_large");
  await assert.rejects(parseWorkbook(new Uint8Array(0), "empty.csv"), (e) => e instanceof ParseError);
});

test("non-Excel bytes with an Excel name are refused", async () => {
  await assert.rejects(parseWorkbook(new TextEncoder().encode("hello"), "fake.xlsx"), (e) => e.code === "unsupported");
});

// --- Excel-calculated workbooks from the formula trial -------------------------

function sheetJsFormulaCount(bytes) {
  const wb = XLSX.read(bytes, { type: "array", cellFormula: true });
  let formulas = 0, nonEmpty = 0;
  for (const sn of wb.SheetNames) for (const [a, c] of Object.entries(wb.Sheets[sn])) {
    if (a[0] === "!") continue;
    if (c.f) formulas++;
    if (c.f || (c.v !== undefined && c.v !== "")) nonEmpty++;
  }
  return { formulas, nonEmpty };
}

for (const name of ["finance", "sales", "messy"]) {
  test(`fixture ${name}.xlsx keeps every formula and cached value`, async () => {
    const bytes = fixture(`${name}.xlsx`);
    const p = await parseWorkbook(bytes, `${name}.xlsx`);
    const ref = sheetJsFormulaCount(bytes);
    const cells = p.workbook.sheets.flatMap((x) => x.cells);
    assert.equal(cells.filter((c) => c.f).length, ref.formulas);
    assert.equal(cells.length, ref.nonEmpty);
    assert.ok(cells.filter((c) => c.f).every((c) => !c.f.startsWith("=") && c.v !== undefined));
    assert.deepEqual(JSON.parse(JSON.stringify(p)), p);
  });
}

test("finance.xlsx: names, cached values, Inputs table", async () => {
  const p = await parseWorkbook(fixture("finance.xlsx"), "finance.xlsx");
  assert.deepEqual(p.workbook.sheets.map((x) => x.name), ["Inputs", "Projection", "Cash", "Summary"]);
  assert.deepEqual(p.workbook.names.map((x) => x.name).sort(), ["DiscountRate", "Growth", "Price"]);
  assert.equal(get(p, "Projection", "D2").f, "C2*Price");
  assert.equal(get(p, "Projection", "D2").v, 100000);
  assert.equal(get(p, "Summary", "B5").v, "High");
  assert.equal(get(p, "Projection", "B2").t, "date");
  const inputs = p.workbook.sheets[0].tables;
  assert.equal(inputs.length, 1);
  assert.deepEqual(inputs[0].columns.map((c) => c.name), ["Input", "Value"]);
  const proj = p.workbook.sheets[1].tables[0];
  assert.deepEqual(proj.columns.map((c) => c.type), ["number", "date", "number", "number", "number", "number", "percent"]);
});

test("sales.xlsx: 300-row Data table with right columns and types", async () => {
  const p = await parseWorkbook(fixture("sales.xlsx"), "sales.xlsx");
  const data = p.workbook.sheets[0].tables;
  assert.equal(data.length, 1);
  const t = data[0];
  assert.equal(t.id, "Data!A1:F301");
  assert.equal(t.headerRow, 1);
  assert.equal(t.rows, 300);
  assert.deepEqual(t.columns.map((c) => [c.name, c.type, c.nonEmpty]), [
    ["Date", "date", 300], ["Region", "text", 300], ["Product", "text", 300],
    ["Units", "number", 300], ["Price", "number", 300], ["Revenue", "number", 300],
  ]);
  assert.equal(get(p, "Data", "F2").f, "D2*E2");
  const analysis = p.workbook.sheets[1].tables;
  assert.equal(analysis[0].range, "A1:E5");
  assert.ok(analysis.length >= 2);
});

test("messy.xlsx: no-header grid is still a table, with a warning", async () => {
  const p = await parseWorkbook(fixture("messy.xlsx"), "messy.xlsx");
  const t = p.workbook.sheets[0].tables[0];
  assert.equal(t.headerRow, 0);
  assert.equal(t.columns[0].name, "Column A");
  assert.ok(p.issues.some((i) => /no clear header/.test(i.message)));
  // formulas with empty cached text are kept
  const e1 = get(p, "Messy", "E1");
  assert.equal(e1.f, "E2+1");
});

test("detectTables works on a hand-made sheet model", () => {
  const sheet = {
    name: "H", hidden: false, range: "A1:B3", merges: [], tables: [],
    cells: [
      { a: "A1", t: "string", v: "k" }, { a: "B1", t: "string", v: "v" },
      { a: "A2", t: "string", v: "x" }, { a: "B2", t: "number", v: 1 },
      { a: "A3", t: "string", v: "y" }, { a: "B3", t: "number", v: 2 },
    ],
  };
  const issues = [];
  const t = detectTables(sheet, issues);
  assert.equal(t.length, 1);
  assert.equal(t[0].range, "A1:B3");
  assert.equal(issues.length, 0);
});

test("array formulas are flagged arr, _xlfn prefixes stripped, empty cached formula kept", async () => {
  const bytes = build({
    S: {
      A1: s("h"), A2: n(1), A3: n(2),
      B2: { t: "n", v: 2, f: "A2:A3*2", F: "B2:B3" }, B3: { t: "n", v: 4 },
      C2: { t: "n", v: 3, f: "_xlfn.STDEV.S(A2:A3)+1" },
      D2: { t: "s", v: "", f: "IF(A2>5,\"x\",\"\")" },
    },
  });
  const p = await parseWorkbook(bytes, "a.xlsx");
  assert.equal(get(p, "S", "B2").arr, true);
  assert.equal(get(p, "S", "B3").arr, true);
  assert.equal(get(p, "S", "A2").arr, undefined);
  assert.equal(get(p, "S", "C2").f, "STDEV.S(A2:A3)+1");
  const d2 = get(p, "S", "D2");
  assert.deepEqual([d2.t, d2.v, typeof d2.f], ["string", "", "string"]);
});
