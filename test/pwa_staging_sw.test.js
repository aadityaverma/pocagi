// End-to-end through the real bundled src/pwa/sw.js, run in Node with a fake ServiceWorkerGlobalScope:
// install, message API over a MessagePort-like reply channel, fetch events, and the kill switch.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";
import { substitutePins } from "../scripts/release_manifest.mjs";
import { makeDisk, fakeCaches } from "./fixtures/release_store/fakes.js";
import { makeRelease, K, SCOPE, ORIGIN, OWN, NEW1, MIN } from "./fixtures/pwa/harness.js";

const keysFile = JSON.parse(readFileSync(new URL("./fixtures/release/keys.json", import.meta.url)));
const pinKeys = { keys: ["release_A", "rotation_A"].map((n) => ({ keyId: K[n].keyId, pk: K[n].pk, role: K[n].role })) };

function bundle(root) {
  const r = buildSync({ entryPoints: [new URL(`../src/pwa/${root}`, import.meta.url).pathname], bundle: true, format: "iife", write: false });
  return r.outputFiles[0].text;
}
const SW_SRC = bundle("sw.js");
const KILL_SRC = bundle("sw_kill.js");

function makeSelf({ origin }) {
  const handlers = {};
  const disk = makeDisk(100 * 1024 * 1024);
  const caches = Object.assign(fakeCaches(disk), {
    keys: async function () { return [...this._stores.keys()]; },
    delete: async function (n) { return this._stores.delete(n); },
  });
  const posted = [];
  const client = { type: "window", url: `${SCOPE}index.html`, postMessage: (m) => posted.push(m), navigate: (u) => (client.navigated = u) };
  const self = {
    location: { origin }, registration: { scope: SCOPE, unregister: async () => { self.unregistered = true; return true; } },
    clients: { matchAll: async () => [client], claim: async () => {} }, caches, indexedDB: undefined,
    navigator: { storage: { estimate: disk.estimate } },
    addEventListener: (t, f) => { (handlers[t] ||= []).push(f); },
    skipWaiting: () => { self.skipped = true; }, fetch: (...a) => self._fetch(...a), _fetch: async () => new Response("net", { status: 200 }),
  };
  const dispatch = async (type, ev = {}) => {
    const waits = [];
    let responded;
    const event = { ...ev, waitUntil: (p) => waits.push(p), respondWith: (p) => { responded = Promise.resolve(p); } };
    for (const h of handlers[type] || []) h(event);
    await Promise.all(waits);
    return { responded };
  };
  return { self, caches, dispatch, posted, client, handlers, disk };
}

// Constructed Responses have type "default"; the worker only trusts/caches "basic" (same-origin network) ones.
const basic = (r, url) => { Object.defineProperty(r, "type", { value: "basic" }); if (url) Object.defineProperty(r, "url", { value: url }); return r; };

function boot(src, env) {
  new Function("self", "caches", "fetch", src)(env.self, env.caches, (...a) => env.self.fetch(...a));
}
const stamp = (src, build = OWN) => substitutePins(src.split("__BUILD__").join(build), pinKeys, MIN);
const req = (path, o = {}) => ({ url: `${ORIGIN}/${path}`, method: "GET", mode: "no-cors", ...o });

async function message(env, msg, source) {
  const replies = [];
  await env.dispatch("message", { data: { v: 1, ...msg }, source: source ?? env.client, ports: [{ postMessage: (r) => replies.push(r) }] });
  return replies[0];
}

async function stampedWorker({ files } = {}) {
  const own = await makeRelease(OWN, { files: files?.(OWN) });
  const env = makeSelf({ origin: ORIGIN });
  const next = await makeRelease(NEW1, { files: files?.(NEW1) });
  const served = new Map([[OWN, own], [NEW1, next]]);
  env.self._fetch = async (url) => {
    const m = /release\/manifest-(\d{14})\.json/.exec(String(url.url || url));
    if (m && served.has(m[1])) return new Response(JSON.stringify(served.get(m[1]).manifest));
    return new Response("origin body", { status: 200, headers: { "content-type": "text/plain" } });
  };
  boot(stamp(SW_SRC), env);
  await env.dispatch("install");
  await env.dispatch("activate");
  return { env, own, next };
}

test("sw.js bundle: stamped worker installs (own manifest verified) and answers the message API", async () => {
  const { env, next } = await stampedWorker();
  assert.equal(env.self.skipped, true);
  const st = await message(env, { t: "status" });
  assert.equal(st.installedBuild, OWN);
  // a foreign sender gets no reply at all
  const none = await message(env, { t: "status" }, { type: "window", url: "https://evil.test/" });
  assert.equal(none, undefined);
  const b = await message(env, { t: "stage-begin", manifest: next.manifest });
  assert.equal(b.ok, true, JSON.stringify(b));
  assert.equal(b.need.length, next.chunks.size);
});

test("sw.js bundle: install fails when the own manifest does not verify", async () => {
  const env = makeSelf({ origin: ORIGIN });
  const bad = await makeRelease(OWN, { key: K.release_B });
  env.self._fetch = async () => new Response(JSON.stringify(bad.manifest));
  boot(stamp(SW_SRC), env);
  await assert.rejects(env.dispatch("install"), /own manifest: unknown-key/);
});

test("sw.js bundle: the worker never answers sw.js, sw_kill.js or the __pocagi stores", async () => {
  const { env } = await stampedWorker();
  for (const p of ["sw.js", `sw.js?v=${OWN}`, "sw_kill.js", `__pocagi/chunk/${"a".repeat(64)}`, `__pocagi/manifest/x`]) {
    for (const mode of ["no-cors", "navigate"]) {
      const { responded } = await env.dispatch("fetch", { request: req(p, { mode }) });
      assert.equal(responded, undefined, `${p} (${mode})`);
    }
  }
  const x = await env.dispatch("fetch", { request: { url: "https://huggingface.co/x.bin", method: "GET", mode: "cors" } });
  assert.equal(x.responded, undefined);
});

test("sw.js bundle: after stage, commit and switch, requests are answered from chunks with COOP/COEP/CORP and the signed type", async () => {
  const { env, next } = await stampedWorker();
  const b = await message(env, { t: "stage-begin", manifest: next.manifest });
  const store = (await import("../src/release/store.js")).createChunkStore({ caches: env.caches, scope: SCOPE, estimate: env.disk.estimate, mobile: false });
  for (const h of b.need) await store.put(h, next.chunks.get(h));
  const c = await message(env, { t: "stage-commit", build: NEW1, manifestHash: b.manifestHash });
  assert.equal(c.ok, true);
  assert.ok(env.posted.some((m) => m.t === "staged" && m.build === NEW1), "pages are told");
  assert.equal((await message(env, { t: "switch-build", build: NEW1 })).ok, true);

  const wasm = await (await env.dispatch("fetch", { request: req(`app_bg.wasm?v=${NEW1}`) })).responded;
  assert.equal(wasm.headers.get("content-type"), "application/wasm");
  assert.equal(wasm.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(wasm.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.equal(wasm.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(wasm.headers.get("x-pocagi-source"), "staged");
  assert.deepEqual(new Uint8Array(await wasm.arrayBuffer()), next.files.get("app_bg.wasm"));
  const nav = await (await env.dispatch("fetch", { request: req("", { mode: "navigate" }) })).responded;
  assert.equal(nav.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(await nav.text(), new TextDecoder().decode(next.files.get("index.html")));
  // sw.js is still not answered while a staged build is active
  assert.equal((await env.dispatch("fetch", { request: req("sw.js") })).responded, undefined);
  // the build_check probe (a fetch) still goes to the origin; a navigation carrying it does not skip verification
  assert.equal((await env.dispatch("fetch", { request: req("?build_check=1", { mode: "cors" }) })).responded, undefined);
  const probe = await (await env.dispatch("fetch", { request: req("?build_check=1", { mode: "navigate" }) })).responded;
  assert.equal(probe.headers.get("x-pocagi-source"), "staged");
});

test("sw.js bundle: D5 - an origin-served stamped asset that does not match the signed manifest gets a 502", async () => {
  const { env, own } = await stampedWorker();
  env.self._fetch = async () => basic(new Response("tampered body", { status: 200 }));
  const r = await (await env.dispatch("fetch", { request: req(`app.js?v=${OWN}`) })).responded;
  assert.equal(r.status, 502);
  assert.equal(r.headers.get("x-pocagi-verify"), "failed");
  assert.ok(env.posted.some((m) => m.t === "verify-failed" && m.path === "app.js"));
  const cache = await env.caches.open(`pocagi-shell-${OWN}`);
  assert.equal((await cache.keys()).length, 0, "nothing cached");
  // the right bytes pass and are cached
  env.self._fetch = async () => basic(new Response(own.files.get("app.js"), { status: 200 }));
  const ok = await (await env.dispatch("fetch", { request: req(`app.js?v=${OWN}`) })).responded;
  assert.equal(ok.status, 200);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal((await cache.keys()).length, 1, "verified asset cached");
});

test("sw.js bundle: D5 - a tampered navigation falls back to the cached shell, or 502 without one", async () => {
  const { env, own } = await stampedWorker();
  const html = (s) => new Response(s, { status: 200, headers: { "content-type": "text/html" } });
  const navReq = () => ({ url: `${SCOPE}`, method: "GET", mode: "navigate" });
  // Response.url is empty for constructed responses: give the fake a url through a subclass-free wrapper
  const withUrl = (r) => basic(r, `${SCOPE}index.html`);
  env.self._fetch = async () => withUrl(html("<script>evil</script> v=" + OWN));
  let r = await (await env.dispatch("fetch", { request: navReq() })).responded;
  assert.equal(r.status, 502);
  assert.equal(r.headers.get("x-pocagi-verify"), "failed");
  assert.ok(env.posted.some((m) => m.t === "verify-failed" && m.path === "index.html"));
  // a genuine index is served (and becomes the cached shell)
  env.self._fetch = async () => withUrl(html(new TextDecoder().decode(own.files.get("index.html"))));
  r = await (await env.dispatch("fetch", { request: navReq() })).responded;
  assert.equal(r.status, 200);
  assert.equal(await r.text(), new TextDecoder().decode(own.files.get("index.html")));
  // now a tampered one: the cached shell is served instead
  env.self._fetch = async () => withUrl(html("<script>evil</script> v=" + OWN));
  r = await (await env.dispatch("fetch", { request: navReq() })).responded;
  assert.equal(r.status, 200);
  assert.equal(await r.text(), new TextDecoder().decode(own.files.get("index.html")));
});

test("sw.js bundle: pay.html opens as itself, checked like index.html and never mixed with it", async () => {
  const enc = new TextEncoder(), dec = new TextDecoder(), type = "text/html; charset=utf-8";
  const files = (b) => ["index", "pay"].map((n) => ({ path: `${n}.html`, type, data: enc.encode(`<!doctype html>${n}<script src="app.js?v=${b}"></script>`) }));
  const { env, own, next } = await stampedWorker({ files });
  const manifests = env.self._fetch;
  let body = null; // null: offline
  env.self._fetch = async (r) => {
    if (/release\/manifest-/.test(String(r.url || r))) return manifests(r);
    if (body === null) throw new TypeError("offline");
    return basic(new Response(body, { status: 200, headers: { "content-type": "text/html" } }), r.url);
  };
  const go = async (path) => {
    const r = await (await env.dispatch("fetch", { request: req(path, { mode: "navigate" }) })).responded;
    const text = await r.text();
    await new Promise((f) => setTimeout(f, 20));
    return r.status === 200 ? text : r.status;
  };
  const [app, pay] = ["index.html", "pay.html"].map((p) => dec.decode(own.files.get(p)));
  body = app;
  assert.equal(await go(""), app);
  assert.equal(await go("pay.html"), 502, "the app's own signed bytes are not pay.html");
  assert.ok(env.posted.some((m) => m.t === "verify-failed" && m.path === "pay.html"));
  body = pay;
  assert.equal(await go("pay.html?x=1"), pay);
  assert.equal(await go(""), app, "signed pay.html bytes do not pass as the app: the cached one is used");
  body = pay.replace("pay", "evil");
  assert.equal(await go("pay.html"), pay, "tampered: the cached page");
  body = null;
  assert.equal(await go("pay.html"), pay, "offline");
  assert.equal(await go(""), app, "offline");
  const newer = dec.decode(next.files.get("pay.html"));
  body = newer;
  assert.equal(await go("pay.html"), newer, "a newer signed build, before this worker has updated");
  body = null;
  assert.equal(await go("pay.html"), pay, "but it does not replace this build's copy");
});

test("sw.js bundle: an unstamped dev file keeps working (no pins: no staging, no verification)", async () => {
  const env = makeSelf({ origin: ORIGIN });
  boot(SW_SRC, env); // placeholders untouched, __BUILD__ untouched
  await env.dispatch("install");
  assert.equal(env.self.skipped, true);
  assert.deepEqual(await message(env, { t: "status" }), { ok: false, reason: "unpinned" });
  env.self._fetch = async () => new Response("net", { status: 200 });
  assert.equal((await env.dispatch("fetch", { request: req("sw.js") })).responded, undefined);
  assert.equal((await env.dispatch("fetch", { request: req("favicon.ico") })).responded, undefined);
  const nav = await (await env.dispatch("fetch", { request: req("", { mode: "navigate" }) })).responded;
  assert.equal(nav.status, 200);
});

test("pinned sw.js refuses to stage when pins are inconsistent (fail closed)", async () => {
  const env = makeSelf({ origin: ORIGIN });
  const bad = { keys: [{ keyId: "0000000000000000", pk: K.release_A.pk, role: "release" }] };
  boot(substitutePins(SW_SRC.split("__BUILD__").join(OWN), bad, MIN), env);
  env.self._fetch = async () => new Response("{}", { status: 404 });
  await env.dispatch("install").catch(() => {});
  assert.deepEqual(await message(env, { t: "status" }), { ok: false, reason: "unpinned" });
  void keysFile;
});

// ---------------------------------------------------------------- kill switch

test("sw_kill.js clears every pocagi-shell-* cache, the pocagi-trust database and the store's OPFS index, then unregisters", async () => {
  const env = makeSelf({ origin: ORIGIN });
  const deleted = [], removed = [];
  for (const n of ["pocagi-shell-20261222093000", "pocagi-shell-chunks", "pocagi-shell-manifests", "webllm/model"]) await env.caches.open(n);
  env.self.indexedDB = { deleteDatabase: (name) => { deleted.push(name); const r = {}; setTimeout(() => r.onsuccess && r.onsuccess(), 0); return r; } };
  env.self.navigator.storage.getDirectory = async () => ({ removeEntry: async (n, o) => { removed.push([n, o]); } });
  boot(KILL_SRC, env);
  await env.dispatch("install");
  await env.dispatch("activate");
  assert.deepEqual([...env.caches._stores.keys()], ["webllm/model"], "model caches are not ours to delete");
  assert.deepEqual(deleted, ["pocagi-trust"]);
  assert.deepEqual(removed, [["pocagi-chunks", { recursive: true }]]);
  assert.equal(env.self.unregistered, true);
  assert.equal(env.client.navigated, env.client.url);
});

test("sw_kill.js still unregisters when IndexedDB or OPFS misbehave", async () => {
  const env = makeSelf({ origin: ORIGIN });
  env.self.indexedDB = { deleteDatabase: () => { throw new Error("boom"); } };
  env.self.navigator.storage.getDirectory = async () => { throw new Error("no opfs"); };
  boot(KILL_SRC, env);
  await env.dispatch("activate");
  assert.equal(env.self.unregistered, true);
});

test("kill switch end to end: trust state written by the real worker is gone afterwards (fake IndexedDB)", async () => {
  // a worker with idbTrust against an in-memory IndexedDB-ish fake, then the kill worker deletes the same database
  const dbs = new Map();
  const fakeIdb = {
    open: (name) => {
      const r = {};
      setTimeout(() => {
        const created = !dbs.has(name);
        if (created) dbs.set(name, new Map());
        const data = dbs.get(name);
        const db = {
          createObjectStore: () => {},
          transaction: () => {
            const t = {};
            const store = {
              get: (k) => { const q = { result: data.get(k) }; return q; },
              put: (v, k) => { data.set(k, structuredClone(v)); return {}; },
              delete: (k) => { data.delete(k); return {}; },
            };
            t.objectStore = () => store;
            setTimeout(() => t.oncomplete && t.oncomplete(), 0);
            return t;
          },
        };
        r.result = db;
        if (created && r.onupgradeneeded) r.onupgradeneeded();
        r.onsuccess && r.onsuccess();
      }, 0);
      return r;
    },
    deleteDatabase: (name) => { dbs.delete(name); const r = {}; setTimeout(() => r.onsuccess && r.onsuccess(), 0); return r; },
  };
  const { idbTrust } = await import("../src/pwa/trust.js");
  const t = idbTrust(fakeIdb);
  await t.save({ v: 1, maxRotSeq: 7 });
  assert.equal((await t.load()).maxRotSeq, 7);
  assert.ok(dbs.has("pocagi-trust"));
  const env = makeSelf({ origin: ORIGIN });
  env.self.indexedDB = fakeIdb;
  boot(KILL_SRC, env);
  await env.dispatch("activate");
  assert.equal(dbs.has("pocagi-trust"), false);
});
