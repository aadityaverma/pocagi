// Lane L: the JS port of the documents turn (src/ui/eval/docs_flow.js) against a scripted io.
import test from "node:test";
import assert from "node:assert/strict";
import { runDocsTurn, parseChoice, limitSentences, numbersIn, numbersAreGrounded, pickPassages, passageChars, relevantCards, NOT_IN_DOCUMENTS } from "../src/ui/eval/docs_flow.js";

const cand = (query, why = "x") => ({ query, score: 0.5, why });
const tq = { kind: "table", file: "f1", table: "S!A1:C9", agg: [{ fn: "sum", col: "Revenue" }] };
const result = { kind: "table", columns: [{ name: "sum(Revenue)", type: "currency" }], rows: [[1250.5]], totalRows: 1, sources: [{ file: "f1", name: "s.xlsx", ref: "S!B2:B9" }], summary: "Total revenue = 1,250.5", notes: [] };
const io = (over = {}) => ({ resolve: async () => ({ route: "data", candidates: [cand(tq)], decided: true }), cards: async () => [], run: async () => result, search: async () => ({ passages: [] }), model: async () => { throw new Error("no model loaded"); }, ...over });
const now = () => 0;

test("parseChoice: grammar output, numbers, none, and what a model without the grammar might write", () => {
  assert.deepEqual(parseChoice('{"choice":2}'), { t: "index", i: 2 });
  assert.deepEqual(parseChoice('{"choice":"none"}'), { t: "none" });
  assert.deepEqual(parseChoice('Sure! {"choice": 1}'), { t: "index", i: 1 });
  assert.deepEqual(parseChoice("my choice is none of these"), { t: "none" });
  assert.deepEqual(parseChoice("hello"), { t: "invalid" });
  assert.deepEqual(parseChoice(""), { t: "invalid" });
});

test("limitSentences keeps two sentences and never cuts a decimal", () => {
  assert.equal(limitSentences("Revenue was 1.5 million. It grew. And more.", 2), "Revenue was 1.5 million. It grew.");
  assert.equal(limitSentences("one sentence only", 2), "one sentence only");
  assert.ok(limitSentences("x".repeat(900), 2).length <= 400);
});

test("numbersIn skips digits glued to a letter (cell names, Q3) and reads separators", () => {
  assert.deepEqual(numbersIn("Q3 in C7 was 1,23,456.78 and B2"), [[123456.78, 2]]);
});

test("numbersAreGrounded: only numbers present in the result (or the question) survive", () => {
  const r = { ...result, rows: [[1250.5]], totalRows: 1, columns: [{ name: "x" }] };
  assert.equal(numbersAreGrounded("Revenue is 1,250.5 in total.", "revenue?", r, [["1250.5"]]), true);
  assert.equal(numbersAreGrounded("Revenue is about 1,300.", "revenue?", r, [["1250.5"]]), false);
  assert.equal(numbersAreGrounded("It is 12.5%.", "share?", { ...r, rows: [[0.125]] }, [["0.125"]]), true, "a fraction may be read as a percentage");
});

test("pickPassages: at most 3, within the character budget, long ones clipped, empty ones skipped", () => {
  const p = (t, n) => ({ file: "f", name: "n", block: "b" + n, text: t, prov: {}, score: 1 });
  const out = pickPassages([p("a".repeat(2000), 1), p("  ", 2), p("b".repeat(300), 3), p("c".repeat(300), 4), p("d".repeat(300), 5)], 3500);
  assert.equal(out.length, 3);
  assert.ok(out[0].text.length <= 1401);
  assert.equal(passageChars(1584), 3500, "capped");
  assert.equal(passageChars(1000), 2080);
  assert.equal(passageChars(100), 600);
});

test("relevantCards picks the card of each candidate's table, at most 2, no repeats", () => {
  const res = { candidates: [cand({ ...tq, table: "A" }), cand({ ...tq, table: "A" }), cand({ ...tq, table: "B" }), cand({ ...tq, table: "C" })] };
  const cards = [{ table: "A", text: "card A" }, { table: "B", text: "card B" }, { table: "C", text: "card C" }];
  assert.deepEqual(relevantCards(res, cards), ["card A", "card B"]);
});

test("decided data question with no model: runs the query and shows the code-written summary", async () => {
  const r = await runDocsTurn("revenue?", ["f1"], io(), { now });
  assert.equal(r.outcome, "answered");
  assert.match(r.plain, /Total revenue = 1,250.5/);
  assert.equal(r.modelCalls.length, 1, "the narrate call was tried and failed softly");
  assert.equal(r.citations[0].ref, "S!B2:B9");
});

test("a grounded narrative is kept next to the summary; an ungrounded one is dropped", async () => {
  const good = await runDocsTurn("revenue?", ["f1"], io({ model: async () => "Revenue came to 1,250.5. Nice." }), { now });
  assert.match(good.plain, /^Revenue came to 1,250.5\. Nice\. \(Total revenue/);
  const bad = await runDocsTurn("revenue?", ["f1"], io({ model: async () => "Revenue came to 9,999." }), { now });
  assert.equal(bad.plain, "Total revenue = 1,250.5");
});

test("undecided: cards, then the model chooses; an out-of-range or unreadable choice falls back to candidate 0", async () => {
  const seen = [];
  const alt = { ...tq, agg: [{ fn: "avg", col: "Revenue" }] };
  const mk = (reply) => io({
    resolve: async () => ({ route: "data", candidates: [cand(tq, "sum"), cand(alt, "avg")], decided: false }),
    cards: async () => [{ file: "f1", table: "S!A1:C9", text: "card" }],
    run: async (q) => { seen.push(q); return result; },
    model: async (kind) => { if (kind === "choice") return reply; throw new Error("no"); },
  });
  await runDocsTurn("q", ["f1"], mk('{"choice":1}'), { now });
  await runDocsTurn("q", ["f1"], mk('{"choice":3}'), { now });
  await runDocsTurn("q", ["f1"], mk("???"), { now });
  assert.deepEqual(seen.map((q) => q.agg[0].fn), ["avg", "sum", "sum"]);
});

test("choice none: the resolver's clarifying question, else a search", async () => {
  const base = { route: "data", candidates: [cand(tq), cand(tq)], decided: false };
  const ask = await runDocsTurn("q", ["f1"], io({ resolve: async () => ({ ...base, ask: "Which sheet?" }), model: async () => '{"choice":"none"}' }), { now });
  assert.equal(ask.outcome, "clarify");
  assert.equal(ask.plain, "Which sheet?");
  const search = await runDocsTurn("q", ["f1"], io({ resolve: async () => base, model: async (k) => (k === "choice" ? '{"choice":"none"}' : "NOT IN DOCUMENTS"), search: async () => ({ passages: [{ file: "d", name: "d.docx", block: "b1", text: "some text here that is long enough to be used as a passage for the answer", prov: {}, score: 1 }] }) }), { now });
  assert.equal(search.outcome, "not_in_documents");
});

test("document question: passages go to the model; its NOT IN DOCUMENTS is a refusal, and a failing model shows the best passage", async () => {
  const passage = { file: "d1", name: "terms.docx", block: "b5", text: "Late payments accrue interest at 1.5% per month on the overdue amount.", prov: { headings: ["2. Plans and Fees"] }, score: 1 };
  const docIo = (model) => io({ resolve: async () => ({ route: "doc", candidates: [cand({ kind: "search", q: "late" })], decided: true }), run: async () => ({ kind: "search", columns: [], rows: [], totalRows: 1, sources: [], passages: [passage], notes: [] }), model });
  const ok = await runDocsTurn("late fee?", ["d1"], docIo(async () => "They charge 1.5% interest per month."), { now });
  assert.equal(ok.outcome, "answered");
  assert.deepEqual(ok.citations.map((c) => [c.name, c.section, c.block]), [["terms.docx", "2. Plans and Fees", "b5"]]);
  const no = await runDocsTurn("ceo?", ["d1"], docIo(async () => "Not in documents."), { now });
  assert.equal(no.outcome, "not_in_documents");
  assert.equal(no.plain, NOT_IN_DOCUMENTS);
  assert.deepEqual(no.citations, []);
  const down = await runDocsTurn("late fee?", ["d1"], docIo(async () => { throw new Error("gpu lost"); }), { now });
  assert.match(down.plain, /looked relevant/);
  assert.equal(down.citations.length, 1);
});

test("resolver without candidates: ask, or search; a bridge error is a failed turn", async () => {
  const ask = await runDocsTurn("q", [], io({ resolve: async () => ({ route: "data", candidates: [], decided: false, ask: "Say more" }) }), { now });
  assert.equal(ask.outcome, "clarify");
  const none = await runDocsTurn("q", [], io({ resolve: async () => ({ route: "doc", candidates: [], decided: false }) }), { now });
  assert.equal(none.outcome, "not_in_documents");
  const bad = await runDocsTurn("q", [], io({ resolve: async () => { throw new Error("worker down"); } }), { now });
  assert.equal(bad.outcome, "failed");
  assert.match(bad.error, /worker down/);
});
