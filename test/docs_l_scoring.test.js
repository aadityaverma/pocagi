// Lane L: the eval's own scoring helpers (scripts/eval_docs_lib.mjs): citation conversion, quote citations,
// refusal handling, summaries. A bug here would silently change every number in the report.
import test from "node:test";
import assert from "node:assert/strict";
import { toCitation, quoteCited, scoreRecord, summarizeRows, visibleAnswer } from "../scripts/eval_docs_lib.mjs";

const numQ = { id: "n", category: "data", gold: { kind: "number", value: 1250.5, unit: "currency", rel_tol: 0.005, abs_tol: 0.01 }, source: { file: "s.xlsx", sheet: "Sales", range: "F4:F303" } };
const refQ = { id: "r", category: "document", gold: { kind: "refusal" }, source: null };
const docQ = { id: "d", category: "document", gold: { kind: "number", value: 60, unit: "count", rel_tol: 0, abs_tol: 0 }, source: { file: "t.docx", section: "4.1", quote: "60 days written notice" } };

test("toCitation splits a sheet reference and keeps page and section", () => {
  assert.deepEqual(toCitation({ name: "s.xlsx", ref: "Sales!F4:F303" }), { file: "s.xlsx", page: undefined, section: undefined, sheet: "Sales", range: "F4:F303" });
  assert.equal(toCitation({ name: "s.xlsx", ref: "'My Sheet'!B2" }).sheet, "My Sheet");
  assert.equal(toCitation({ name: "t.pdf", page: 3, section: "3. A > 3.3 South" }).page, 3);
});

test("a number is judged on the summary; a one-row table also counts, a long table does not", () => {
  const rec = { plain: "Nothing here", table: { columns: ["x"], rows: [["1250.5"]] } };
  assert.equal(scoreRecord(numQ, rec).correct, true);
  const long = { plain: "Nothing here", table: { columns: ["x"], rows: [["1"], ["2"], ["3"], ["1250.5"]] } };
  assert.equal(scoreRecord(numQ, long).correct, false);
  assert.match(visibleAnswer(numQ, { plain: "p", whatif: { after: { "Summary!B4": 1250.5 } } }), /1250\.5/);
});

test("citations: strict (gold range), and lenient (right file, a cell elsewhere, answer correct)", () => {
  const onGold = scoreRecord(numQ, { plain: "1,250.5", citations: [{ name: "s.xlsx", ref: "Sales!F10:F20" }] });
  assert.equal(onGold.cited, true);
  const summary = scoreRecord(numQ, { plain: "1,250.5", citations: [{ name: "s.xlsx", ref: "Summary!B7" }] });
  assert.equal(summary.cited, false);
  assert.equal(summary.citedLenient, true);
  const wrongFile = scoreRecord(numQ, { plain: "1,250.5", citations: [{ name: "other.xlsx", ref: "Summary!B7" }] });
  assert.equal(wrongFile.citedLenient, false);
  const wrongAnswer = scoreRecord(numQ, { plain: "99", citations: [{ name: "s.xlsx", ref: "Summary!B7" }] });
  assert.equal(wrongAnswer.citedLenient, false);
});

test("quote citation: a cited passage must hold the gold quote", () => {
  const passages = [{ block: "b1", text: "4.1 Either party may terminate by giving 60 days written notice." }, { block: "b2", text: "other" }];
  assert.equal(quoteCited(docQ, { citations: [{ block: "b1" }], passagesUsed: passages }), true);
  assert.equal(quoteCited(docQ, { citations: [{ block: "b2" }], passagesUsed: passages }), false);
  assert.equal(quoteCited(refQ, { citations: [], passagesUsed: [] }), null);
  const s = scoreRecord(docQ, { plain: "60 days", citations: [{ name: "t.docx", section: "Other", block: "b1" }], passagesUsed: passages });
  assert.equal(s.cited, false, "section 4.1 is not in the heading path");
  assert.equal(s.citedQuote, true);
  assert.equal(s.citedAny, true);
});

test("refusals: 'not in documents', or an answer that says it could not find it; a made-up answer is wrong", () => {
  assert.equal(scoreRecord(refQ, { plain: "I couldn't find that in your documents.", outcome: "not_in_documents", citations: [] }).correct, true);
  assert.equal(scoreRecord(refQ, { plain: "The CEO is John Doe.", outcome: "answered", citations: [] }).correct, false);
  assert.equal(scoreRecord(refQ, { plain: "I couldn't find \"Paris\" in your spreadsheets", outcome: "clarify", citations: [] }).correct, true);
});

test("summarizeRows leaves pending-Excel rows out and splits categories", () => {
  const rows = [
    { id: "a", category: "data", correct: true, citedAny: true, citedLenient: true, ms: 10 },
    { id: "b", category: "data", correct: false, citedAny: false, citedLenient: false, ms: 30 },
    { id: "c", category: "cell", correct: true, citedAny: null, citedLenient: null, pending: true, ms: 5 },
    { id: "d", category: "document", correct: true, refused: true, citedAny: null, ms: 20 },
  ];
  const s = summarizeRows(rows);
  assert.equal(s.n, 3);
  assert.deepEqual([s.cats.data.correct, s.cats.data.n, s.cats.data.cited, s.cats.data.citable], [1, 2, 1, 2]);
  assert.deepEqual(s.refusal, { n: 1, correct: 1 });
  assert.equal(s.latency.median, 20);
  assert.equal(summarizeRows(rows, { includePending: true }).n, 4);
});
