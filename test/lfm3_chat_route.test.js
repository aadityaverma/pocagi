// LFM3-Omni as a chat model (lane L3): the route in src/lfm3/chat_route.js and how webllm_bridge.js uses it.
// A fake pocagiLfm3 stands in for the page bridge; no GPU, no worker, no download.
import test from "node:test";
import assert from "node:assert/strict";
import {
  addToCatalog,
  catalogEntries,
  createLfm3Route,
  DEFAULT_ID,
  LARGE_ID,
  prepareRequest,
  progressText,
  wantedModel,
  PROMPT_BUDGET,
} from "../src/lfm3/chat_route.js";

function fakeLfm3({ reply = { text: "hi", stop: "eos", tokens: 2 }, failLoad } = {}) {
  const f = {
    ready: false,
    loads: [],
    gens: [],
    aborted: 0,
    unloads: 0,
    loaded: () => f.ready,
    async load(o) {
      f.loads.push(o);
      o.onProgress?.({ loaded: 500e6, total: 1000e6, file: "onnx/x" });
      o.onProgress?.({ loaded: 1000e6, total: 1000e6, file: "onnx/x" });
      if (failLoad) throw new Error(failLoad);
      f.ready = true;
      return { cached: false, loadMs: 1 };
    },
    async generate(messages, opts) {
      f.gens.push({ messages, opts });
      if (f.hold) await f.hold;
      for (const ch of reply.text ?? "") opts.onToken?.(ch);
      if (reply.throws) throw new Error(reply.throws);
      return reply;
    },
    abort: () => (f.aborted += 1),
    unload: () => {
      f.unloads += 1;
      f.ready = false;
    },
  };
  return f;
}

test("catalogue rows: q4f16s first and low-resource, both tool-capable; no WebGPU or f16 says why", () => {
  const [s, l] = catalogEntries({ webgpu: true, f16: true });
  assert.equal(s.id, DEFAULT_ID);
  assert.equal(s.label, "LFM3-Omni (in browser, WebGPU)");
  assert.equal(s.engine, "lfm3");
  assert.equal(s.lowResource, true);
  assert.equal(l.id, LARGE_ID);
  assert.equal(l.lowResource, false);
  assert.ok(s.sizeMB > 1100 && s.sizeMB < l.sizeMB, `${s.sizeMB} < ${l.sizeMB}`);
  assert.ok(s.compatible && s.uiCapable && s.tools);
  assert.equal(catalogEntries({ webgpu: false })[0].compatible, false);
  assert.match(catalogEntries({ webgpu: true, f16: false })[0].why, /shader-f16/);
});

test("addToCatalog puts the rows before the server rows, once; bad JSON passes through", () => {
  const c = { device: { webgpu: true, f16: true }, models: [{ id: "a", engine: "webllm" }, { id: "s", engine: "openai" }] };
  const once = JSON.parse(addToCatalog(JSON.stringify(c)));
  assert.deepEqual(once.models.map((m) => m.id), ["a", DEFAULT_ID, LARGE_ID, "s"]);
  const twice = JSON.parse(addToCatalog(JSON.stringify(once)));
  assert.equal(twice.models.length, 4);
  assert.equal(addToCatalog("nope"), "nope");
});

test("wantedModel reads engine lfm3; an unknown id gets the default size", () => {
  assert.equal(wantedModel(JSON.stringify({ engine: "lfm3", modelId: LARGE_ID })), LARGE_ID);
  assert.equal(wantedModel(JSON.stringify({ engine: "lfm3", modelId: "x" })), DEFAULT_ID);
  assert.equal(wantedModel(JSON.stringify({ engine: "webllm", modelId: DEFAULT_ID })), null);
  assert.equal(wantedModel("{"), null);
});

test("progress text: MB downloaded, then the GPU step", () => {
  assert.equal(progressText({ loaded: 340e6, total: 1120e6 }), "Downloading LFM3-Omni · 340 / 1,120 MB");
  assert.equal(progressText({ loaded: 5, total: 5 }), "Loading LFM3-Omni into the GPU…");
});

test("prepareRequest: plain chat trimmed to the budget; agent calls untouched; generative UI gets the harness prompt", () => {
  const msgs = [{ role: "user", content: "hi" }];
  const plain = prepareRequest(msgs, {});
  assert.deepEqual(plain.messages, msgs);
  assert.equal(plain.context.budget, PROMPT_BUDGET);
  assert.equal(plain.agent, false);
  const tools = [{ name: "web_search", parameters: {} }];
  const agent = prepareRequest(msgs, { tools, maxTokens: 300 });
  assert.equal(agent.agent, true);
  assert.equal(agent.maxTokens, 300);
  assert.equal(agent.tools, tools);
  const ui = prepareRequest(msgs, { ui: "json", profile: "core" });
  assert.equal(ui.messages[0].role, "system");
  assert.equal(ui.messages.at(-1).role, "user");
  assert.equal(ui.agent, false);
});

test("route: load maps progress, generate streams, stop resolves, release unloads", async () => {
  const f = fakeLfm3();
  const r = createLfm3Route({ lfm3: () => f, now: () => 0 });
  assert.equal(r.active(), false);
  const seen = [];
  await r.load(JSON.stringify({ engine: "lfm3", modelId: DEFAULT_ID }), (t, x) => seen.push([t, x]));
  assert.equal(f.loads[0].model, DEFAULT_ID);
  assert.deepEqual(seen[0], ["Starting LFM3-Omni…", 0]);
  assert.deepEqual(seen[1], ["Downloading LFM3-Omni · 500 / 1,000 MB", 0.5]);
  assert.equal(seen.at(-1)[1], 1);
  assert.equal(r.active(), true);
  assert.deepEqual(JSON.parse(r.info()), { engine: "lfm3", model: DEFAULT_ID, tools: true });

  let out = "";
  const res = await r.generate(JSON.stringify([{ role: "user", content: "hi" }]), (t) => (out += t), "");
  assert.equal(out, "hi");
  assert.equal(res.tokens, 2);
  assert.equal(res.toolCalls, undefined, "plain chat has no agent fields");
  assert.equal(res.text, "hi");
  assert.equal(JSON.parse(r.context()).budget, PROMPT_BUDGET);

  r.interrupt();
  assert.equal(f.aborted, 1);
  r.release();
  assert.equal(f.unloads, 1);
  assert.equal(r.active(), false);
});

test("route: agent calls send tools and return text, toolCalls, finish", async () => {
  const call = { id: "call_1", name: "web_search", arguments: { query: "x" } };
  const f = fakeLfm3({ reply: { text: "", stop: "eos", tokens: 9, toolCalls: [call] } });
  const r = createLfm3Route({ lfm3: () => f });
  await r.load(JSON.stringify({ engine: "lfm3" }));
  const tools = [{ name: "web_search", description: "d", parameters: { type: "object" } }];
  const res = await r.generate(JSON.stringify([{ role: "system", content: "s" }, { role: "user", content: "q" }]), null, JSON.stringify({ tools }));
  assert.deepEqual(f.gens[0].opts.tools, tools);
  assert.equal(f.gens[0].messages[0].role, "system", "the loop's system prompt goes through");
  assert.deepEqual(res.toolCalls, [call]);
  assert.equal(res.finish, "stop");
});

test("route: an aborted reply resolves (agent: finish abort); other errors reject; a failed load leaves nothing active", async () => {
  const f = fakeLfm3({ reply: { text: "pa", throws: "aborted" } });
  const r = createLfm3Route({ lfm3: () => f });
  await r.load(JSON.stringify({ engine: "lfm3" }));
  const plain = await r.generate(JSON.stringify([{ role: "user", content: "x" }]), null, "");
  assert.equal(plain.tokens, 2);
  const agent = await r.generate(JSON.stringify([{ role: "user", content: "x" }]), null, JSON.stringify({ tools: [] }));
  assert.equal(agent.finish, "abort");

  const g = fakeLfm3({ reply: { throws: "Prompt plus reply is over the context" } });
  const r2 = createLfm3Route({ lfm3: () => g });
  await r2.load(JSON.stringify({ engine: "lfm3" }));
  await assert.rejects(r2.generate("[]", null, ""), /over the context/);

  const h = fakeLfm3({ failLoad: "This browser has no WebGPU." });
  const r3 = createLfm3Route({ lfm3: () => h });
  await assert.rejects(r3.load(JSON.stringify({ engine: "lfm3" })), /no WebGPU/);
  assert.equal(r3.active(), false);
});

test("route: generations run one at a time", async () => {
  const f = fakeLfm3();
  let open;
  f.hold = new Promise((x) => (open = x));
  const r = createLfm3Route({ lfm3: () => f });
  await r.load(JSON.stringify({ engine: "lfm3" }));
  const a = r.generate("[]", null, "");
  const b = r.generate("[]", null, "");
  await new Promise((x) => setTimeout(x, 5));
  assert.equal(f.gens.length, 1, "the second waits for the first");
  open();
  await Promise.all([a, b]);
  assert.equal(f.gens.length, 2);
});

test("route: switching LFM3 size unloads the other one first; no bridge on the page is a clear error", async () => {
  const f = fakeLfm3();
  const r = createLfm3Route({ lfm3: () => f });
  await r.load(JSON.stringify({ engine: "lfm3", modelId: DEFAULT_ID }));
  await r.load(JSON.stringify({ engine: "lfm3", modelId: LARGE_ID }));
  assert.equal(f.unloads, 1);
  assert.equal(JSON.parse(r.info()).model, LARGE_ID);
  const none = createLfm3Route({ lfm3: () => undefined });
  await assert.rejects(none.load(JSON.stringify({ engine: "lfm3" })), /lfm3_bridge\.js did not load/);
  assert.equal(none.active(), false);
});

test("voice hook: available only when the page bridge has enableVoice (lane L4)", () => {
  const f = fakeLfm3();
  assert.equal(createLfm3Route({ lfm3: () => f }).voiceAvailable(), false);
  f.enableVoice = async () => {};
  assert.equal(createLfm3Route({ lfm3: () => f }).voiceAvailable(), true);
});

test("route: a chat turn while the helper is speaking stops the speech and retries", async () => {
  const f = fakeLfm3();
  let busyFor = 2;
  const real = f.generate;
  f.generate = async (m, o) => {
    if (busyFor-- > 0) throw new Error("Already generating.");
    return real(m, o);
  };
  const r = createLfm3Route({ lfm3: () => f, sleep: async () => {} });
  await r.load(JSON.stringify({ engine: "lfm3" }));
  let out = "";
  await r.generate(JSON.stringify([{ role: "user", content: "x" }]), (t) => (out += t), "");
  assert.equal(out, "hi");
  assert.equal(f.aborted, 1, "the speech was stopped once");

  const g = fakeLfm3();
  g.generate = async () => {
    throw new Error("Already generating.");
  };
  const r2 = createLfm3Route({ lfm3: () => g, sleep: async () => {} });
  await r2.load(JSON.stringify({ engine: "lfm3" }));
  await assert.rejects(r2.generate("[]", null, ""), /Already generating/, "gives up after a while");
});

test("route: queue() counts the running and waiting replies, and refuses past the capacity", async () => {
  const f = fakeLfm3();
  let open;
  f.hold = new Promise((x) => (open = x));
  const r = createLfm3Route({ lfm3: () => f, capacity: 2 });
  await r.load(JSON.stringify({ engine: "lfm3" }));
  assert.deepEqual(r.queue(), { running: null, waiting: 0, capacity: 2, inFlight: 0 });
  const a = r.generate("[]", null, "");
  const b = r.generate("[]", null, "");
  const q = r.queue();
  assert.equal(q.inFlight, 2);
  assert.equal(q.waiting, 1);
  assert.match(q.running, /^lfm3-/);
  await assert.rejects(r.generate("[]", null, ""), /generation queue full/);
  open();
  await Promise.all([a, b]);
  assert.equal(r.queue().inFlight, 0);
});
