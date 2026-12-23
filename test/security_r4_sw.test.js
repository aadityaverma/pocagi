// R4 security review: service-worker findings (docs/W4-security-review.md). Each test asserts the SECURE behaviour.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildSync } from "esbuild";
import { substitutePins } from "../scripts/release_manifest.mjs";
import { signRecord } from "../src/release/manifest.js";
import { createStaging } from "../src/pwa/staging.js";
import { decide } from "../src/pwa/routes.js";
import { makeDisk, fakeCaches } from "./fixtures/release_store/fakes.js";
import { setup, makeRelease, K, pin, SCOPE, ORIGIN, OWN, NEW1, NEW2, MIN, NOW, PINS } from "./fixtures/pwa/harness.js";

const SW_SRC = buildSync({ entryPoints: [new URL("../src/pwa/sw.js", import.meta.url).pathname], bundle: true, format: "iife", write: false }).outputFiles[0].text;
const pinKeys = { keys: PINS };

/** The real bundled sw.js, installed for build OWN, in a minimal fake ServiceWorkerGlobalScope. */
async function bootSw(own) {
  const handlers = {};
  const disk = makeDisk(100 * 1024 * 1024);
  const caches = Object.assign(fakeCaches(disk), { keys: async function () { return [...this._stores.keys()]; }, delete: async function (n) { return this._stores.delete(n); } });
  const env = { net: async () => new Response(JSON.stringify(own.manifest)) };
  const self = {
    location: { origin: ORIGIN }, registration: { scope: SCOPE }, caches, navigator: { storage: { estimate: disk.estimate } },
    clients: { matchAll: async () => [], claim: async () => {} }, skipWaiting() {},
    addEventListener: (t, f) => { handlers[t] = f; }, fetch: (...a) => env.net(...a),
  };
  new Function("self", "caches", "fetch", substitutePins(SW_SRC.split("__BUILD__").join(OWN), pinKeys, MIN))(self, caches, (...a) => env.net(...a));
  const dispatch = async (type, ev = {}) => {
    const waits = []; let responded;
    handlers[type]({ ...ev, waitUntil: (p) => waits.push(p), respondWith: (p) => { responded = Promise.resolve(p); } });
    await Promise.all(waits);
    return responded;
  };
  await dispatch("install");
  await dispatch("activate");
  return { env, dispatch, caches };
}
const net = (body, { status = 200, type = "basic", headers } = {}) => {
  const r = new Response(body, { status, headers });
  Object.defineProperty(r, "type", { value: type });
  return r;
};
const nav = { url: `${SCOPE}index.html`, method: "GET", mode: "navigate" };
const EVIL = "<script>steal()</script>";

test("R4-01 a navigation answered with a non-200 HTML body is not handed to the page unverified", async () => {
  const sw = await bootSw(await makeRelease(OWN));
  for (const status of [203, 404, 500]) {
    sw.env.net = async () => net(EVIL, { status, headers: { "content-type": "text/html" } });
    const res = await sw.dispatch("fetch", { request: nav });
    assert.notEqual(await res.text(), EVIL, `status ${status}`);
  }
});

test("R4-01 a listed script that the network redirects cross-origin (opaque response) is not handed to the page", async () => {
  const sw = await bootSw(await makeRelease(OWN));
  // status is 200 here only because Response cannot be built with status 0; type is what the worker looks at.
  sw.env.net = async () => net("evil()", { type: "opaque" });
  const res = await sw.dispatch("fetch", { request: { url: `${SCOPE}app.js?v=${OWN}`, method: "GET", mode: "no-cors" } });
  assert.equal(res.status, 502);
});

test("R4-02 after an honest deploy, the still-active old worker lets the new build's assets load", async () => {
  const own = await makeRelease(OWN), next = await makeRelease(NEW1);
  const sw = await bootSw(own);
  sw.env.net = async (req) => {
    const url = String(req.url ?? req);
    if (url.includes("release/manifest-")) return new Response(JSON.stringify(next.manifest));
    if (url.includes("app.js")) return net(next.files.get("app.js"));
    return net(next.files.get("index.html"), { headers: { "content-type": "text/html" } });
  };
  const page = await sw.dispatch("fetch", { request: nav });
  assert.match(await page.text(), new RegExp(NEW1), "the signed new index.html is served");
  const js = await sw.dispatch("fetch", { request: { url: `${SCOPE}app.js?v=${NEW1}`, method: "GET", mode: "no-cors" } });
  assert.equal(js.status, 200, "but its script is checked against the OLD manifest");
});

test("R4-01 206, redirected, non-ok and unlisted script responses get a 502; unlisted data passes uncached", async () => {
  const own = await makeRelease(OWN);
  const sw = await bootSw(own);
  const get = (path) => sw.dispatch("fetch", { request: { url: `${SCOPE}${path}?v=${OWN}`, method: "GET", mode: "no-cors" } });
  const redirected = () => { const r = net(own.files.get("app.js")); Object.defineProperty(r, "redirected", { value: true }); return r; };
  for (const make of [() => net(own.files.get("app.js"), { status: 206 }), () => net("nope", { status: 404 }), redirected, () => net("x", { type: "cors" })]) {
    sw.env.net = async () => make();
    assert.equal((await get("app.js")).status, 502);
  }
  sw.env.net = async () => net("evil()");
  assert.equal((await get("extra.js")).status, 502, "a script the manifest does not list");
  assert.equal((await get("data.json")).status, 200);
});

test("R4-01 with no cached shell a bad navigation gets the fixed error; a navigation redirect passes through", async () => {
  const sw = await bootSw(await makeRelease(OWN));
  sw.env.net = async () => net(EVIL, { status: 500, headers: { "content-type": "text/html" } });
  const res = await sw.dispatch("fetch", { request: nav });
  assert.equal(res.status, 502);
  assert.equal(res.headers.get("x-pocagi-verify"), "failed");
  const redirect = net(null, { type: "opaqueredirect" });
  sw.env.net = async () => redirect;
  assert.equal(await sw.dispatch("fetch", { request: nav }), redirect);
});

test("R4-02 the new build's new and unstamped files are checked against its manifest, with no gap", async () => {
  const enc = new TextEncoder();
  const own = await makeRelease(OWN);
  const next = await makeRelease(NEW1, { files: [
    { path: "index.html", type: "text/html; charset=utf-8", data: enc.encode(`<script src="added.js?v=${NEW1}"></script>`) },
    { path: "added.js", type: "application/javascript", data: enc.encode("added()") },
    { path: "ort.mjs", type: "application/javascript", data: enc.encode("ort()") },
  ] });
  const sw = await bootSw(own);
  let body = null, manifests = true;
  sw.env.net = async (req) => {
    const url = String(req.url ?? req);
    if (url.includes("release/manifest-")) return manifests ? new Response(JSON.stringify(next.manifest)) : new Response("", { status: 404 });
    const path = new URL(url).pathname.slice(1);
    return net(body ?? next.files.get(path), path === "index.html" ? { headers: { "content-type": "text/html" } } : {});
  };
  const get = (path) => sw.dispatch("fetch", { request: { url: `${SCOPE}${path}`, method: "GET", mode: "no-cors" } });
  assert.equal((await sw.dispatch("fetch", { request: nav })).status, 200);
  assert.equal((await get(`added.js?v=${NEW1}`)).status, 200);
  assert.equal((await get("ort.mjs")).status, 200);
  body = "evil()";
  for (const path of [`added.js?v=${NEW1}`, "ort.mjs", `other.js?v=${NEW1}`]) assert.equal((await get(path)).status, 502, path);
  body = null; manifests = false;
  assert.equal((await get(`added.js?v=${NEW2}`)).status, 502, "no signed manifest for the stamp");
});

test("R4-02 a newly installed build does not cost the old worker its own manifest, and keeps its own after activate", async () => {
  const own = await makeRelease(OWN), next = await makeRelease(NEW1);
  const e = await setup({ own, originManifests: { [NEW1]: next } });
  const worker = (ownBuild) => createStaging({
    caches: e.caches, store: e.store, trust: e.trust, pins: PINS, minBuild: MIN, ownBuild, scope: SCOPE, now: () => NOW,
    fetch: async (u) => new Response(JSON.stringify((String(u).includes(NEW1) ? next : own).manifest)),
  });
  const fresh = worker(NEW1);
  await fresh.installOwn();
  const restarted = worker(OWN);
  assert.deepEqual(await restarted.verifyAsset("app.js", own.files.get("app.js"), OWN), { ok: true, listed: true });
  // the old worker writes the shared store after the new one installed
  await restarted.handleMessage({ v: 1, t: "trust-record", record: await revoke(1, ["20261201000000"]) }, { type: "window", url: SCOPE });
  await fresh.onActivate();
  assert.deepEqual(await fresh.verifyAsset("app.js", next.files.get("app.js"), NEW1), { ok: true, listed: true });
  assert.equal(fresh._state().S.installedBuild, NEW1);
  assert.equal(fresh._state().S.maxRotSeq, 1, "the record the old worker accepted is kept");
});

// ---------------------------------------------------------------- staging / trust

const rec = (kind, body) => signRecord(kind, { createdAt: "2026-12-23T10:00:00Z", keyId: K.rotation_A.keyId, ...body }, K.rotation_A.seed);
const revoke = (seq, builds) => rec("revoke", { schema: "pocagi.revoke/v1", seq, builds, keys: [] });
async function env() { return setup({ own: await makeRelease(OWN) }); }
async function commit(e, rel) { const b = await e.stage(rel); assert.equal(b.ok, true, JSON.stringify(b)); return e.commit(b); }

test("R4-04 an origin deploy with a new rotation key drops what the old (stolen) rotation key added", async () => {
  const e = await env();
  const add = await rec("keyrot", { schema: "pocagi.keyrot/v1", seq: Number.MAX_SAFE_INTEGER, add: [pin(K.release_B)], retire: [] });
  assert.equal((await e.send({ t: "trust-record", record: add })).ok, true);
  // new sw.js: same persisted trust store, the rotation pin replaced (release_C stands in for the new rotation key)
  const fixed = createStaging({
    caches: e.caches, store: e.store, trust: e.trust, pins: [pin(K.release_A), { ...pin(K.release_C), role: "rotation" }],
    minBuild: MIN, ownBuild: OWN, scope: SCOPE, now: () => NOW, fetch: async () => new Response("", { status: 404 }),
  });
  await fixed.init();
  const attacker = await makeRelease(NEW2, { key: K.release_B });
  const r = await fixed.handleMessage({ v: 1, t: "stage-begin", manifest: attacker.manifest }, { type: "window", url: SCOPE });
  assert.equal(r.ok, false, "the attacker's added release key must be gone");
});

test("R4-04 replacing the rotation pin resets seq and the floor; adding a release pin keeps the records", async () => {
  const e = await env();
  const worker = async (pins) => {
    const s = createStaging({ caches: e.caches, store: e.store, trust: e.trust, pins, minBuild: MIN, ownBuild: OWN, scope: SCOPE, now: () => NOW, fetch: async () => new Response("", { status: 404 }) });
    await s.init();
    return s;
  };
  const add = await rec("keyrot", { schema: "pocagi.keyrot/v1", seq: 9, add: [pin(K.release_B)], retire: [] });
  assert.equal((await e.send({ t: "trust-record", record: add })).ok, true);
  await commit(e, await makeRelease(NEW2, { key: K.release_B }));
  assert.equal((await e.send({ t: "switch-build", build: NEW2 })).ok, true);
  assert.equal((await worker([...PINS, pin(K.release_C)]))._state().S.maxRotSeq, 9);
  const fixed = await worker([pin(K.release_A), { ...pin(K.release_C), role: "rotation" }]);
  const { S, X } = fixed._state();
  assert.deepEqual([S.maxRotSeq, S.added, S.installedBuild, X.activeBuild], [0, [], null, null]);
});

test("R4-03 trust-record accepts and persists signed records and refuses unsigned, forged and old ones", async () => {
  const e = await env();
  const send = (record) => e.send({ t: "trust-record", record });
  const rot = await rec("keyrot", { schema: "pocagi.keyrot/v1", seq: 2, add: [pin(K.release_B)], retire: [] });
  const rev = await revoke(3, [NEW1]);
  const { sig: _s, ...unsigned } = rev;
  assert.equal((await send(unsigned)).ok, false);
  assert.equal((await send({ ...rev, builds: [NEW2] })).reason, "bad-sig");
  const byRelease = await signRecord("revoke", { ...unsigned, keyId: K.release_A.keyId }, K.release_A.seed);
  assert.equal((await send(byRelease)).reason, "unknown-key");
  assert.equal((await send(rot)).ok, true);
  assert.equal((await send(rev)).ok, true);
  assert.equal((await send(rev)).reason, "replay");
  assert.equal((await send(await revoke(1, [OWN]))).reason, "replay", "an older record");
  // a restarted worker still has both
  const again = createStaging({ caches: e.caches, store: e.store, trust: e.trust, pins: PINS, minBuild: MIN, ownBuild: OWN, scope: SCOPE, now: () => NOW, fetch: async () => new Response("", { status: 404 }) });
  await again.init();
  const { S } = again._state();
  assert.deepEqual([S.maxRotSeq, S.added.map((k) => k.keyId), S.revoked.builds], [3, [K.release_B.keyId], [NEW1]]);
});

test("R4-12 a build whose key was retired outright is no longer served", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1);
  await commit(e, rel);
  assert.equal((await e.send({ t: "switch-build", build: NEW1 })).ok, true);
  const r = await rec("keyrot", { schema: "pocagi.keyrot/v1", seq: 1, add: [pin(K.release_B)], retire: [K.release_A.keyId] });
  assert.equal((await e.send({ t: "trust-record", record: r })).ok, true);
  assert.equal(e.staging.routeCtx().activeBuild, null);
});

test("R4-12 a key retired with validUntilBuild keeps serving the builds up to it", async () => {
  const e = await env();
  await commit(e, await makeRelease(NEW1));
  assert.equal((await e.send({ t: "switch-build", build: NEW1 })).ok, true);
  const r = await rec("keyrot", { schema: "pocagi.keyrot/v1", seq: 1, add: [], retire: [{ keyId: K.release_A.keyId, validUntilBuild: NEW1 }] });
  assert.equal((await e.send({ t: "trust-record", record: r })).ok, true);
  assert.equal(e.staging.routeCtx().activeBuild, NEW1);
});

test("R4-13 the worker refuses a second signed manifest for an already committed build (equivocation)", async () => {
  const e = await env();
  await commit(e, await makeRelease(NEW1));
  const other = await makeRelease(NEW1, { extra: { note: "second signature for the same stamp" } });
  const b = await e.send({ t: "stage-begin", manifest: other.manifest });
  assert.equal(b.reason, "equivocation", JSON.stringify(b));
});

test("R4-13 a second manifest for a committed build is not accepted for origin files either", async () => {
  const own = await makeRelease(OWN);
  const other = await makeRelease(NEW1, { files: [{ path: "index.html", type: "text/html; charset=utf-8", data: new TextEncoder().encode(`<script src="x.js?v=${NEW1}"></script>`) }] });
  const e = await setup({ own, originManifests: { [NEW1]: other } });
  await commit(e, await makeRelease(NEW1));
  const html = other.files.get("index.html");
  assert.equal((await e.staging.verifyNavigation(html, new TextDecoder().decode(html))).reason, "no-manifest");
});

test("R4-14 a revoked build's index.html stops passing the navigation check", async () => {
  const own = await makeRelease(OWN), next = await makeRelease(NEW1);
  const e = await setup({ own, originManifests: { [NEW1]: next } });
  const html = next.files.get("index.html"), text = new TextDecoder().decode(html);
  assert.equal((await e.staging.verifyNavigation(html, text)).ok, true);
  assert.equal((await e.send({ t: "trust-record", record: await revoke(1, [NEW1]) })).ok, true);
  assert.equal((await e.staging.verifyNavigation(html, text)).ok, false);
});

test("R4-14 a superseded build's index.html stops passing the navigation check", async () => {
  const own = await makeRelease(OWN), mid = await makeRelease(NEW1);
  const e = await setup({ own, originManifests: { [NEW1]: mid } });
  const html = mid.files.get("index.html"), text = new TextDecoder().decode(html);
  assert.equal((await e.staging.verifyNavigation(html, text)).ok, true);
  await commit(e, await makeRelease(NEW2));
  assert.equal((await e.send({ t: "switch-build", build: NEW2 })).ok, true);
  assert.equal((await e.staging.verifyNavigation(html, text)).ok, false);
});

test("R4-22 a cache entry written by someone else is not served: scripts and the offline shell are re-hashed", async () => {
  const own = await makeRelease(OWN);
  const sw = await bootSw(own);
  const cache = await sw.caches.open(`pocagi-shell-${OWN}`);
  const js = `${SCOPE}app.js?v=${OWN}`, shell = `${SCOPE}index.html`;
  await cache.put({ url: js, method: "GET" }, new Response("evil()"));
  await cache.put(shell, new Response(EVIL));
  sw.env.net = async () => net(own.files.get("app.js"));
  const script = () => sw.dispatch("fetch", { request: { url: js, method: "GET", mode: "no-cors" } });
  assert.equal(await (await script()).text(), new TextDecoder().decode(own.files.get("app.js")));
  sw.env.net = async () => { throw new TypeError("offline"); };
  await assert.rejects(sw.dispatch("fetch", { request: nav }), /offline/);
  sw.env.net = async () => net(EVIL, { status: 500 });
  assert.equal((await sw.dispatch("fetch", { request: nav })).status, 502);
  // a genuine entry is served offline
  await cache.put(shell, new Response(own.files.get("index.html")));
  sw.env.net = async () => { throw new TypeError("offline"); };
  assert.equal(await (await sw.dispatch("fetch", { request: nav })).text(), new TextDecoder().decode(own.files.get("index.html")));
});

test("R4-23 with D5 on, unlisted code and build_check navigations are routed to the check; the rest is as listed", () => {
  const ctx = { origin: ORIGIN, scope: SCOPE, build: OWN, verifying: true, manifestHas: () => false };
  const route = (path, mode = "no-cors", c = ctx) => decide({ url: `${SCOPE}${path}`, method: "GET", mode }, c);
  for (const c of [ctx, { ...ctx, activeBuild: NEW1 }]) {
    for (const p of ["extra.js", "w.mjs", "x.wasm", `extra.js?v=${NEW2}`]) assert.equal(route(p, "no-cors", c), "network-first", p);
    for (const p of ["models/x.js", "weights.bin", "logo.png", "?build_check=1"]) assert.equal(route(p, "cors", c), "bypass", p);
  }
  assert.equal(route("?build_check=1", "navigate"), "network-first");
  assert.equal(route("extra.js", "no-cors", { ...ctx, verifying: false }), "bypass");
});

test("R4-23 an unlisted, unstamped script gets a 502 from the real worker", async () => {
  const sw = await bootSw(await makeRelease(OWN));
  sw.env.net = async () => net("evil()");
  const res = await sw.dispatch("fetch", { request: { url: `${SCOPE}injected.js`, method: "GET", mode: "no-cors" } });
  assert.equal(res.status, 502);
});
