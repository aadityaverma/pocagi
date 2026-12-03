// Engine-agnostic eval runner. Used from the browser page (real model) and from
// node with a fake engine (tests).

import { runUiTurn } from "../harness.js";
import { summarize, renderTable } from "./metrics.js";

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
      try {
        const out = await runUiTurn(
          engine,
          [{ role: "user", content: p.text }],
          {
            constraint: arm.constraint,
            temperature: arm.temperature ?? opts.temperature,
            maxTokens: opts.maxTokens,
            seed: opts.seed,
            profile: arm.profile,
            route: arm.route,
            focus: arm.focus,
            sampling: arm.sampling, // undefined -> harness default, so every arm shares it unless it overrides
          },
        );
        rec = { promptId: p.id, arm: arm.name, ...out };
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
  return { records, summaries: byArm, table: renderTable(byArm) };
}
