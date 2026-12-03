import { test } from "node:test";
import assert from "node:assert/strict";
import { contextPlan, trimToBudget, estimateTokens } from "../src/ui/context.js";
import { prepareUiRequest } from "../src/ui/harness.js";

test("small devices load WebLLM with a smaller window; big or unknown keep the model's", () => {
  assert.equal(contextPlan({ modelCtx: 4096, engine: "webllm", deviceMemoryGB: 2 }).loadCtx, 2048);
  assert.equal(contextPlan({ modelCtx: 8192, engine: "webllm", deviceMemoryGB: 4 }).loadCtx, 2048);
  assert.equal(contextPlan({ modelCtx: 8192, engine: "webllm", deviceMemoryGB: 6 }).loadCtx, 4096);
  assert.equal(contextPlan({ modelCtx: 8192, engine: "webllm", deviceMemoryGB: 8 }).loadCtx, 8192);
  assert.equal(contextPlan({ modelCtx: 4096, engine: "webllm" }).loadCtx, 4096, "Safari/Firefox expose no deviceMemory");
});

test("the budget leaves room for the reply, and the CPU engine is capped for speed", () => {
  const p = contextPlan({ modelCtx: 4096, engine: "webllm", deviceMemoryGB: 8 });
  assert.equal(p.budget, 4096 - 400 - 64);
  assert.equal(contextPlan({ modelCtx: 8192, engine: "transformers" }).budget, 3072 - 400 - 64);
  assert.equal(contextPlan({ modelCtx: 8192, engine: "transformers", deviceMemoryGB: 4 }).budget, 1536 - 400 - 64);
});

const msg = (role, n, pinned) => ({ role, content: "x".repeat(n), ...(pinned ? { pinned: true } : {}) });

test("drops the oldest unpinned messages first, never the system prompt, pins or the newest turn", () => {
  const m = [msg("system", 640), msg("user", 640), msg("assistant", 640, true), msg("user", 640), msg("assistant", 640), msg("user", 320)];
  const r = trimToBudget(m, 3 * estimateTokens("x".repeat(640)) + estimateTokens("x".repeat(320)) + 5);
  assert.equal(r.dropped, 2, "two unpinned messages had to go");
  assert.deepEqual(r.messages.map((x) => x.role), ["system", "assistant", "assistant", "user"]);
  assert.equal(r.messages[1].content.length, 640, "the pinned assistant reply survived");
  assert.ok(!("pinned" in r.messages[1]), "the flag is not sent to the engine");
  assert.ok(!r.overBudget);
});

test("a pinned file bigger than the budget is shortened in the middle, not dropped", () => {
  const file = { role: "user", content: "FILE-START " + "y".repeat(20000) + " FILE-END", pinned: true };
  const r = trimToBudget([msg("system", 300), file, msg("user", 100)], 2000);
  const kept = r.messages[1].content;
  assert.ok(r.shortened && kept.startsWith("FILE-START") && kept.endsWith("FILE-END") && kept.includes("shortened to fit"));
  assert.ok(r.used <= 2000 + 8, `used ${r.used}`);
});

test("everything fits: nothing is touched", () => {
  const m = [msg("system", 100), msg("user", 100), msg("assistant", 100), msg("user", 100)];
  const r = trimToBudget(m, 10000);
  assert.equal(r.dropped, 0);
  assert.equal(r.messages.length, 4);
});

test("the harness applies the budget and reports what it dropped", () => {
  const eng = { capabilities: { constrained: true } };
  const turns = [];
  for (let i = 0; i < 12; i++) turns.push({ role: i % 2 ? "assistant" : "user", content: `turn ${i} ` + "z".repeat(800), pinned: i === 1 });
  turns.push({ role: "user", content: "and now?" });
  const out = prepareUiRequest(eng, turns, { contextBudget: 1600, profile: "core" });
  assert.ok(out.context.dropped > 0);
  assert.ok(out.request.messages.some((m) => m.content.startsWith("turn 1 ")), "pinned turn 1 kept");
  assert.equal(out.request.messages.at(-1).content.startsWith("and now?"), true);
  const plain = prepareUiRequest(eng, turns, {});
  assert.equal(plain.context, null, "no budget given: nothing trimmed");
});
