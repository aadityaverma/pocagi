// The LFM3 voice opt-in and its download progress (src/lfm3/voice_status.js, and prepareVoice/voiceStatus in
// src/lfm3/bridge.js against a fake worker). No GPU, no network.
import test from "node:test";
import assert from "node:assert/strict";
import { createVoiceStatus, isBenign } from "../src/lfm3/voice_status.js";

test("status: off -> waiting -> downloading with bytes -> ready", () => {
  const v = createVoiceStatus();
  assert.equal(v.snapshot().state, "off");
  v.optIn();
  assert.equal(v.snapshot().state, "waiting");
  v.started();
  v.progress({ loaded: 100e6, total: 515e6 });
  assert.deepEqual(v.snapshot(), { state: "downloading", loaded: 100e6, total: 515e6, error: "" });
  v.done();
  assert.equal(v.snapshot().state, "ready");
  assert.equal(v.snapshot().loaded, 515e6);
  v.progress({ loaded: 1, total: 515e6 });
  assert.equal(v.snapshot().state, "ready", "reading from cache later does not go back to downloading");
});

test("status: a real failure is an error with a reason; stops, busy and no-opt-in are not; opting in again retries", () => {
  const v = createVoiceStatus();
  v.optIn();
  v.fail(new Error("aborted"));
  v.fail(Object.assign(new Error("not switched on"), { code: "voice-off" }));
  v.fail(new Error("Already generating."));
  assert.equal(v.failed(), false);
  v.fail(new Error("Could not download onnx/codec.onnx_data: HTTP 503"));
  assert.equal(v.failed(), true);
  assert.match(v.snapshot().error, /HTTP 503/);
  v.optIn();
  assert.equal(v.snapshot().state, "waiting");
  assert.equal(v.snapshot().error, "");
  assert.equal(isBenign(new Error("Model unloaded")), true);
});

test("status: unloading during a download goes back to waiting", () => {
  const v = createVoiceStatus();
  v.optIn();
  v.progress({ loaded: 5, total: 10 });
  v.unloaded();
  assert.equal(v.snapshot().state, "waiting");
});

// ---- bridge.js with a fake worker ----
const posted = [];
let workerRef = null;
class FakeWorker {
  constructor() {
    workerRef = this;
  }
  postMessage(m) {
    posted.push(m);
    if (m.type === "load") setTimeout(() => this.onmessage({ data: { type: "ready", cached: true, loadMs: 1 } }), 0);
  }
  terminate() {}
}
globalThis.Worker = FakeWorker;
globalThis.location ??= { href: "http://localhost/index.html" };
globalThis.document ??= {};
await import("../src/lfm3/bridge.js");
const lfm3 = globalThis.pocagiLfm3;
const say = (m) => workerRef.onmessage({ data: m });
const status = () => JSON.parse(lfm3.voiceStatus());
const tick = () => new Promise((r) => setTimeout(r, 5));

test("bridge: prepareVoice before the model loads waits, then downloads with progress once it is ready", async () => {
  assert.equal(status().state, "off");
  assert.equal(lfm3.voiceEnabled(), false);
  lfm3.prepareVoice();
  assert.equal(lfm3.voiceEnabled(), true, "pressing the button is the opt-in");
  assert.equal(status().state, "waiting");
  assert.equal(posted.length, 0, "nothing downloads without a model");

  await lfm3.load({ model: "lfm3-omni-2b-q4f16s" });
  const prep = posted.find((m) => m.type === "prepareVoice");
  assert.ok(prep, "the download started right after the load");
  say({ type: "speech-progress", id: prep.id, loaded: 200e6, total: 515e6, file: "onnx/x" });
  assert.deepEqual(status(), { state: "downloading", loaded: 200e6, total: 515e6, error: "" });
  say({ type: "voicePrepared", id: prep.id });
  await tick();
  assert.equal(status().state, "ready");
  assert.equal(lfm3.voiceFailed(), false);
});

test("bridge: a failed download is an error the helper sees (voiceFailed), and pressing again retries", async () => {
  lfm3.prepareVoice(); // state is ready: no new download
  assert.equal(posted.filter((m) => m.type === "prepareVoice").length, 1);

  // A speak that fails for real (say, the speech graphs would not load) marks the voice failed.
  const p = lfm3.speak("hello", { onPcm: () => {} });
  const sp = posted.at(-1);
  assert.equal(sp.type, "speak");
  assert.equal(sp.allowDownload, true);
  say({ type: "error", id: sp.id, message: "codec_decoder returned [1,2]" });
  await assert.rejects(p, /codec_decoder/);
  assert.equal(lfm3.voiceFailed(), true);
  assert.equal(status().state, "error");

  lfm3.prepareVoice();
  const again = posted.filter((m) => m.type === "prepareVoice");
  assert.equal(again.length, 2, "the retry downloads (or re-reads) again");
  say({ type: "voicePrepared", id: again.at(-1).id });
  await tick();
  assert.equal(status().state, "ready");
});

test("bridge: a speak that downloads (no prepare) reports its progress to the status and the caller", async () => {
  const seen = [];
  const p = lfm3.speak("hi", { onPcm: () => {}, onProgress: (m) => seen.push(m.loaded) });
  const sp = posted.at(-1);
  say({ type: "speech-progress", id: sp.id, loaded: 7, total: 10 });
  assert.deepEqual(seen, [7]);
  say({ type: "done", id: sp.id, frames: 1 });
  await p;
  assert.equal(status().state, "ready");
});
