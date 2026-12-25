// Phones and tablets use a light output grammar (the full one held a tablet at 99% for minutes); a
// computer gives up on the full one after GRAMMAR_LIMIT_MS and reloads with the light one.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { isHandheld, usesLightGrammar, GRAMMAR_LIMIT_MS } from "../src/ui/grammar_policy.js";

import { lightReplySchema } from "../src/ui/catalog.js";
import { prepareUiRequest } from "../src/ui/harness.js";

const pointer = (coarse) => () => ({ matches: coarse });
const nav = (userAgent, maxTouchPoints = 0, extra = {}) => ({ userAgent, maxTouchPoints, ...extra });

test("which devices are handheld", () => {
  const yes = [
    [nav("Mozilla/5.0 (Linux; Android 13; Lenovo TB-X606F) Chrome/140.0.0.0 Safari/537.36", 10)],
    [nav("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1", 5)],
    [nav("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Safari/605.1.15", 5)],
    [nav("Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0", 10), pointer(true)], // a tablet asking for desktop sites
  ];
  const no = [
    [nav("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/140.0.0.0", 0)],
    [nav("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/140.0.0.0", 10), pointer(true)],
    [nav("Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0", 10), pointer(false)], // a laptop with a touch screen
    [undefined],
  ];
  for (const [n, matchMedia] of yes) assert.equal(isHandheld({ nav: n, matchMedia }), true, n.userAgent);
  for (const [n, matchMedia] of no) assert.equal(isHandheld({ nav: n ?? {}, matchMedia }), false, n?.userAgent);
  assert.equal(usesLightGrammar({ search: "?grammar=full", nav: yes[0][0] }), false);
  assert.equal(usesLightGrammar({ search: "?grammar=light", nav: no[0][0] }), true);
});

const workers = [];
class FakeWorker {
  constructor() {
    this.posted = [];
    workers.push(this);
  }
  postMessage(m) {
    this.posted.push(m);
    if (m.type === "generate") queueMicrotask(() => this.onmessage({ data: { type: "finished", req: m.req, data: {} } }));
  }
  say(type, data) {
    this.onmessage({ data: { type, data } });
  }
  terminate() {
    this.terminated = true;
  }
  get cfg() {
    return JSON.parse(this.posted.find((m) => m.type === "init").data.config);
  }
}
globalThis.Worker = FakeWorker;
const device = nav("Mozilla/5.0 (Macintosh) Chrome/140.0.0.0", 0, { deviceMemory: 8 });
Object.defineProperty(globalThis, "navigator", { value: device, configurable: true });
const bridge = await import("../src/webllm_bridge.js");
const GRAMMAR = { text: "Compiling output grammar", progress: 0.99, stage: "full_grammar" };
const cfg = (id) => JSON.stringify({ mlcModelId: id });

test("a tablet loads with the light grammar, and another element set does not restart the model", async () => {
  device.userAgent = "Mozilla/5.0 (Linux; Android 13; Lenovo TB-X606F) Chrome/140.0.0.0";
  const p = bridge.initModel(cfg("A"), null);
  const w = workers.at(-1);
  assert.equal(w.cfg.lightGrammar, true);
  w.say("ready", { engine: "webllm", model: "A" });
  await p;
  const n = workers.length;
  await bridge.generate("[]", () => {}, JSON.stringify({ ui: "json", constrain: true, profile: "core" }));
  assert.equal(workers.length, n);
  await bridge.unloadModel();
  device.userAgent = "Mozilla/5.0 (Macintosh) Chrome/140.0.0.0";
});

test("a computer past the limit reloads with the light grammar, and the load still settles", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const lines = [];
    const p = bridge.initModel(cfg("A"), (t) => lines.push(t));
    const slow = workers.at(-1);
    assert.equal(slow.cfg.lightGrammar, undefined);
    slow.say("progress", GRAMMAR);
    mock.timers.tick(GRAMMAR_LIMIT_MS - 1);
    assert.equal(slow.terminated, undefined);
    mock.timers.tick(1);
    assert.equal(slow.terminated, true);
    const next = workers.at(-1);
    assert.notEqual(next, slow);
    assert.deepEqual([next.cfg.lightGrammar, next.cfg.mlcModelId], [true, "A"]);
    assert.match(lines.at(-1), /simpler rules/);
    next.say("ready", { engine: "webllm", model: "A" });
    await p;

    // ready in time: the timer is off
    const q = bridge.initModel(cfg("B"), null);
    const quick = workers.at(-1);
    quick.say("progress", GRAMMAR);
    quick.say("ready", { engine: "webllm", model: "B" });
    await q;
    const n = workers.length;
    mock.timers.tick(GRAMMAR_LIMIT_MS * 2);
    assert.equal(workers.length, n);

    // the same limit while switching models
    const s = bridge.switchModel(cfg("C"), null);
    const staged = workers.at(-1);
    staged.say("progress", GRAMMAR);
    mock.timers.tick(GRAMMAR_LIMIT_MS);
    assert.equal(staged.terminated, true);
    const again = workers.at(-1);
    assert.deepEqual([again.cfg.lightGrammar, again.cfg.mlcModelId], [true, "C"]);
    again.say("ready", { engine: "webllm", model: "C" });
    await s;
    assert.equal(JSON.parse(bridge.loadedModel()).model, "C");
  } finally {
    mock.timers.reset();
    await bridge.unloadModel();
  }
});

test("the light schema keeps the shape and the types, not the fields", () => {
  const s = lightReplySchema({ profile: "core" });
  assert.equal(s.prefixItems[0].properties.type.const, "text");
  assert.ok(s.items.properties.type.enum.includes("checklist"));
  assert.ok(!s.items.properties.type.enum.includes("table"), "table is not in Core");
  assert.ok(JSON.stringify(s).length < 1500);
  const eng = { capabilities: { constrained: true } };
  const { request } = prepareUiRequest(eng, [{ role: "user", content: "hi" }], { constraint: "light" });
  assert.deepEqual(JSON.parse(request.responseFormat.schema), lightReplySchema({ profile: "full" }));
});
