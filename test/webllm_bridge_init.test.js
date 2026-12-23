// A model load that cannot finish must reject initModel (the Rust side awaits it; a promise that never
// settles leaves LLM Chat on its last progress line, "done", with Send disabled). Every case here hung on
// the old bridge. Case list from the pocagi chat-fix session; redone on the staging-worker switch code.
import test from "node:test";
import assert from "node:assert/strict";

const workers = [];
class FakeWorker {
  constructor() {
    this.posted = [];
    this.terminated = false;
    this.onmessage = null;
    this.onerror = null;
    this.onmessageerror = null;
    workers.push(this);
  }
  postMessage(m) {
    this.posted.push(m);
    if (m.type === "generate") {
      setTimeout(() => {
        this.onmessage?.({ data: { type: "token", req: m.req, data: `${this.name}:` } });
        this.onmessage?.({ data: { type: "finished", req: m.req, data: { elapsedMs: 1, tokens: 1, context: null } } });
      }, 0);
    }
  }
  say(type, data, req = null) {
    this.onmessage({ data: { type, data, req } });
  }
  terminate() {
    this.terminated = true;
  }
}
globalThis.Worker = FakeWorker;
Object.defineProperty(globalThis, "navigator", { value: { deviceMemory: 8 }, configurable: true });
const bridge = await import("../src/webllm_bridge.js");
const cfg = (id) => JSON.stringify({ mlcModelId: id });
const ask = async () => {
  let out = "";
  await bridge.generate(JSON.stringify([{ role: "user", content: "q" }]), (t) => (out += t));
  return out;
};
/** Fail the test fast instead of hanging until node's timeout. */
const settles = (p, ms = 500) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("still pending: the load never settled")), ms))]);

async function reset() {
  await bridge.unloadModel();
  workers.length = 0;
}

async function load(name) {
  const p = bridge.initModel(cfg(name), null);
  const w = workers.at(-1);
  w.name = name;
  w.say("ready", { engine: "webllm", model: name });
  await settles(p);
  return w;
}

test("a load error from the worker rejects the load; the next load uses a fresh worker", async () => {
  await reset();
  const progress = [];
  const p = bridge.initModel(cfg("A"), (t) => progress.push(t));
  const a = workers.at(-1);
  a.say("progress", { text: "Fetching param cache[4/4]: done", progress: 1 });
  a.say("error", "Error: WebGPU device lost");
  await assert.rejects(settles(p), /WebGPU device lost/);
  a.say("progress", { text: "late", progress: 1 });
  assert.deepEqual(progress, ["Fetching param cache[4/4]: done"], "no progress reaches the caller after the failure");

  const b = await load("B");
  assert.notEqual(b, a, "a fresh worker after a failed load");
  assert.equal(a.terminated, true);
  assert.equal(await ask(), "B:");
});

test("a worker crash during the load rejects it (module error, bad message)", async () => {
  await reset();
  const p = bridge.initModel(cfg("A"), null);
  workers.at(-1).onerror({ message: "SyntaxError: bad import", filename: "webllm_worker.js", lineno: 3 });
  await assert.rejects(settles(p), /Worker error: SyntaxError: bad import at webllm_worker.js:3/);

  const q = bridge.initModel(cfg("B"), null);
  workers.at(-1).onmessageerror();
  await assert.rejects(settles(q), /could not be deserialized/);
  assert.equal(bridge.loadedModel(), "", "nothing is reported as loaded");
});

test("switching after a failed load loads the new model on a new worker", async () => {
  await reset();
  const p = bridge.initModel(cfg("A"), null);
  const a = workers.at(-1);
  a.say("error", "NetworkError: fetch failed");
  await assert.rejects(settles(p));
  const sw = bridge.switchModel(cfg("B"), null, JSON.stringify({ currentMB: 300, nextMB: 300 }));
  const b = workers.at(-1);
  assert.notEqual(b, a);
  b.name = "B";
  b.say("ready", { engine: "webllm", model: "B" });
  await settles(sw);
  assert.equal(JSON.parse(bridge.loadedModel()).model, "B");
  assert.equal(await ask(), "B:");
});

test("a new load while one is still running supersedes it; only the new one completes", async () => {
  await reset();
  const first = bridge.initModel(cfg("A"), null);
  const a = workers.at(-1);
  const second = bridge.initModel(cfg("B"), null);
  await assert.rejects(settles(first), /Superseded/);
  const b = workers.at(-1);
  assert.notEqual(b, a, "the cut-off load's worker is replaced");
  assert.equal(a.terminated, true);
  b.name = "B";
  b.say("ready", { engine: "webllm", model: "B" });
  await settles(second);
  assert.equal(JSON.parse(bridge.loadedModel()).model, "B");
});

test("unloading during a load rejects it", async () => {
  await reset();
  const p = bridge.initModel(cfg("A"), null);
  await bridge.unloadModel();
  await assert.rejects(settles(p), /Model unloaded/);
  assert.equal(bridge.loadedModel(), "");
});

test("a worker that crashes after loading is not reused, and switching then works", async () => {
  await reset();
  const a = await load("A");
  a.onerror({ message: "RangeError: out of memory" });
  const sw = bridge.switchModel(cfg("B"), null, JSON.stringify({ currentMB: 300, nextMB: 300 }));
  const b = workers.at(-1);
  assert.notEqual(b, a);
  b.name = "B";
  b.say("ready", { engine: "webllm", model: "B" });
  await settles(sw);
  assert.equal(await ask(), "B:");
});

test("swap mode: if the new model fails and the old one cannot be reloaded, the switch still answers", async () => {
  await reset();
  await load("A");
  const sw = bridge.switchModel(cfg("C"), null, JSON.stringify({ currentMB: 3000, nextMB: 6000 }));
  const c = workers.at(-1);
  c.say("progress", { text: "Loading model from cache[1/9]", progress: 0.5 }); // past the download: swap releases A
  c.say("error", "Error: out of GPU memory");
  await new Promise((r) => setTimeout(r, 5));
  const reload = workers.at(-1); // the bridge reloads A on a fresh worker
  assert.notEqual(reload, c);
  reload.say("error", "Error: out of GPU memory");
  await assert.rejects(settles(sw), /out of GPU memory.*could not be reloaded either/);
});
