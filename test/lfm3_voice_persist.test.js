// The "Use LFM3 voice" opt-in is remembered across reloads (localStorage), and only that: a stored opt-in turns the
// voice on and fetches its files once the model loads; disableVoice() forgets it. Fake worker and storage.
import test from "node:test";
import assert from "node:assert/strict";

const mem = new Map([["pocagi.lfm3.voice", "1"]]); // a previous page's press
globalThis.localStorage = {
  getItem: (k) => (mem.has(k) ? mem.get(k) : null),
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};
const posted = [];
let w = null;
globalThis.Worker = class {
  constructor() {
    w = this;
  }
  postMessage(m) {
    posted.push(m);
    if (m.type === "load") setTimeout(() => this.onmessage({ data: { type: "ready", cached: true, loadMs: 1 } }), 0);
  }
  terminate() {}
};
globalThis.location ??= { href: "http://localhost/index.html" };
globalThis.document ??= {};
const { VOICE_KEY } = await import("../src/lfm3/bridge.js");
const lfm3 = globalThis.pocagiLfm3;
const status = () => JSON.parse(lfm3.voiceStatus());
const tick = () => new Promise((r) => setTimeout(r, 5));

test("a remembered opt-in: the voice is on after a reload and its files come once the model loads", async () => {
  assert.equal(VOICE_KEY, "pocagi.lfm3.voice");
  assert.equal(lfm3.voiceEnabled(), true);
  assert.equal(status().state, "waiting");
  assert.equal(posted.length, 0, "nothing before the model loads");
  await lfm3.load({ model: "lfm3-omni-2b-q4f16s" });
  const prep = posted.find((m) => m.type === "prepareVoice");
  assert.ok(prep);
  w.onmessage({ data: { type: "voicePrepared", id: prep.id } });
  await tick();
  assert.equal(status().state, "ready");
});

test("disableVoice forgets the opt-in; pressing again stores it", async () => {
  lfm3.disableVoice();
  assert.equal(lfm3.voiceEnabled(), false);
  assert.equal(status().state, "off");
  assert.equal(mem.has(VOICE_KEY), false);
  lfm3.prepareVoice();
  assert.equal(mem.get(VOICE_KEY), "1");
  assert.equal(lfm3.voiceEnabled(), true);
});

test("turning it off during a download leaves it off when the download ends", async () => {
  lfm3.disableVoice();
  lfm3.prepareVoice();
  const prep = posted.filter((m) => m.type === "prepareVoice").at(-1);
  lfm3.disableVoice();
  w.onmessage({ data: { type: "voicePrepared", id: prep.id } });
  await tick();
  assert.equal(status().state, "off");
});
