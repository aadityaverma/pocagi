import test from "node:test";
import assert from "node:assert/strict";

// Scripted fake workers: each instance records messages; tests drive its replies.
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
    if (m.type === "init") this.auto?.(m);
    if (m.type === "generate") {
      setTimeout(() => {
        this.onmessage({ data: { type: "token", req: m.req, data: `${this.name}:` } });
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
const bridge = await import("../src/webllm_bridge.js");
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const cfg = (id) => JSON.stringify({ mlcModelId: id });

async function loadFirst() {
  workers.length = 0;
  const p = bridge.initModel(cfg("A"), null);
  const w = workers[0];
  w.name = "A";
  w.say("ready", { engine: "webllm", model: "A" });
  await p;
  return w;
}
const ask = async (tag) => {
  let out = "";
  await bridge.generate(JSON.stringify([{ role: "user", content: tag }]), (t) => (out += t));
  return out;
};

test("coexist: old model answers during the download; swap happens at ready", async () => {
  const a = await loadFirst();
  const seen = [];
  const sw = bridge.switchModel(cfg("B"), (t, f) => seen.push([t, f]), JSON.stringify({ currentMB: 376, nextMB: 1630 }));
  const b = workers[1];
  b.name = "B";
  assert.ok(b.posted.some((m) => m.type === "init"), "staging worker got the init");
  b.say("progress", { text: "Fetching param cache[1/4]", progress: 0.25 });
  assert.equal(await ask("x"), "A:", "the old model still answers while the new one downloads");
  b.say("progress", { text: "Compiling output grammar", progress: 0.99 });
  assert.deepEqual(seen.map((s) => s[0]).slice(0, 1), ["Downloading weights (25%)"]);
  assert.equal(seen.at(-1)[0], "Compiling UI grammar (~10 s)");
  assert.equal(a.terminated, false);
  b.say("ready", { engine: "webllm", model: "B" });
  await sw;
  assert.equal(a.terminated, true);
  assert.equal(JSON.parse(bridge.loadedModel()).model, "B");
  assert.equal(await ask("y"), "B:");
});

test("failure while staging keeps the old model and says why", async () => {
  const a = await loadFirst();
  const sw = bridge.switchModel(cfg("C"), null, JSON.stringify({ currentMB: 376, nextMB: 1630 }));
  const c = workers.at(-1);
  c.say("error", "NetworkError: fetch failed");
  await assert.rejects(sw, /NetworkError: fetch failed.*previous model is still loaded/);
  assert.equal(c.terminated, true);
  assert.equal(a.terminated, false);
  assert.equal(JSON.parse(bridge.loadedModel()).model, "A");
  a.name = "A";
  assert.equal(await ask("z"), "A:");
});

test("swap mode: old model released at the load step, chat waits, failure reloads the old one", async () => {
  const a = await loadFirst();
  // 376 + 4000 MB does not fit in 40% of 8 GB => swap.
  const sw = bridge.switchModel(cfg("D"), null, JSON.stringify({ currentMB: 376, nextMB: 4000 }));
  const d = workers.at(-1);
  d.say("progress", { text: "Fetching param cache[1/4]", progress: 0.5 });
  assert.equal(a.terminated, false, "still usable during download");
  d.say("progress", { text: "Loading model from cache[1/4]", progress: 0.1 });
  assert.equal(a.terminated, true, "released when loading into the GPU starts");
  const waiting = ask("q"); // must wait behind the gate
  await tick();
  assert.equal(workers.length, 2, "no stray worker was started for the waiting request");
  // Restore path: the failure makes the bridge init the old config on a fresh worker.
  FakeWorker.prototype.auto = undefined;
  const origPush = workers.push.bind(workers);
  workers.push = (w) => {
    w.name = "A2";
    w.auto = () => setTimeout(() => w.say("ready", { engine: "webllm", model: "A" }), 0);
    return origPush(w);
  };
  d.say("error", "GPUOutOfMemory");
  await assert.rejects(sw, /GPUOutOfMemory.*previous model was reloaded/);
  assert.equal(await waiting, "A2:", "the waiting request is served by the restored model");
});

test("a second switch while one is running is refused", async () => {
  await loadFirst();
  const first = bridge.switchModel(cfg("E"), null, JSON.stringify({ currentMB: 1, nextMB: 1 }));
  await assert.rejects(bridge.switchModel(cfg("F"), null), /already running/);
  workers.at(-1).say("error", "x");
  await assert.rejects(first);
});
