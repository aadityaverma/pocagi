// Lane L: mixed corpus (workbooks and documents enabled together, no model) - routing and file-name narrowing.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { resolve, run } from "../src/docs/query/index.js";
import { mentionedFiles } from "../src/docs/query/resolve.js";
import { parseWorkbook } from "../src/docs/ingest/xlsx.js";
import { parseDocx } from "../src/docs/ingest/docx.js";

const dir = new URL("./fixtures/docs/", import.meta.url).pathname;
const bytes = (p) => new Uint8Array(fs.readFileSync(dir + p));
const wbs = [];
for (const f of fs.readdirSync(dir + "pending-excel")) wbs.push(await parseWorkbook(bytes("pending-excel/" + f), f));
const terms = await parseDocx(bytes("service_terms.docx"), "service_terms.docx");
const notes = await parseDocx(bytes("meeting_notes.docx"), "meeting_notes.docx");
const all = [...wbs, terms, notes];
const byName = (n) => all.find((f) => f.name === n);

test("a document question is not answered from a workbook that shares one word with it", () => {
  for (const q of ["what interest do they charge if we pay late?", "how much extra budget did they approve?"]) {
    const r = resolve(all, q);
    assert.equal(r.route, "doc", q);
    assert.equal(r.candidates[0].query.kind, "search", q);
  }
});

test("the same questions with only the documents loaded still go to search", () => {
  assert.equal(resolve([terms, notes], "what interest do they charge if we pay late?").route, "doc");
});

test("spreadsheet questions stay with the spreadsheet in a mixed corpus", () => {
  for (const [q, want] of [
    ["what is the total revenue?", 3585495],
    ["how many departments went over budget?", 4],
    ["total interest paid over the loan", null],
  ]) {
    const r = resolve(all, q);
    assert.notEqual(r.route, "doc", q);
    if (want != null) {
      const res = run(all, r.candidates[0].query);
      assert.ok(res.rows.flat().some((v) => Math.abs(Number(v) - want) < 1), q);
    }
  }
});

test("a file named in the question restricts the search to that file", () => {
  const m = mentionedFiles(all, "total revenue in sales_ledger.xlsx");
  assert.deepEqual(m.files.map((f) => f.name), ["sales_ledger.xlsx"]);
  assert.equal(m.question.includes("xlsx"), false);
  const r = resolve(all, "total quantity in inventory.xlsx");
  const ids = new Set(r.candidates.filter((c) => c.query.file).map((c) => c.query.file));
  assert.deepEqual([...ids], [byName("inventory.xlsx").id]);
  // a document named: no spreadsheet answers it
  assert.equal(resolve(all, "what does meeting_notes.docx say about the login bug?").route, "doc");
});

test("file mentions need a real name: a lone common word is not a file", () => {
  assert.equal(mentionedFiles([{ name: "stock.csv" }], "units in the stock room").files.length, 0);
  assert.equal(mentionedFiles([{ name: "stock.csv" }], "total units in stock.csv").files.length, 1);
  assert.equal(mentionedFiles([{ name: "stock.csv" }], "the stock file totals").files.length, 1);
  assert.equal(mentionedFiles([{ name: "sales_ledger.xlsx" }], "revenue from the Sales Ledger").files.length, 1);
});

test("search candidates keep the user's original wording after a file name is removed", () => {
  const r = resolve(all, "what does service_terms.docx say about late interest?");
  assert.equal(r.candidates[0].query.q, "what does service_terms.docx say about late interest?");
});
