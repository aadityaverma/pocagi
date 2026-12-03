// Eval worker: the engine and the run loop live here so a slow grammar compile
// blocks this thread, not the page (which an automation driver must keep
// responsive to read progress).
import { createWebLLMEngine } from "../engines/webllm.js";
import { runEval } from "./run.js";
import { CONVERSATIONS, runConversations } from "./conversation.js";
import { warmUp } from "../harness.js";
import { PROMPTS, QUICK, RICH_PROMPTS, VIZ_PROMPTS } from "./prompts.js";

const state = { status: "idle", done: 0, total: 0, load: "", current: "", result: null, error: null, timings: [] };
const push = () => self.postMessage({ type: "state", state });

self.onmessage = async (e) => {
  if (e.data.cmd !== "start") return;
  const { arms, ids, quick = false, set = "base", temperature = 0.3, maxTokens = 400, seed = 7, modelId } = e.data;
  try {
    state.status = "loading";
    state.error = null;
    push();
    const engine = createWebLLMEngine();
    await engine.load({ mlcModelId: modelId }, (p) => {
      state.load = `${p.text} ${(p.progress * 100).toFixed(0)}%`;
      push();
    });
    let prompts = set === "rich" ? RICH_PROMPTS : set === "viz" ? VIZ_PROMPTS : quick ? QUICK : PROMPTS;
    if (ids) prompts = [...PROMPTS, ...RICH_PROMPTS, ...VIZ_PROMPTS].filter((p) => ids.includes(p.id));
    // Pay each profile's one-off grammar compile before timing anything, so it
    // does not inflate the first arm's latency.
    state.status = "warming";
    push();
    for (const profile of new Set(arms.map((a) => a.profile ?? "full"))) await warmUp(engine, { profile });
    state.total = prompts.length * arms.length;
    state.done = 0;
    state.status = "running";
    push();
    if (set === "conv") state.total = CONVERSATIONS.length * 2 * arms.length;
    state.result = await (set === "conv" ? (e, _p, a, o) => runConversations(e, CONVERSATIONS, a, o) : runEval)(engine, prompts, arms, {
      temperature, maxTokens, seed,
      onRecord: (rec) => {
        state.done += 1;
        state.current = `${rec.arm} / ${rec.promptId}: ${Math.round(rec.stats?.elapsedMs ?? 0)} ms`;
        state.timings.push({ arm: rec.arm, id: rec.promptId, ms: Math.round(rec.stats?.elapsedMs ?? 0) });
        push();
      },
    });
    state.status = "done";
  } catch (err) {
    state.status = "error";
    state.error = String(err?.stack ?? err);
  }
  push();
};
