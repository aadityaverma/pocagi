import { test } from "node:test";
import assert from "node:assert/strict";
import { PROMPTS, RICH_PROMPTS, VIZ_PROMPTS } from "../src/ui/eval/prompts.js";
import { strictParse, recordMetrics, summarize } from "../src/ui/eval/metrics.js";
import { runEval } from "../src/ui/eval/run.js";

test("30 distinct fixed prompts", () => {
  assert.equal(PROMPTS.length, 30);
  assert.equal(new Set(PROMPTS.map((p) => p.id)).size, 30);
  assert.equal(new Set(PROMPTS.map((p) => p.text)).size, 30);
});

test("strictParse accepts only a bare array or wrapper, never repaired text", () => {
  assert.ok(strictParse('[{"type":"text","md":"a"}]'));
  assert.ok(strictParse('{"nodes":[]}'));
  assert.ok(!strictParse('```json\n[]\n```'));
  assert.ok(!strictParse('Sure [{"type":"text"}]'));
  assert.ok(!strictParse('[{"type":"text","md":"a"},{"ty'));
});

const rec = (raw, nodes, issues, stats = {}) => ({ raw, nodes, issues, stats });

test("recordMetrics distinguishes clean, repaired and fallback replies", () => {
  const clean = recordMetrics(rec('[{"type":"text","md":"a"},{"type":"button","label":"Go"}]',
    [{ type: "text", md: "a" }, { type: "button", label: "Go" }], []));
  assert.equal(clean.cleanPass, true);
  assert.equal(clean.hasWidget, true);
  assert.equal(clean.nodeCount, 2);

  const textOnly = recordMetrics(rec('[{"type":"text","md":"a"}]', [{ type: "text", md: "a" }], []));
  assert.equal(textOnly.hasWidget, false, "a text-only reply must not count as a usable UI");

  const fallback = recordMetrics(rec("nope", [{ type: "text", md: "nope" }], ["parse_failed"]));
  assert.equal(fallback.lenientParse, false);
  assert.equal(fallback.cleanPass, false);
  assert.equal(fallback.nodeCount, 0, "the fallback text node is not generated UI");

  const ph = recordMetrics(rec("[]", [{ type: "text", md: "a" }], ["placeholder"]));
  assert.equal(ph.placeholder, true);
  assert.equal(ph.cleanPass, false);
});

test("summarize averages", () => {
  const s = summarize([
    rec('[{"type":"text","md":"a"},{"type":"button","label":"Go"}]', [{ type: "text", md: "a" }, { type: "button", label: "Go" }], [], { elapsedMs: 2000, tokens: 40 }),
    rec("oops", [{ type: "text", md: "oops" }], ["parse_failed"], { elapsedMs: 4000, tokens: 20, finish: "length" }),
  ]);
  assert.equal(s.n, 2);
  assert.equal(s.parseRate, 0.5);
  assert.equal(s.validationPassRate, 0.5);
  assert.equal(s.cutOffRate, 0.5);
  assert.equal(s.avgNodes, 1);
  assert.equal(s.avgLatencyS, 3);
});

test("runEval runs every arm over every prompt and tables the result", async () => {
  const engine = {
    name: "fake", capabilities: { constrained: true },
    async load() {}, interrupt() {}, async unload() {},
    async chat(req) {
      const constrained = !!req.responseFormat;
      const text = constrained
        ? '[{"type":"text","md":"ok"},{"type":"checkbox","label":"Dark mode","checked":true}]'
        : "I think you want a checkbox";
      return { text, tokens: 10, elapsedMs: 1 };
    },
  };
  const prompts = PROMPTS.slice(0, 3);
  const out = await runEval(engine, prompts, [{ name: "on", constraint: "schema" }, { name: "off", constraint: "none" }]);
  assert.equal(out.records.length, 6);
  assert.equal(out.summaries.on.validationPassRate, 1);
  assert.equal(out.summaries.off.validationPassRate, 0);
  assert.match(out.table, /\| validation pass rate \(no repair\) \| 100% \| 0% \|/);
});

test("the rich set is 20 distinct prompts disjoint from the base set", () => {
  assert.equal(RICH_PROMPTS.length, 20);
  const base = new Set(PROMPTS.map((p) => p.text));
  assert.equal(new Set(RICH_PROMPTS.map((p) => p.id)).size, 20);
  for (const p of RICH_PROMPTS) assert.ok(!base.has(p.text), p.id);
});

test("interactiveRate ignores decoration", () => {
  const mk = (types) => ({ raw: "[]", nodes: types.map((type) => ({ type })), issues: [], stats: {} });
  const s = summarize([mk(["text", "heading", "badge"]), mk(["text", "switch"]), mk(["text", "table"])]);
  assert.equal(s.widgetRate, 1);
  assert.equal(s.interactiveRate, 1 / 3);
});

test("the viz set is 20 distinct prompts disjoint from the other sets", () => {
  assert.equal(VIZ_PROMPTS.length, 20);
  const others = new Set([...PROMPTS, ...RICH_PROMPTS].map((p) => p.text));
  assert.equal(new Set(VIZ_PROMPTS.map((p) => p.id)).size, 20);
  for (const p of VIZ_PROMPTS) assert.ok(!others.has(p.text), p.id);
});

test("vizRate counts only visualisation nodes", () => {
  const mk = (types) => ({ raw: "[]", nodes: types.map((type) => ({ type })), issues: [], stats: {} });
  const s = summarize([mk(["text", "chart"]), mk(["text", "checkbox"]), mk(["text", "graph", "bars"])]);
  assert.equal(s.vizRate, 2 / 3);
});
