// Lane G: the resolver's routing, matching and common query shapes, on a small hand-built workbook.
import test from "node:test";
import assert from "node:assert/strict";
import { resolve, run } from "../src/docs/query/index.js";
import { demoWorkbook, parsedFrom, sheetFrom } from "./docs_g_helpers.js";
import { MODEL_VERSION } from "../src/docs/model/types.js";

const wb = demoWorkbook("res1");
const T = "Orders!A1:E11";
const best = (q, files = [wb]) => resolve(files, q);
const top = (q, files = [wb]) => best(q, files).candidates[0];
const val = (files, c) => run(files, c.query).rows[0][0];

test("rules route: data, cell, whatif, doc", () => {
  assert.equal(best("total amount by region").route, "data");
  assert.equal(best("what is the tax rate").route, "cell");
  assert.equal(best("how is the price with tax calculated").route, "cell");
  assert.equal(best("what if the tax rate were 20%").route, "whatif");
  const doc = { version: MODEL_VERSION, id: "d1", name: "terms.docx", kind: "docx", size: 1, parsedAt: 1, issues: [], doc: { blocks: [{ id: "b1", kind: "paragraph", text: "Refunds within 30 days.", prov: {} }] } };
  const r = resolve([doc], "what does it say about refunds");
  assert.equal(r.route, "doc");
  assert.equal(r.candidates[0].query.kind, "search");
  assert.equal(r.decided, true);
  const mixed = resolve([wb, doc], "according to the document, what is the refund policy?");
  assert.equal(mixed.route, "doc");
  assert.equal(mixed.candidates[0].query.kind, "search");
});

test("every candidate has a query, a score in 0..1 and a why; at most 4", () => {
  for (const q of ["total amount by region", "amount in East", "what is the tax rate", "how many orders", "what if the unit price were 120"]) {
    const r = best(q);
    assert.ok(r.candidates.length >= 1 && r.candidates.length <= 4, q);
    for (const c of r.candidates) {
      assert.ok(c.score >= 0 && c.score <= 1, q);
      assert.ok(c.why && c.query.kind, q);
    }
    for (let i = 1; i < r.candidates.length; i++) assert.ok(r.candidates[i - 1].score >= r.candidates[i].score, "best first");
  }
});

test("shape: total X by Y", () => {
  const c = top("total amount by region");
  assert.deepEqual(c.query.group_by, ["Region"]);
  assert.deepEqual(c.query.agg, [{ fn: "sum", col: "Amount" }]);
  assert.equal(c.query.table, T);
  assert.equal(best("total amount by region").decided, true);
  assert.deepEqual(run([wb], c.query).rows[0], ["East", 3800]);
});

test("shape: X in <value>", () => {
  const r = best("amount in East");
  assert.deepEqual(r.candidates[0].query.filter, [{ col: "Region", op: "=", value: "East" }]);
  assert.deepEqual(r.candidates[0].query.agg, [{ fn: "sum", col: "Amount" }]);
  assert.equal(val([wb], r.candidates[0]), 3800);
});

test("shape: top N Y by X", () => {
  const c = top("top 2 products by amount");
  assert.deepEqual(c.query.group_by, ["Product"]);
  assert.equal(c.query.limit, 2);
  assert.deepEqual(c.query.sort, { by: "sum(Amount)", desc: true });
  assert.deepEqual(run([wb], c.query).rows.map((r) => r[0]), ["Book", "Pen"]);
  const w = top("which product has the lowest amount");
  assert.equal(w.query.sort.desc, false);
});

test("shape: average X per Y", () => {
  const c = top("average amount per region");
  assert.deepEqual(c.query.group_by, ["Region"]);
  assert.deepEqual(c.query.agg, [{ fn: "avg", col: "Amount" }]);
});

test("shape: how many rows where ...", () => {
  const a = top("how many orders from West");
  assert.deepEqual(a.query.agg, [{ fn: "count" }]);
  assert.equal(val([wb], a), 3);
  const b = top("how many orders over 1000");
  assert.deepEqual(b.query.filter, [{ col: "Amount", op: ">", value: 1000 }]);
  assert.deepEqual(b.query.agg, [{ fn: "count" }]);
  assert.equal(val([wb], b), 3);
  const c = top("how many different products do we have");
  assert.deepEqual(c.query.agg, [{ fn: "count_distinct", col: "Product" }]);
  assert.equal(val([wb], c), 3);
});

test("how many <numeric noun> sums the column (units, not rows)", () => {
  const c = top("how many units did East order");
  assert.deepEqual(c.query.agg, [{ fn: "sum", col: "Qty" }]);
  assert.equal(val([wb], c), 10 + 2 + 7 + 6);
});

test("shape: value of a label or defined name", () => {
  const r = best("what is the tax rate");
  assert.deepEqual(r.candidates[0].query, { kind: "cell", file: "res1", ref: "Inputs!B3" });
  assert.equal(r.decided, true);
  assert.equal(top("value of unit price").query.ref, "Inputs!B2");
  assert.equal(top("what is the price with tax").query.ref, "Inputs!B4");
});

test("shape: how is <label> calculated", () => {
  const r = best("how is the price with tax calculated?");
  assert.deepEqual(r.candidates[0].query, { kind: "explain", file: "res1", ref: "Inputs!B4" });
  assert.equal(r.decided, true);
  assert.equal(top("which cells does the price with tax depend on").query.kind, "explain");
});

test("shape: what if <input> were N", () => {
  const r = best("what if the tax rate were 20%, what would the price with tax be?");
  assert.deepEqual(r.candidates[0].query, { kind: "whatif", file: "res1", set: { "Inputs!B3": 0.2 }, watch: ["Inputs!B4"] });
  assert.equal(r.decided, true);
  const d = top("if the unit price doubled, what is the price with tax?");
  assert.deepEqual(d.query.set, { "Inputs!B2": 200 });
  const rel = top("what happens to the price with tax if the unit price goes up by 10%");
  assert.equal(Math.round(rel.query.set["Inputs!B2"]), 110);
});

test("dates: month, quarter, range, relative to the data's last date", () => {
  const f = (q) => top(q).query.filter.find((x) => x.col === "Date").value;
  assert.deepEqual(f("amount in March"), ["2025-03-01", "2025-03-31"]);
  assert.deepEqual(f("total amount in Q1"), ["2025-01-01", "2025-03-31"]);
  assert.deepEqual(f("total amount for the first quarter of 2025"), ["2025-01-01", "2025-03-31"]);
  assert.deepEqual(f("total amount between January and February"), ["2025-01-01", "2025-02-28"]);
  assert.deepEqual(f("amount in the last 2 months"), ["2025-05-01", "2025-06-30"]);
  assert.equal(val([wb], top("amount in March")), 300 + 1400);
});

test("matching: case, spacing, stems, synonyms, typos", () => {
  assert.deepEqual(top("TOTAL  AMOUNT   BY REGION").query.group_by, ["Region"]);
  assert.deepEqual(top("totals of amounts per regions").query.group_by, ["Region"]);
  assert.deepEqual(top("how much revenue came from the west").query.filter, [{ col: "Region", op: "=", value: "West" }]);
  const sheet = sheetFrom("Items", [["Name", "Colour", "Price"], ["Notebook", "red", 5], ["Stapler", "blue", 9], ["Pencil", "red", 1], ["Marker", "blue", 3]]);
  const f = parsedFrom("typo1", "items.xlsx", [sheet]);
  const r = resolve([f], "price of the notebok");
  assert.deepEqual(r.candidates[0].query.filter, [{ col: "Name", op: "=", value: "Notebook" }]);
});

test("decided only when the rules are confident; ambiguity stays undecided", () => {
  // two tables with the same columns and no word that tells them apart
  const mk = (n) => sheetFrom(n, [["Fruit", "Count"], ["a", 1], ["b", 2], ["c", 3]]);
  const twin = parsedFrom("twin1", "twin.xlsx", [mk("Jan"), mk("Feb")]);
  const r = resolve([twin], "total count");
  assert.equal(r.decided, false);
  assert.ok(r.candidates.length >= 2);
  // naming the sheet settles it
  const s = resolve([twin], "total count in Feb");
  assert.equal(s.candidates[0].query.table.startsWith("Feb!"), true);
});

test("ask when nothing fits", () => {
  const r = best("what is the weather in Paris");
  assert.equal(r.decided, false);
  assert.match(r.ask, /Which sheet, column or label/);
  assert.match(r.ask, /Orders!A1:E11/);
});

test("a stale file id in a query still works for a single workbook; a missing one errors", () => {
  assert.equal(run([wb], { kind: "cell", file: "something-else", ref: "Inputs!B3" }).rows[0][0], 0.1);
  assert.match(run([wb, demoWorkbook("other")], { kind: "cell", file: "nope", ref: "Inputs!B3" }).error, /unknown spreadsheet/);
});
