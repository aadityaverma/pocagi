import { test } from "node:test";
import assert from "node:assert/strict";
import { install, classifyUrl, byteSize } from "../src/privacy_meter.js";

const tick = () => new Promise((r) => setTimeout(r, 0));

function fakeScope() {
  class WS { constructor(u) { this.url = u; this.l = {}; WS.last = this; }
    send(d) { this.sent = d; return "ws-ret"; }
    addEventListener(t, f) { (this.l[t] ||= []).push(f); }
    emit(t, e) { (this.l[t] || []).forEach((f) => f(e)); } }
  class DC { send(d) { this.got = d; return this; } }
  class XHR { open(m, u) { this.u = u; this.l = {}; return "o"; } send(b) { this.b = b; return "xs"; }
    addEventListener(t, f) { this.l[t] = f; } }
  class PC { constructor() { this.l = {}; PC.last = this; }
    addEventListener(t, f) { this.l[t] = f; }
    createDataChannel() { const c = Object.assign(new DC(), { ls: [], addEventListener(t, f) { this.ls.push(f); } }); return c; } }
  return {
    location: { href: "https://pocagi.com/", origin: "https://pocagi.com" },
    fetch: async function (i, init) { return { headers: new Headers({ "content-length": "100" }), self: this }; },
    XMLHttpRequest: XHR, WebSocket: WS, RTCDataChannel: DC, RTCPeerConnection: PC,
    navigator: { sendBeacon(u, d) { return true; } },
  };
}

test("classifyUrl", () => {
  const p = "https://pocagi.com/";
  assert.equal(classifyUrl("https://huggingface.co/x/resolve/main/a.bin", p), "model");
  assert.equal(classifyUrl("/params_shard_3.bin", p), "model");
  assert.equal(classifyUrl("/egui_demo_app.js", p), "app");
  assert.equal(classifyUrl("https://example.com/x", p), "other");
});

test("byteSize", () => {
  assert.equal(byteSize("héllo"), 6);
  assert.equal(byteSize(new Uint8Array(5)), 5);
  assert.equal(byteSize(new Blob(["abc"])), 3);
  assert.equal(byteSize(null), 0);
});

test("fetch passes through and counts", async () => {
  const s = fakeScope(); const m = install(s);
  const r = await s.fetch("/a", { method: "POST", body: "12345" });
  assert.equal(r.headers.get("content-length"), "100");
  await tick();
  assert.deepEqual(m.snapshot().app, { sent: 5, received: 100 });
  const orig = s.fetch;
  const thisObj = {};
  assert.equal((await orig.call(thisObj, "/b")).self, thisObj);
});

test("fetch errors propagate unchanged", async () => {
  const s = fakeScope(); const err = new Error("boom");
  s.fetch = async () => { throw err; };
  install(s);
  await assert.rejects(s.fetch("/x"), (e) => e === err);
});

test("websocket send/receive, return values and instanceof", () => {
  const s = fakeScope(); const Orig = s.WebSocket; const m = install(s);
  const ws = new s.WebSocket("wss://relay");
  assert.ok(ws instanceof Orig);
  assert.equal(ws.send("abcd"), "ws-ret");
  ws.emit("message", { data: "xy" });
  assert.deepEqual(m.snapshot().peers, { sent: 4, received: 2 });
});

test("datachannel + peer connection counting", () => {
  const s = fakeScope(); const m = install(s);
  const dc = new s.RTCDataChannel();
  assert.equal(dc.send(new ArrayBuffer(8)), dc);
  const pc = new s.RTCPeerConnection();
  const ch = pc.createDataChannel("x");
  ch.ls[0]({ data: new Uint8Array(3) });
  const inc = new s.RTCDataChannel(); inc.addEventListener = (t, f) => { inc.f = f; };
  pc.l.datachannel({ channel: inc }); inc.f({ data: "zz" });
  assert.deepEqual(m.snapshot().peers, { sent: 8, received: 5 });
});

test("xhr and beacon", () => {
  const s = fakeScope(); const m = install(s);
  const x = new s.XMLHttpRequest();
  assert.equal(x.open("POST", "https://example.com/t"), "o");
  assert.equal(x.send("abc"), "xs");
  x.l.loadend({ loaded: 50 });
  assert.equal(s.navigator.sendBeacon("/log", "hey"), true);
  const snap = m.snapshot();
  assert.deepEqual(snap.other, { sent: 3, received: 50 });
  assert.equal(snap.app.sent, 3);
});

test("mark, files starts at 0, reset, subscribe", async () => {
  const s = fakeScope(); const m = install(s);
  assert.equal(m.snapshot().files.sent, 0);
  const seen = []; const un = m.subscribe((x) => seen.push(x.files.sent));
  m.mark("files", 7); m.mark("files", 3); m.mark("bogus", 9); m.mark("files", NaN);
  await tick();
  assert.deepEqual(seen, [10]);
  un(); m.reset();
  assert.equal(m.snapshot().files.sent, 0);
});

test("counting failures are swallowed", async () => {
  const s = fakeScope(); install(s);
  const bad = { get byteLength() { throw new Error("x"); } };
  assert.equal(new s.WebSocket("w").send(bad), "ws-ret");
  assert.equal(s.fetch(bad, { body: bad }) instanceof Promise, true);
});

test("install is idempotent", () => {
  const s = fakeScope(); const a = install(s);
  assert.equal(install(s), a);
});
