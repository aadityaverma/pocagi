// Engine-agnostic eval runner. Used from the browser page (real model) and from
// node with a fake engine (tests).

import { runUiTurn } from "../harness.js";
import { summarize, renderTable, voteComparison } from "./metrics.js";
import { vote } from "../vote.js";

/** Distinct seed per sample: sample 0 keeps the base seed. */
export const sampleSeed = (seed = 7, i = 0) => seed + i;

/**
 * Add the vote arms. Control `single@T` = one answer at temperature T; `vote@TxN` = N answers at T,
 * distinct seeds, majority-voted. The caller's own arms stay as the baseline.
 */
export function withVoteArms(arms, { samples, temperature = 0.7 } = {}) {
  if (!(samples > 1)) return arms;
  const base = arms[0] ?? {};
  const { name: _n, samples: _s, temperature: _t, ...shared } = base;
  return [
    ...arms,
    { ...shared, name: `single@${temperature}`, temperature },
    { ...shared, name: `vote@${temperature}x${samples}`, temperature, samples },
  ];
}

/**
 * @param engine  loaded Engine
 * @param prompts [{id, text}]
 * @param arms    [{ name, constraint, profile?, route?, focus?, temperature?, sampling? }]  constraint: schema / ebnf / none
 * @param opts    { temperature, maxTokens, seed, onRecord }
 */
export async function runEval(engine, prompts, arms, opts = {}) {
  const records = [];
  for (const arm of arms) {
    for (const p of prompts) {
      let rec;
      const once = (seed) =>
        runUiTurn(engine, [{ role: "user", content: p.text }], {
          constraint: arm.constraint,
          temperature: arm.temperature ?? opts.temperature,
          maxTokens: opts.maxTokens,
          seed,
          profile: arm.profile,
          route: arm.route,
          focus: arm.focus,
          sampling: arm.sampling, // undefined -> harness default, so every arm shares it unless it overrides
        });
      try {
        const n = arm.samples > 1 ? arm.samples : 1;
        if (n === 1) {
          rec = { promptId: p.id, arm: arm.name, ...(await once(opts.seed)) };
        } else {
          const outs = [];
          for (let i = 0; i < n; i++) {
            try { outs.push(await once(sampleSeed(opts.seed, i))); } catch { /* a failed sample just does not vote */ }
          }
          const v = vote(outs);
          const pick = v.winner ?? outs[0];
          if (!pick) throw new Error("all samples failed");
          const sum = (f) => outs.reduce((a, o) => a + (o.stats?.[f] ?? 0), 0);
          rec = {
            promptId: p.id,
            arm: arm.name,
            ...pick,
            // cost of the arm is all N samples, not just the winner's
            stats: { ...pick.stats, elapsedMs: sum("elapsedMs"), tokens: sum("tokens") },
            vote: { agreement: v.agreement, pattern: v.pattern, ties: v.ties.length, valid: v.valid, n },
            samples: outs.map((o) => ({ raw: o.raw, issues: o.issues, nodes: o.nodes })),
          };
        }
      } catch (error) {
        rec = {
          promptId: p.id,
          arm: arm.name,
          raw: "",
          nodes: [],
          issues: ["parse_failed"],
          error: String(error?.message ?? error),
          stats: {},
        };
      }
      records.push(rec);
      opts.onRecord?.(rec, records.length);
    }
  }
  const byArm = {};
  for (const arm of arms) byArm[arm.name] = summarize(records.filter((r) => r.arm === arm.name));
  return { records, summaries: byArm, table: renderTable(byArm), comparison: voteComparison(records) };
}
