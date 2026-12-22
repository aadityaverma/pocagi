// A6 formula widgets: evalExpr (engine-backed), the syntax rules shared with the Rust viewer,
// the `formula` field in the deterministic layer, and the grammar staying untouched.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { evalExpr, missingFunctions, checkFormula, inputVars, slugName, FORMULA_FUNCTIONS, MAX_FORMULA_LEN } from "../src/docs/formula/expr.js";
import { parseAndValidate } from "../src/ui/deterministic.js";
import { replySchema, NODES, OPTIONAL_FIELDS, LIMITS } from "../src/ui/catalog.js";

const cases = JSON.parse(fs.readFileSync(new URL("./fixtures/ui_formula_cases.json", import.meta.url), "utf8"));

test("every whitelisted function is really implemented by the engine", () => {
  assert.deepEqual(missingFunctions(), []);
});

test("golden formula cases", () => {
  for (const c of cases) {
    const r = evalExpr(c.expr, c.vars);
    const tag = JSON.stringify(c.expr).slice(0, 60);
    if ("value" in c) {
      assert.equal(r.ok, true, `${tag}: ${JSON.stringify(r)}`);
      assert.ok(Math.abs(r.value - c.value) <= 1e-9 * Math.max(1, Math.abs(c.value)), `${tag}: ${r.value} != ${c.value}`);
    } else if ("error" in c) {
      assert.equal(r.ok, false, tag);
      assert.equal(r.error, c.error, tag);
    } else {
      assert.equal(r.ok, false, `${tag} should be rejected`);
      assert.ok(r.reason, tag);
    }
  }
});

test("hostile inputs are rejected without touching the engine", () => {
  const hostile = [
    "=" + "(".repeat(5000), "=" + "9".repeat(100000), "=SUM(" + "1,".repeat(5000) + "1)",
    "=__proto__", "=constructor", "=toString()", "=rate;DROP", "=IMPORTDATA(\"http://x\")", "=WEBSERVICE(\"x\")",
    "=HYPERLINK(\"x\")", "=RAND()", "=[1]Sheet1!A1", "='Other'!A1", "=Table1[Col]", "=A1#", "=\n1+1\n", "=1+1\u0000",
  ];
  for (const h of hostile) {
    const r = evalExpr(h, { rate: 1 });
    assert.equal(r.ok, false, h.slice(0, 30));
  }
  // names that look like cells or functions never become references
  assert.deepEqual(evalExpr("=a1+pmt", { a1: 2, pmt: 3 }), { ok: true, value: 5 });
  assert.equal(evalExpr("=__proto__", { __proto__x: 1 }).ok, false);
  // non-numeric inputs
  assert.equal(evalExpr("=x", { x: "1" }).ok, false);
  assert.equal(evalExpr("=x", { x: NaN }).ok, false);
  assert.equal(evalExpr("=x*1e308*10".replace("1e308", "9".repeat(30)), { x: 1e300 }).ok, false);
});

test("length cap and depth cap", () => {
  assert.equal(checkFormula("=" + "1+".repeat(MAX_FORMULA_LEN) + "1", []).ok, false);
  assert.equal(checkFormula("=((((((((1))))))))", []).ok, true); // depth 8
  assert.equal(checkFormula("=(((((((((1)))))))))", []).ok, false); // depth 9
  assert.equal(Object.keys(FORMULA_FUNCTIONS).includes("NOW"), false);
});

test("input names: slugs and duplicates", () => {
  assert.equal(slugName("Interest rate (%)"), "interest_rate");
  assert.equal(slugName("3 kids"), "_3_kids");
  assert.equal(slugName("???"), "");
  const nodes = [
    { type: "slider", label: "Rate", min: 0, max: 1, value: 0 },
    { type: "section", title: "s", open: true, children: [{ type: "number", label: "Rate", value: 1, min: 0, max: 2, unit: "" }] },
    { type: "stat", label: "Rate", value: "1" },
  ];
  assert.deepEqual([...inputVars(nodes).keys()], ["rate", "rate_2"]);
});

test("the live demo: dragging the slider changes the stat", () => {
  const f = "=PMT(rate/12, years*12, -amount)";
  const at = (rate) => evalExpr(f, { rate, years: 20, amount: 5000000 }).value;
  assert.ok(at(0.1) > at(0.085));
  assert.ok(Math.abs(at(0.085) - 43391.16) < 0.01);
});

test("deterministic layer keeps a valid stat formula and drops a bad one", () => {
  const ok = parseAndValidate('[{"type":"text","md":"x"},{"type":"slider","label":"Rate","min":0,"max":1,"value":0.5},{"type":"stat","label":"Twice","value":"1","delta":"","trend":"flat","formula":"=rate*2"}]');
  assert.equal(ok.nodes[2].formula, "=rate*2");
  assert.deepEqual(ok.issues, []);
  const bad = parseAndValidate('[{"type":"text","md":"x"},{"type":"stat","label":"Twice","value":"1","delta":"","trend":"flat","formula":"=NOW()"}]');
  assert.equal("formula" in bad.nodes[1], false);
  assert.deepEqual(bad.issues, ["bad_formula"]);
});

test("formula is outside the constrained-decoding schema (size and grammar unchanged)", () => {
  assert.deepEqual(OPTIONAL_FIELDS, { stat: ["formula"] });
  assert.equal(NODES.stat.fields.includes("formula"), false);
  const schema = JSON.stringify(replySchema());
  assert.equal(schema.includes("formula"), false);
  assert.equal(LIMITS.formula, MAX_FORMULA_LEN);
});
