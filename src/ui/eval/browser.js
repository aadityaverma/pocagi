// Browser entry for the eval page (bundled to web_demo/ui_eval.js). The model
// runs in a worker (ui_eval_worker.js); this thread only mirrors its state.
//
// Arms are grouped by profile and each group runs in a FRESH worker: compiling
// several distinct grammars in one WASM instance aborts it (see ui-harness.md).
import { PROMPTS, QUICK, RICH_PROMPTS, VIZ_PROMPTS } from "./prompts.js";
import { buildSystemPrompt } from "../prompt.js";
import { replySchema, replyEbnf } from "../catalog.js";
import { summarize, renderTable, voteComparison, renderComparison } from "./metrics.js";
import { withVoteArms } from "./run.js";

const blank = () => ({ status: "idle", done: 0, total: 0, load: "", current: "", result: null, error: null, timings: [] });

window.uiEval = {
  PROMPTS,
  QUICK,
  RICH_PROMPTS,
  VIZ_PROMPTS,
  buildSystemPrompt,
  replySchema,
  replyEbnf,
  state: blank(),
  worker: null,
  runId: 0,

  withVoteArms,

  async start(opts) {
    const run = ++this.runId;
    // opts.samples (N>1) + opts.voteTemperature add the single@T control and vote@TxN arms.
    opts = { ...opts, arms: withVoteArms(opts.arms, { samples: opts.samples, temperature: opts.voteTemperature }) };
    this.worker?.terminate();
    const groups = new Map();
    for (const arm of opts.arms) {
      const key = arm.profile ?? "full";
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(arm);
    }
    const state = { ...blank(), status: "loading" };
    this.state = state;
    const records = [];
    let timingsBefore = [];
    let doneBefore = 0;
    let total = 0;
    try {
      for (const [, arms] of groups) {
        if (run !== this.runId) return;
        const part = await new Promise((resolve, reject) => {
          const w = new Worker("../web_demo/ui_eval_worker.js", { type: "module" });
          this.worker = w;
          w.onmessage = (e) => {
            if (e.data.type !== "state") return;
            const s = e.data.state;
            Object.assign(state, {
              status: s.status === "done" ? "running" : s.status,
              load: s.load,
              current: s.current,
              error: s.error,
              done: doneBefore + s.done,
              total: Math.max(total, doneBefore + s.total),
            });
            state.timings = [...timingsBefore, ...s.timings];
            if (s.status === "done") resolve(s.result);
            if (s.status === "error") reject(new Error(s.error));
          };
          w.onerror = (e) => reject(new Error(`worker: ${e.message}`));
          w.postMessage({ cmd: "start", ...opts, arms });
        });
        this.worker.terminate();
        records.push(...part.records);
        timingsBefore = state.timings;
        doneBefore = records.length;
        total = Math.max(total, doneBefore);
      }
      const byArm = {};
      for (const arm of opts.arms) byArm[arm.name] = summarize(records.filter((r) => r.arm === arm.name));
      state.result = { records, summaries: byArm, table: renderTable(byArm), comparison: voteComparison(records) };
      state.result.comparisonText = renderComparison(state.result.comparison);
      state.status = "done";
    } catch (e) {
      state.status = "error";
      state.error = String(e?.message ?? e);
    }
  },
};
