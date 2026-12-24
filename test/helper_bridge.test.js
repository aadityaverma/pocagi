// B5: globalThis.pocagiHelper, the page side of the egui helper (src/helper_bridge.js), with fakes.
import test from "node:test";
import assert from "node:assert/strict";
import { createHelperBridge, pickLocalVoice, STT_CONSENT_KEY } from "../src/helper_bridge.js";

class FakeQueue {
  static last = null;
  constructor(cb) {
    this.cb = cb;
    this.spoken = [];
    this.stops = 0;
    FakeQueue.last = this;
  }
  speakFallback(text, opts) {
    this.spoken.push({ text, voice: opts?.voice ?? null });
  }
  enqueuePcm() {}
  markStreamEnd() {}
  stop() {
    this.stops++;
    this.cb.onRms(0);
  }
}

class FakeRec {
  static last = null;
  constructor() {
    FakeRec.last = this;
    this.started = false;
  }
  start() {
    this.started = true;
  }
  stop() {
    this.onend?.();
  }
}

const memStorage = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};
const drain = (h) => JSON.parse(h.poll());
const mk = (o = {}) => createHelperBridge({ Queue: FakeQueue, Recognition: FakeRec, storage: memStorage(), lang: "en-IN", ...o });

test("speak uses a local voice when there is one, and reports done once from the queue", () => {
  const voices = [{ name: "net", lang: "en-IN", localService: false }, { name: "here", lang: "en-US", localService: true }];
  const h = mk({ speech: { getVoices: () => voices } });
  assert.equal(h.speak("  Hello there  "), true);
  assert.deepEqual(FakeQueue.last.spoken, [{ text: "Hello there", voice: voices[1] }]);
  assert.equal(drain(h).speaking, true);
  FakeQueue.last.cb.onRms(0.6);
  assert.equal(drain(h).rms, 0.6);
  FakeQueue.last.cb.onDone();
  const s = drain(h);
  assert.deepEqual(s.events, [{ t: "done" }]);
  assert.equal(s.speaking, false);
  assert.equal(s.rms, 0);
  assert.equal(h.speak("   "), false, "nothing to say");
});

test("pickLocalVoice prefers the page language and never picks a network voice", () => {
  const v = [
    { lang: "en-IN", localService: false },
    { lang: "hi-IN", localService: true },
    { lang: "en-GB", localService: true },
  ];
  assert.equal(pickLocalVoice(v, "en-IN"), v[2]);
  assert.equal(pickLocalVoice(v, "hi-IN"), v[1]);
  assert.equal(pickLocalVoice([{ lang: "en", localService: false }], "en"), null);
  assert.equal(pickLocalVoice(undefined, "en"), null);
});

test("stop is a barge-in: no done event, rms back to 0", () => {
  const h = mk();
  h.speak("long answer");
  h.stop();
  const s = drain(h);
  assert.equal(FakeQueue.last.stops, 1);
  assert.deepEqual(s.events, []);
  assert.equal(s.speaking, false);
  assert.equal(s.rms, 0);
});

test("listening needs voice input switched on, and stops when it is switched off", () => {
  const h = mk();
  assert.equal(h.sttSupported(), true);
  assert.equal(h.listen(), false);
  assert.deepEqual(drain(h).events, [{ t: "stt_error", code: "no-consent" }]);
  assert.equal(h.setSttConsent(true), true);
  assert.equal(h.listen(), true);
  assert.equal(FakeRec.last.started, true);
  assert.equal(FakeRec.last.continuous, false, "one utterance: push-to-talk, never always-on");
  assert.equal(drain(h).listening, true);
  assert.equal(h.setSttConsent(false), false);
  const s = drain(h);
  assert.equal(s.listening, false);
  assert.deepEqual(s.events, [{ t: "transcript", text: "" }]);
});

test("a transcript arrives once; silence gives an empty transcript; errors are typed", () => {
  const storage = memStorage();
  storage.setItem(STT_CONSENT_KEY, "1");
  const h = mk({ storage });
  h.listen();
  FakeRec.last.onresult({ results: [[{ transcript: "where is send" }]] });
  FakeRec.last.onend();
  assert.deepEqual(drain(h).events, [{ t: "transcript", text: "where is send" }]);
  h.listen();
  FakeRec.last.onend();
  assert.deepEqual(drain(h).events, [{ t: "transcript", text: "" }]);
  h.listen();
  FakeRec.last.onerror({ error: "not-allowed" });
  FakeRec.last.onend();
  assert.deepEqual(drain(h).events, [{ t: "stt_error", code: "not-allowed" }]);
});

test("an old recognition that ends late is ignored", () => {
  const storage = memStorage();
  storage.setItem(STT_CONSENT_KEY, "1");
  const h = mk({ storage });
  h.listen();
  const first = FakeRec.last;
  first.onend = first.onend; // keep the handler
  const oldEnd = first.onend;
  h.listen(); // stops the first: its onend ran inside stop()
  drain(h);
  first.onresult?.({ results: [[{ transcript: "stale" }]] });
  oldEnd();
  assert.deepEqual(drain(h).events, []);
  assert.equal(drain(h).listening, true);
});

test("without speech recognition, listen says unsupported", () => {
  const h = mk({ Recognition: undefined });
  assert.equal(h.sttSupported(), false);
  assert.equal(h.listen(), false);
  assert.deepEqual(drain(h).events, [{ t: "stt_error", code: "unsupported" }]);
});

test("a click step waits for egui's outcome; highlight resolves at once; bad steps are refused", async () => {
  const h = mk();
  assert.equal(await h.guide({ target: "model_picker", op: "highlight", say: "Here" }), "shown");
  const click = h.guide({ target: "send", op: "click" });
  const ev = drain(h).events;
  assert.deepEqual(ev[0], { t: "guide", id: 1, target: "model_picker", op: "highlight", say: "Here" });
  assert.deepEqual(ev[1], { t: "guide", id: 2, target: "send", op: "click", say: null });
  let settled = false;
  click.then(() => (settled = true));
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(settled, false, "nothing resolves a click but egui");
  assert.equal(h.clickResult(2, "clicked"), true);
  assert.equal(await click, "clicked");
  assert.equal(h.clickResult(2, "clicked"), false, "once only");
  assert.equal(await h.guide({ target: "Send Button!", op: "click" }), "invalid");
  assert.equal(await h.guide({ target: "send", op: "type" }), "invalid");
  assert.deepEqual(drain(h).events, []);
});

test("agent tools: the click tool reports a refusal as not clicked", async () => {
  const h = mk();
  const { onHighlight, onClick } = h.agentTools();
  assert.equal(await onHighlight({ target: "send" }), "shown");
  const p = onClick({ target: "send", say: "Press send?" });
  const ev = drain(h).events.find((e) => e.op === "click");
  h.clickResult(ev.id, "cancelled");
  assert.equal(await p, "not clicked: the user did not approve");
  const g = onClick({ target: "send" });
  h.clickResult(drain(h).events[0].id, "gone");
  assert.match(await g, /no longer on screen/);
  assert.match(await onClick({ target: "??" }), /unknown element/);
});

test("targets are filtered to safe ids, and the event queue is capped", () => {
  const h = mk();
  h.setTargets(JSON.stringify([{ id: "send", label: "Send" }, { id: "<script>" }, { id: "talk" }]));
  assert.deepEqual(h.targets(), [{ id: "send", label: "Send" }, { id: "talk", label: "talk" }]);
  h.setTargets("not json");
  assert.deepEqual(h.targets(), []);
  for (let i = 0; i < 100; i++) h.guide({ target: "send", op: "highlight" });
  assert.equal(drain(h).events.length, 64);
});
