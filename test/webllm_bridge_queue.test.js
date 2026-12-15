import test from "node:test";
import assert from "node:assert/strict";
import {
  generate,
  queueInfo,
  queueLoad,
} from "../src/webllm_bridge.js";

// A fake worker that answers one generate at a time and echoes the request key,
// so the test exercises the bridge's attribution without a browser or model.
class FakeWorker {
  constructor() {
    this.posted = [];
    this._onmessage = null;
    globalThis.__fakeWorker = this;
  }

  set onmessage(fn) {
    this._onmessage = fn;
  }

  get onmessage() {
    return this._onmessage;
  }

  postMessage(message) {
    this.posted.push(message);
    if (message.type === "generate") {
      const req = message.req;
      setTimeout(() => {
        if (globalThis.__fail === req) {
          this._onmessage({ data: { type: "error", req, data: "boom" } });
          return;
        }
        this._onmessage({ data: { type: "token", req, data: `<${req}:` } });
        this._onmessage({ data: { type: "token", req, data: ">" } });
        this._onmessage({
          data: { type: "finished", req, data: { elapsedMs: 1, tokens: 2, context: null } },
        });
      }, 0);
    }
  }

  terminate() {}
}

globalThis.Worker = FakeWorker;

test("concurrent generations are attributed to their own request", async () => {
  const seen = {};
  for (const id of ["a", "b", "c", "d"]) {
    seen[id] = [];
    // Fire all four; the bridge must run one and queue three.
    void generate(JSON.stringify([{ role: "user", content: id }]), (token) => seen[id].push(token), undefined, id);
  }

  // While one is running, three are waiting; the fifth is refused.
  const info = queueInfo();
  assert.equal(info.capacity, 4);
  assert.equal(info.inFlight, 4);
  assert.equal(info.waiting, 3);
  assert.ok(info.running);

  await assert.rejects(
    generate(JSON.stringify([{ role: "user", content: "e" }]), () => {}, undefined, "e"),
    /queue full/,
  );

  await new Promise((resolve) => setTimeout(resolve, 50));

  for (const id of ["a", "b", "c", "d"]) {
    assert.deepEqual(seen[id], [`<${id}:`, ">"], `request ${id} must receive only its own tokens`);
  }
  assert.equal(queueInfo().inFlight, 0);
  assert.equal(queueLoad(), 0);
});

test("a failed request does not stall the queue", async () => {
  globalThis.__fail = "bad";
  await assert.rejects(
    generate(JSON.stringify([{ role: "user", content: "bad" }]), () => {}, undefined, "bad"),
    /boom/,
  );
  globalThis.__fail = null;

  const ok = [];
  const done = generate(JSON.stringify([{ role: "user", content: "after" }]), (t) => ok.push(t), undefined, "after");
  await done;
  assert.deepEqual(ok, ["<after:", ">"]);
  assert.equal(queueInfo().inFlight, 0);
});