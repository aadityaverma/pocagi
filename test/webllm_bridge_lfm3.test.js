// webllm_bridge.js with LFM3-Omni (lane L3): the catalogue offers it, initModel hands it to pocagiLfm3 and frees
// the worker's model, generate/stop/loadedModel follow it, pocagiAgent becomes available, and loading any other
// model releases LFM3. Fake worker and fake pocagiLfm3; no GPU.
import test from "node:test";
import assert from "node:assert/strict";

const workers = [];
class FakeWorker {
  constructor() {
    this.posted = [];
    this.terminated = false;
    this.onmessage = null;
    workers.push(this);
  }
  postMessage(m) {
    this.posted.push(m);
    if (m.type === "catalog") {
      setTimeout(() => this.onmessage({ data: { type: "catalog", data: { device: { webgpu: true, f16: true }, models: [{ id: "A", engine: "webllm" }, { id: "openai-compat", engine: "openai" }] } } }), 0);
    }
    if (m.type === "generate") {
      setTimeout(() => {
        this.onmessage({ data: { type: "token", req: m.req, data: "W:" } });
        this.onmessage({ data: { type: "finished", req: m.req, data: { elapsedMs: 1, tokens: 1, context: null } } });
      }, 0);
    }
  }
  say(type, data) {
    this.onmessage({ data: { type, data } });
  }
  terminate() {
    this.terminated = true;
  }
}
globalThis.Worker = FakeWorker;
Object.defineProperty(globalThis, "navigator", { value: { deviceMemory: 8 }, configurable: true });

const lfm3 = {
  ready: false,
  loads: [],
  gens: [],
  aborts: 0,
  unloads: 0,
  loaded: () => lfm3.ready,
  async load(o) {
    lfm3.loads.push(o);
    o.onProgress?.({ loaded: 1, total: 2, file: "f" });
    lfm3.ready = true;
    return { cached: true, loadMs: 0 };
  },
  async generate(messages, o) {
    lfm3.gens.push({ messages, o });
    o.onToken?.("L:");
    return o.tools ? { text: "done", stop: "eos", tokens: 1, toolCalls: [] } : { text: "L:", stop: "eos", tokens: 1 };
  },
  abort: () => (lfm3.aborts += 1),
  unload: () => {
    lfm3.unloads += 1;
    lfm3.ready = false;
  },
};
globalThis.pocagiLfm3 = lfm3;

const bridge = await import("../src/webllm_bridge.js");
const ask = async () => {
  let out = "";
  await bridge.generate(JSON.stringify([{ role: "user", content: "q" }]), (t) => (out += t));
  return out;
};
const lfm3Config = JSON.stringify({ modelId: "lfm3-omni-2b-q4f16s", engine: "lfm3", maxNewTokens: 110 });

test("the catalogue lists LFM3-Omni (in browser, WebGPU)", async () => {
  const c = JSON.parse(await bridge.listModels());
  const row = c.models.find((m) => m.engine === "lfm3");
  assert.equal(row.label, "LFM3-Omni (in browser, WebGPU)");
  assert.equal(c.models.at(-1).engine, "openai");
});

test("a webllm model first, then LFM3: the worker is freed and LFM3 answers; the agent is available", async () => {
  const p = bridge.initModel(JSON.stringify({ mlcModelId: "A" }), null);
  const w = workers.at(-1);
  w.say("ready", { engine: "webllm", model: "A", tools: false });
  await p;
  assert.equal(await ask(), "W:");
  assert.equal(globalThis.pocagiAgent.available(), false, "a WebLLM model cannot call tools");

  const seen = [];
  await bridge.switchModel(lfm3Config, (t, f) => seen.push([t, f]), "{}");
  assert.equal(w.terminated, true, "the WebLLM model left the GPU");
  assert.equal(lfm3.loads.at(-1).model, "lfm3-omni-2b-q4f16s");
  assert.ok(seen.some(([t]) => t.startsWith("Downloading LFM3-Omni")));
  assert.deepEqual(JSON.parse(bridge.loadedModel()), { engine: "lfm3", model: "lfm3-omni-2b-q4f16s", tools: true });
  assert.equal(await ask(), "L:");
  assert.ok(JSON.parse(bridge.lastContextInfo()).budget > 0);
  const pending = bridge.generate(JSON.stringify([{ role: "user", content: "q" }]), () => {});
  assert.equal(bridge.queueInfo().inFlight, 1, "the swarm sees LFM3's reply in its load figures");
  assert.equal(bridge.queueLoad(), 0.25);
  await pending;
  assert.equal(bridge.queueInfo().inFlight, 0);
  bridge.interruptGeneration();
  assert.equal(lfm3.aborts, 1);

  assert.equal(globalThis.pocagiAgent.available(), true);
  // A target makes the bridge offer highlight/click, so the loop sends tools.
  globalThis.pocagiHelper = { agentTools: () => ({ onHighlight: async () => "ok", onClick: async () => "ok" }) };
  const out = JSON.parse(await globalThis.pocagiAgent.run(JSON.stringify([{ role: "user", content: "hi" }]), JSON.stringify({ targets: ["send"] }), () => {}));
  assert.equal(out.text, "done", JSON.stringify(out));
  assert.ok(Array.isArray(lfm3.gens.at(-1).o.tools) && lfm3.gens.at(-1).o.tools.length > 0, "the agent loop sent its tools to LFM3");
});

test("loading another model releases LFM3; unloadModel releases it too", async () => {
  if (!lfm3.ready) await bridge.initModel(lfm3Config, null);
  const before = lfm3.unloads;
  const p = bridge.initModel(JSON.stringify({ mlcModelId: "A" }), null);
  assert.equal(lfm3.unloads, before + 1);
  assert.equal(lfm3.ready, false);
  workers.at(-1).say("ready", { engine: "webllm", model: "A" });
  await p;
  assert.equal(await ask(), "W:");

  await bridge.initModel(lfm3Config, null);
  assert.equal(lfm3.ready, true);
  await bridge.unloadModel();
  assert.equal(lfm3.ready, false);
  assert.equal(bridge.loadedModel(), "");
});
