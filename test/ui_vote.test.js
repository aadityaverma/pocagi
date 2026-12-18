import { test } from "node:test";
import assert from "node:assert/strict";
import { vote, patternOf, similarity } from "../src/ui/vote.js";
import { runEval, sampleSeed, withVoteArms } from "../src/ui/eval/run.js";
import { voteComparison } from "../src/ui/eval/metrics.js";

const T = (md) => ({ type: "text", md });
const B = (label) => ({ type: "button", label });
const S = (label) => ({ type: "slider", label, value: 1, min: 0, max: 5 });
const rec = (nodes, issues = []) => ({ nodes, issues });

test("pattern is the sorted type multiset, walking children", () => {
  assert.equal(patternOf([T("a"), B("x")]), "button,text");
  assert.equal(patternOf([B("x"), T("a")]), "button,text", "order-insensitive");
  assert.equal(patternOf([{ type: "section", children: [S("s"), T("a")] }]), "section,slider,text");
  assert.notEqual(patternOf([T("a"), T("b")]), patternOf([T("a")]));
});

test("majority pattern wins and agreement is share of valid replies", () => {
  const r = vote([[T("a"), B("go")], [T("b")], [B("run"), T("c")]]);
  assert.equal(r.pattern, "button,text");
  assert.equal(r.agreement, 2 / 3);
  assert.deepEqual(r.ties, ["button,text"]);
  assert.ok([0, 2].includes(r.winnerIndex));
});

test("medoid: most similar to the other members", () => {
  const a = [T("plan trip jaipur budget"), B("go")];
  const b = [T("plan trip jaipur budget days"), B("go")];
  const odd = [T("zzz qqq"), B("xx")];
  const r = vote([odd, a, b]);
  assert.equal(r.pattern, "button,text");
  assert.equal(r.agreement, 1);
  assert.notEqual(r.winnerIndex, 0, "the outlier is never the medoid");
  assert.ok(similarity(a, b) > similarity(a, odd));
});

test("invalid replies do not vote", () => {
  const r = vote([rec([T("oops")], ["parse_failed"]), rec([]), rec([B("a")]), rec([B("b")]), null]);
  assert.equal(r.valid, 2);
  assert.equal(r.n, 5);
  assert.equal(r.agreement, 1);
  assert.equal(r.pattern, "button");
  const none = vote([rec([T("x")], ["parse_failed"])]);
  assert.equal(none.winner, null);
  assert.equal(none.agreement, 0);
});

test("all-different tie: first valid wins, ties are reported", () => {
  const r = vote([rec([T("x")], ["parse_failed"]), [S("a")], [B("b")], [T("c")]]);
  assert.equal(r.pattern, "slider");
  assert.equal(r.winnerIndex, 1);
  assert.equal(r.ties.length, 3);
  assert.equal(r.agreement, 1 / 3);
});

test("N=1", () => {
  const r = vote([[T("a"), B("b")]]);
  assert.equal(r.winnerIndex, 0);
  assert.equal(r.agreement, 1);
  assert.equal(r.ties.length, 1);
});

test("per-sample seeds differ and sample 0 keeps the base seed", () => {
  const seeds = [0, 1, 2, 3, 4].map((i) => sampleSeed(7, i));
  assert.equal(new Set(seeds).size, 5);
  assert.equal(seeds[0], 7);
});

test("withVoteArms adds single@T and vote@TxN only when samples>1", () => {
  const base = [{ name: "base", constraint: "schema", profile: "full" }];
  assert.equal(withVoteArms(base, {}).length, 1);
  const arms = withVoteArms(base, { samples: 3, temperature: 0.7 });
  assert.deepEqual(arms.map((a) => a.name), ["base", "single@0.7", "vote@0.7x3"]);
  assert.equal(arms[2].samples, 3);
  assert.equal(arms[1].samples, undefined);
  assert.equal(arms[2].profile, "full");
});

test("dry run with a stubbed model wires up the vote loop", async () => {
  const seen = [];
  // The stub answers by seed: seeds 7,8 -> button+text, 9 -> slider only (minority).
  const engine = {
    capabilities: { constrained: true },
    async chat(req) {
      seen.push({ seed: req.seed, temperature: req.temperature });
      const nodes = req.seed === 9 ? [S("s")] : [T(`hi ${req.seed}`), B("go")];
      return { text: JSON.stringify(nodes), elapsedMs: 10, tokens: 5, finish: "stop" };
    },
  };
  const arms = withVoteArms([{ name: "base", constraint: "schema" }], { samples: 3, temperature: 0.7 });
  const out = await runEval(engine, [{ id: "p1", text: "plan" }], arms, { temperature: 0.3, seed: 7 });
  const v = out.records.find((r) => r.arm === "vote@0.7x3");
  assert.equal(v.vote.agreement, 2 / 3);
  assert.equal(v.vote.pattern, "button,text");
  assert.equal(v.samples.length, 3);
  assert.equal(v.stats.tokens, 15, "cost counts all samples");
  const voteCalls = seen.filter((s) => s.temperature === 0.7);
  assert.deepEqual(voteCalls.map((s) => s.seed).slice(1), [7, 8, 9], "single@0.7 uses seed 7, vote uses 7,8,9");
  assert.deepEqual(seen[0], { seed: 7, temperature: 0.3 }, "baseline unchanged");
  assert.match(out.table, /vote agreement/);
  const cmp = out.comparison[0];
  assert.equal(cmp.voteArm, "vote@0.7x3");
  assert.equal(cmp.voteAccuracy, 1);
  assert.equal(cmp.perQuestion[0].agreement, 2 / 3);
  assert.equal(voteComparison(out.records.filter((r) => r.arm === "base")), null);
});
