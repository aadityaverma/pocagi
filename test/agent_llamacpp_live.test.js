// Optional integration test against B2's llama-server (LFM3) on 127.0.0.1:8091. Skipped unless
// POCAGI_LIVE_LLAMACPP=1 is set AND the server answers. This test never starts a server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOpenAICompatEngine } from "../src/ui/engines/openai_compat.js";
import { createAgentLoop } from "../src/agent/loop.js";
import { renderWidgetTool } from "../src/agent/tools.js";

const BASE = process.env.POCAGI_LLAMACPP_URL ?? "http://127.0.0.1:8091";

async function reachable() {
  if (process.env.POCAGI_LIVE_LLAMACPP !== "1") return false;
  try {
    const r = await fetch(`${BASE}/v1/models`, { signal: AbortSignal.timeout(2000) });
    return r.ok;
  } catch {
    return false;
  }
}
const live = await reachable();

test("live llama.cpp: the loop gets a render_widget call and a final answer", { skip: !live && "set POCAGI_LIVE_LLAMACPP=1 with llama-server --jinja running on 8091", timeout: 300_000 }, async () => {
  const engine = createOpenAICompatEngine();
  await engine.load({ baseUrl: BASE, autoModel: true, provider: "llamacpp" });
  const widgets = [];
  const loop = createAgentLoop({
    engine,
    tools: [renderWidgetTool({ onWidget: (n) => widgets.push(n) })],
    system: "You show answers as widgets. Call render_widget once with a text node, then reply with one short sentence.",
    limits: { maxTurns: 4 },
    maxTokens: 512,
  });
  const out = await loop.run([{ role: "user", content: "Show a stat widget: revenue 12 lakh, up 8%." }]);
  assert.ok(out.turns >= 1);
  assert.ok(widgets.length >= 1, "the model called render_widget with a valid widget");
});
