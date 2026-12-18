import { test } from "node:test";
import assert from "node:assert/strict";
import { extractNumbers, parseNumber, numericMatch, keyFactCoverage, isRefusal, normalizeCitation, citationMatch, citationCorrect, scoreAnswer, summarizeDocs } from "../src/ui/eval/docs_metrics.js";

test("number parsing: currency, Indian grouping, lakh/crore, percent, k/M", () => {
  assert.equal(parseNumber("₹1,23,456"), 123456);
  assert.equal(parseNumber("Rs. 1,234.50"), 1234.5);
  assert.equal(parseNumber("INR 41,595"), 41595);
  assert.equal(parseNumber("$2.5M"), 2500000);
  assert.equal(parseNumber("1.2 lakh"), 120000);
  assert.equal(parseNumber("3.5 crore"), 35000000);
  assert.equal(parseNumber("about 12k"), 12000);
  assert.equal(parseNumber("-4,500"), -4500);
  assert.equal(parseNumber("no digits here"), null);
  assert.deepEqual(extractNumbers("12% of 40"), [{ value: 12, percent: true, raw: "12%" }, { value: 40, percent: false, raw: "40" }]);
});

test("numericMatch honours tolerance and percent forms", () => {
  const cur = { kind: "number", value: 123456.78, unit: "currency", rel_tol: 0.005, abs_tol: 0.01 };
  assert.ok(numericMatch("The total is ₹1,23,457.", cur).ok);
  assert.ok(numericMatch("about 1.2346 lakh", cur).ok);
  assert.ok(!numericMatch("It is 130,000", cur).ok);
  const pct = { kind: "number", value: 12.5, unit: "percent", rel_tol: 0.005, abs_tol: 0.1 };
  assert.ok(numericMatch("12.5%", pct).ok);
  assert.ok(numericMatch("12.6 percent", pct).ok);
  assert.ok(numericMatch("0.125", pct).ok, "a fraction is accepted for a percent gold");
  assert.ok(!numericMatch("13%", pct).ok);
  const cnt = { kind: "number", value: 7, unit: "count", rel_tol: 0, abs_tol: 0 };
  assert.ok(numericMatch("There are 7 items", cnt).ok);
  assert.ok(!numericMatch("There are 8 items", cnt).ok);
});

test("key fact coverage with alternatives and number formatting", () => {
  const facts = [["tom"], ["19 november", "november 19"]];
  assert.equal(keyFactCoverage("Tom Becker, by 19 November.", facts), 1);
  assert.equal(keyFactCoverage("Tom is on it.", facts), 0.5);
  assert.equal(keyFactCoverage("nobody", facts), 0);
  assert.equal(keyFactCoverage('Revenue was "1,500" units', [["1500"]]), 1);
  assert.equal(keyFactCoverage("anything", []), 1);
});

test("refusal detection", () => {
  for (const t of ["That is not in the documents.", "I couldn't find that in the files.", "The notes don't mention a CEO.", "No information about this.", "It isn't mentioned anywhere."])
    assert.ok(isRefusal(t), t);
  for (const t of ["The total is 41,595.", "Tom Becker owns it."]) assert.ok(!isRefusal(t), t);
});

test("citation parsing and matching for sheets", () => {
  assert.deepEqual({ ...normalizeCitation("Summary!B11") , text: undefined }, { text: undefined, sheet: "Summary", range: "B11" });
  assert.equal(normalizeCitation("sales_ledger.xlsx 'Sales'!$F$4:$F$303").range, "F4:F303");
  const src = { file: "sales_ledger.xlsx", sheet: "Sales", range: "F4:F303" };
  assert.equal(citationMatch("Sales!F10", src).ok, true);
  assert.equal(citationMatch("sales_ledger.xlsx Sales!A1:F400", src).ok, true);
  assert.equal(citationMatch("Sales!A4:E303", src).ok, false);
  assert.equal(citationMatch("Summary!F10", src).ok, false);
  assert.equal(citationMatch("other.xlsx Sales!F10", src).ok, false);
  assert.equal(citationMatch("Sales", src).level, "sheet");
  assert.equal(citationMatch({ sheet: "Sales", range: "F5" }, src).ok, true);
});

test("citation matching for pages and sections", () => {
  const pdf = { file: "ops_report_q3.pdf", section: "3.3 South", page: 3 };
  assert.ok(citationMatch("ops_report_q3.pdf p. 3", pdf).ok);
  assert.ok(citationMatch("page 3", pdf).ok);
  assert.ok(citationMatch("Section 3.3", pdf).ok);
  assert.ok(!citationMatch("page 2", pdf).ok);
  const doc = { file: "service_terms.docx", section: "2.3" };
  assert.ok(citationMatch("service_terms.docx §2.3", doc).ok);
  assert.ok(citationMatch("clause 2.3", doc).ok);
  assert.ok(!citationMatch("clause 2.30", doc).ok);
  assert.ok(!citationMatch("clause 12.3", doc).ok);
  assert.ok(citationMatch({ section: "Decisions" }, { file: "m.docx", section: "Decisions" }).ok);
  assert.equal(citationCorrect(["page 9", "page 3"], pdf), true);
  assert.equal(citationCorrect([], pdf), false);
  assert.equal(citationCorrect(["x"], { file: "a.docx", section: null }), null);
});

test("scoreAnswer and summarizeDocs", () => {
  const qs = [
    { id: "a", category: "data", gold: { kind: "number", value: 10, unit: "count", rel_tol: 0, abs_tol: 0 }, source: { file: "f.xlsx", sheet: "S", range: "A1:A9" } },
    { id: "b", category: "document", gold: { kind: "text", facts: [["tom"]] }, source: { file: "m.docx", section: "Decisions" }, gold_pending: "excel" },
    { id: "c", category: "document", gold: { kind: "refusal" }, source: { file: "m.docx", section: null } },
    { id: "d", category: "document", gold: { kind: "refusal" }, source: { file: "m.docx", section: null } },
  ];
  const s = [
    scoreAnswer(qs[0], { answer: "10 rows", citations: ["S!A2"] }),
    scoreAnswer(qs[1], { answer: "Anna", citations: [] }),
    scoreAnswer(qs[2], { answer: "That is not in the documents." }),
    scoreAnswer(qs[3], { answer: "It was 42." }),
  ];
  assert.deepEqual(s.map((x) => x.correct), [true, false, true, false]);
  assert.equal(s[0].cited, true);
  assert.equal(s[2].cited, null);
  const sum = summarizeDocs(s);
  assert.equal(sum.byCategory.all.n, 4);
  assert.equal(sum.byCategory.document.accuracy, 1 / 3);
  assert.equal(sum.refusalAccuracy, 0.5);
  assert.equal(summarizeDocs(s, { skipPending: true }).byCategory.all.n, 3);
});
