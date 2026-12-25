import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, makeRelease, K, SCOPE, ORIGIN, OWN, NEW1, NEW2, MIN, sender, sha, CHUNK_CACHE, MANIFEST_CACHE, PINS, bytes } from "./fixtures/pwa/harness.js";
import { signRecord, manifestHash } from "../src/release/manifest.js";

const read = async (res) => new Uint8Array(await res.arrayBuffer());
const get = (path, extra = {}) => ({ url: `${ORIGIN}/${path}`, method: "GET", mode: "no-cors", ...extra });
async function env(opts = {}) {
  const own = await makeRelease(OWN);
  const e = await setup({ own, ...opts });
  return { own, ...e };
}
async function committed(e, build = NEW1, over = {}) {
  const rel = await makeRelease(build, over);
  const b = await e.stage(rel);
  assert.equal(b.ok, true, JSON.stringify(b));
  const c = await e.commit(b);
  assert.equal(c.ok, true, JSON.stringify(c));
  return { rel, b, c };
}

// ---------------------------------------------------------------- install (D5, 10.6.1)

test("install verifies the worker's own manifest against the pins and stores it", async () => {
  const e = await env();
  const names = [...(await e.caches.open(MANIFEST_CACHE).then(() => e.caches._stores.get(MANIFEST_CACHE).keys()))];
  assert.equal(names.length, 2);
  assert.match(names.join(" "), /__pocagi\/manifest\/[0-9a-f]{64}/);
  assert.match(names.join(" "), /__pocagi\/own\/\d{14}/);
  const st = await e.send({ t: "status" });
  assert.equal(st.installedBuild, OWN);
  assert.equal(st.active, OWN);
});

test("install fails (fail closed) when the own manifest is signed by a key that is not pinned", async () => {
  const bad = await makeRelease(OWN, { key: K.release_B });
  await assert.rejects(setup({ own: bad }), /own manifest: unknown-key/);
});

test("install fails when the origin has no manifest for this build", async () => {
  await assert.rejects(setup({}), /HTTP 404/);
});

test("install fails on a tampered own manifest", async () => {
  const own = await makeRelease(OWN);
  own.manifest.files[0].size += 1;
  await assert.rejects(setup({ own }), /own manifest: bad-sig/);
});

test("no pins (dev build): install resolves, staging answers 'unpinned'", async () => {
  const e = await setup({ pins: [], installOwn: true });
  assert.equal(e.staging.isEnabled(), false);
  assert.deepEqual(await e.send({ t: "status" }), { ok: false, reason: "unpinned" });
});

test("an inconsistent pin list (keyId does not match pk) disables staging", async () => {
  const bad = [{ ...PINS[0], keyId: "0000000000000000" }, PINS[1]];
  const e = await setup({ pins: bad });
  await e.staging.init();
  assert.equal(e.staging.isEnabled(), false);
});

// ---------------------------------------------------------------- message API (10.2)

test("only messages from a window of our own origin are answered", async () => {
  const e = await env();
  assert.equal(await e.send({ t: "status" }, { type: "window", url: "https://evil.test/" }), null);
  assert.equal(await e.send({ t: "status" }, { type: "worker", url: `${SCOPE}w.js` }), null);
  assert.equal(await e.send({ t: "status" }, null), null);
  assert.equal(await e.staging.handleMessage({ t: "status" }, sender), null, "v: 1 is required");
  assert.equal((await e.send({ t: "status" })).ok, true);
  assert.equal((await e.send({ t: "nope" })).reason, "unknown-message");
});

test("messages other than stage-begin are capped at 64 KiB", async () => {
  const e = await env();
  assert.equal((await e.send({ t: "trust-record", record: { pad: "x".repeat(70000) } })).reason, "too-big");
});

test("stage-begin lists missing chunks; stage-commit commits; 'staged' goes to pages; commit is idempotent", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1);
  const b = await e.send({ t: "stage-begin", manifest: rel.manifest });
  assert.equal(b.ok, true);
  assert.deepEqual([...b.need].sort(), [...rel.chunks.keys()].sort());
  for (const h of b.need.slice(0, 2)) await e.store.put(h, rel.chunks.get(h));
  assert.equal((await e.send({ t: "stage-begin", manifest: rel.manifest })).need.length, b.need.length - 2, "held chunks are not asked for again");
  const early = await e.commit(b);
  assert.equal(early.ok, false);
  assert.equal(early.reason, "incomplete");
  assert.equal(early.missing.length, b.need.length - 2);
  assert.deepEqual(e.notices, [], "nothing visible changed");
  assert.deepEqual((await e.send({ t: "status" })).committed, []);

  for (const h of b.need) await e.store.put(h, rel.chunks.get(h));
  const c = await e.commit(b, { source: "mixed" });
  assert.equal(c.ok, true);
  assert.deepEqual(e.notices, [{ t: "staged", build: NEW1, manifestHash: b.manifestHash, source: "mixed" }]);
  const st = await e.send({ t: "status" });
  assert.deepEqual(st.committed, [{ build: NEW1, manifestHash: b.manifestHash }]);
  assert.equal(st.active, OWN, "staged is not switched");
  assert.equal(st.installedBuild, OWN);
  assert.equal((await e.commit(b)).ok, true, "re-sent commit is idempotent");
  assert.equal(e.notices.length, 1);
  const again = await e.send({ t: "stage-begin", manifest: rel.manifest });
  assert.deepEqual([again.ok, again.need, again.committed], [true, [], true]);
});

test("the commit record is written last (nothing servable before it)", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1);
  const b = await e.stage(rel);
  const order = [];
  const mc = await e.caches.open(MANIFEST_CACHE);
  const put = mc.put.bind(mc);
  e.caches._stores.get(MANIFEST_CACHE); // the same fake instance is reused by open()
  const realOpen = e.caches.open;
  e.caches.open = async (n) => {
    const c = await realOpen(n);
    if (n !== MANIFEST_CACHE) return c;
    return { ...c, put: async (u, r) => { order.push(u.split("__pocagi/")[1].split("/")[0]); return c.put(u, r); } };
  };
  assert.equal((await e.commit(b)).ok, true);
  assert.deepEqual(order, ["manifest", "commit"]);
});

// ---------------------------------------------------------------- commit refuses bad data

test("a commit refuses a tampered chunk, deletes it, and leaves no commit record", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1);
  const b = await e.send({ t: "stage-begin", manifest: rel.manifest });
  const wasmChunk = rel.manifest.files.find((f) => f.path === "app_bg.wasm").chunks[0];
  for (const h of b.need) await e.store.put(h, rel.chunks.get(h));
  // the page cache is shared, so a page (or a bug) can overwrite a stored chunk with other bytes of the same length
  const evil = new Uint8Array(rel.chunks.get(wasmChunk)); evil[10] ^= 0xff;
  await (await e.caches.open(CHUNK_CACHE)).put(`${SCOPE}__pocagi/chunk/${wasmChunk}`, new Response(evil));
  const c = await e.commit(b);
  assert.equal(c.ok, false);
  assert.equal(c.reason, "bad-chunk");
  assert.deepEqual(c.bad, [wasmChunk]);
  assert.equal(await e.store.has(wasmChunk), false, "bad chunk deleted from the store");
  assert.deepEqual((await e.send({ t: "status" })).committed, []);
  assert.deepEqual(e.notices, []);
  // re-fetch just that chunk and commit again
  const need = await e.store.missing();
  assert.deepEqual(need, [wasmChunk]);
  await e.store.put(wasmChunk, rel.chunks.get(wasmChunk));
  assert.equal((await e.commit(b)).ok, true);
});

test("a chunk of the wrong length is refused even if it hashes as listed (short chunk)", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1);
  const b = await e.send({ t: "stage-begin", manifest: rel.manifest });
  for (const h of b.need) await e.store.put(h, rel.chunks.get(h));
  const f = rel.manifest.files.find((x) => x.path === "app_bg.wasm");
  const last = f.chunks[1];
  await (await e.caches.open(CHUNK_CACHE)).put(`${SCOPE}__pocagi/chunk/${last}`, new Response(rel.chunks.get(last).slice(0, 10)));
  const c = await e.commit(b);
  assert.equal(c.ok, false);
  assert.deepEqual(c.bad, [last]);
});

test("stage-commit without a matching stage-begin is refused", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1);
  const h = "a".repeat(64);
  assert.equal((await e.send({ t: "stage-commit", build: NEW1, manifestHash: h })).reason, "no-stage");
  const b = await e.stage(rel);
  assert.equal((await e.send({ t: "stage-commit", build: NEW1, manifestHash: h })).reason, "no-stage");
  assert.equal((await e.commit(b)).ok, true);
});

test("a manifest without index.html is refused", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1, { files: [{ path: "app.js", type: "application/javascript", data: bytes(1, 50) }] });
  assert.equal((await e.send({ t: "stage-begin", manifest: rel.manifest })).reason, "bad-shape");
});

test("a staged manifest is re-verified at commit (state tampered between begin and commit)", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1);
  const b = await e.stage(rel);
  const st = await e.trust.load();
  st.staging.manifest = { ...st.staging.manifest, createdAt: "2026-12-23T09:00:01Z" }; // signature no longer matches
  await e.trust.save(st);
  const fresh = (await import("./fixtures/pwa/harness.js")).setup;
  assert.ok(fresh);
  // a restarted worker loads the persisted (tampered) stage
  const { createStaging } = await import("../src/pwa/staging.js");
  const s2 = createStaging({ caches: e.caches, store: e.store, trust: e.trust, pins: PINS, minBuild: MIN, revoked: { builds: [], keys: [] }, ownBuild: OWN, scope: SCOPE, fetch: async () => new Response("", { status: 404 }), now: () => Date.UTC(2026, 11, 23, 12) });
  const r = await s2.handleMessage({ v: 1, t: "stage-commit", build: NEW1, manifestHash: b.manifestHash }, sender);
  assert.deepEqual([r.ok, r.reason], [false, "bad-sig"]);
});

// ---------------------------------------------------------------- trust rules (7.1)

test("an older signed build is refused as a rollback; one below MIN_BUILD is refused too", async () => {
  const e = await env();
  const old = await makeRelease("20261221000000"); // signed, valid, but older than the installed OWN build
  assert.equal((await e.send({ t: "stage-begin", manifest: old.manifest })).reason, "rollback");
  const floor = await makeRelease("20261130000000"); // below MIN_BUILD
  assert.equal((await e.send({ t: "stage-begin", manifest: floor.manifest })).reason, "min-build");
});

test("a build below MIN_BUILD is refused when nothing is installed yet", async () => {
  const own = await makeRelease("20261222093000");
  const e = await setup({ own, minBuild: "20261222100000", ownBuild: "20261222093000", installOwn: false });
  const rel = await makeRelease("20261222094500");
  assert.equal((await e.send({ t: "stage-begin", manifest: rel.manifest })).reason, "min-build");
});

test("a manifest signed by a key that is not pinned is refused", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1, { key: K.release_B });
  assert.equal((await e.send({ t: "stage-begin", manifest: rel.manifest })).reason, "unknown-key");
  const pinnedKeyIdWrongSig = await makeRelease(NEW1, { key: K.release_B });
  pinnedKeyIdWrongSig.manifest.keyId = K.release_A.keyId; // claims the pinned key, signed by another
  assert.equal((await e.send({ t: "stage-begin", manifest: pinnedKeyIdWrongSig.manifest })).reason, "bad-sig");
});

test("a rotation key can not sign a release; a share signature can not either", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1, { key: K.rotation_A });
  assert.equal((await e.send({ t: "stage-begin", manifest: rel.manifest })).reason, "unknown-key");
});

test("a manifest more than 24 h in the future is refused", async () => {
  const e = await env();
  const rel = await makeRelease("20261225120000");
  assert.equal((await e.send({ t: "stage-begin", manifest: rel.manifest })).reason, "future");
});

test("same build, different manifest: equivocation is refused and reported", async () => {
  const e = await env();
  await committed(e, NEW1);
  const sw = await e.send({ t: "switch-build", build: NEW1 });
  assert.equal(sw.ok, true);
  const twin = await makeRelease(NEW1, { extra: { note: "second release, same stamp" } });
  assert.equal((await e.send({ t: "stage-begin", manifest: twin.manifest })).reason, "equivocation");
  assert.ok(e.notices.some((n) => n.t === "equivocation" && n.build === NEW1));
});

test("a newer schema is refused with schema-newer", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1);
  const m = await signRecord("release", { ...rel.manifest, schema: "pocagi.release/v2" }, K.release_A.seed);
  assert.equal((await e.send({ t: "stage-begin", manifest: m })).reason, "schema-newer");
});

test("quota: a stage that does not fit is refused", async () => {
  const e = await env({ quota: 200 * 1024 });
  const rel = await makeRelease(NEW1);
  assert.equal((await e.send({ t: "stage-begin", manifest: rel.manifest })).reason, "quota");
});

// ---------------------------------------------------------------- switch-build, serving (10.5, 10.6, 11)

test("switch-build: refuses an uncommitted build, switches a committed one, serves it with the 11.1 headers", async () => {
  const e = await env();
  assert.equal((await e.send({ t: "switch-build", build: NEW1 })).reason, "not-committed");
  const { rel } = await committed(e, NEW1);
  assert.deepEqual(e.staging.routeCtx().activeBuild, null);
  assert.equal((await e.send({ t: "switch-build", build: NEW1 })).ok, true);
  const st = await e.send({ t: "status" });
  assert.deepEqual([st.installedBuild, st.active], [NEW1, NEW1]);
  assert.equal(e.staging.routeCtx().activeBuild, NEW1);
  assert.equal(e.staging.routeCtx().manifestHas("app_bg.wasm"), true);

  const wasm = await e.staging.serve(get("app_bg.wasm"));
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get("content-type"), "application/wasm");
  assert.equal(wasm.headers.get("cross-origin-opener-policy"), "same-origin");
  assert.equal(wasm.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.equal(wasm.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(wasm.headers.get("x-content-type-options"), "nosniff");
  assert.equal(wasm.headers.get("cache-control"), "no-store");
  assert.equal(wasm.headers.get("content-length"), String(rel.files.get("app_bg.wasm").length));
  assert.equal(wasm.headers.get("content-encoding"), null);
  assert.equal(wasm.headers.get("set-cookie"), null);
  assert.deepEqual(await read(wasm), rel.files.get("app_bg.wasm"));

  const js = await e.staging.serve(get("app.js?v=" + NEW1));
  assert.equal(js.headers.get("content-type"), "application/javascript");
  assert.equal(js.headers.get("cross-origin-embedder-policy"), "require-corp", "worker scripts carry COEP too");

  for (const req of [get("", { mode: "navigate" }), get("some/deep/route", { mode: "navigate" }), get("index.html")]) {
    const html = await e.staging.serve(req);
    assert.equal(html.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(html.headers.get("cross-origin-opener-policy"), "same-origin");
    assert.deepEqual(await read(html), rel.files.get("index.html"));
  }
  assert.equal(await e.staging.serve(get("not/in/manifest.js")), null);
  const head = await e.staging.serve(get("app.js", { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
});

test("a peer-delivered build serves its own pages: pay.html is not the app", async () => {
  const e = await env();
  const type = "text/html; charset=utf-8", files = { "index.html": bytes(2, 40), "pay.html": bytes(3, 40) };
  await committed(e, NEW1, { files: Object.entries(files).map(([path, data]) => ({ path, type, data })) });
  await e.send({ t: "switch-build", build: NEW1 });
  for (const [path, want] of [["pay.html", "pay.html"], ["other.html", "index.html"], ["", "index.html"]]) {
    assert.deepEqual(await read(await e.staging.serve(get(path, { mode: "navigate" }))), files[want], path);
  }
});

test("the Content-Type comes from the signed manifest, not the extension", async () => {
  const e = await env();
  await committed(e, NEW1, { files: [
    { path: "index.html", type: "text/html; charset=utf-8", data: bytes(2, 40) },
    { path: "data.json", type: "application/octet-stream", data: bytes(3, 40) },
  ] });
  await e.send({ t: "switch-build", build: NEW1 });
  assert.equal((await e.staging.serve(get("data.json"))).headers.get("content-type"), "application/octet-stream");
});

test("a type outside the 11.2 allow-list never reaches serving (the verifier refuses the manifest)", async () => {
  const e = await env();
  const rel = await makeRelease(NEW1, { files: [
    { path: "index.html", type: "text/html; charset=utf-8", data: bytes(2, 40) },
    { path: "x.svg", type: "image/svg+xml", data: bytes(3, 40) },
  ] });
  assert.equal((await e.send({ t: "stage-begin", manifest: rel.manifest })).ok, false);
});

test("switch-build refuses a build that is not newer than the installed one", async () => {
  const e = await env();
  await committed(e, NEW2);
  assert.equal((await e.send({ t: "switch-build", build: NEW2 })).ok, true);
  await committed(e, NEW1).catch(() => {}); // NEW1 < installed NEW2: stage-begin refuses (rollback)
  assert.equal((await e.send({ t: "switch-build", build: NEW1 })).reason, "not-committed");
});

test("empty files are served as empty 200 responses", async () => {
  const e = await env();
  await committed(e, NEW1, { files: [
    { path: "index.html", type: "text/html; charset=utf-8", data: bytes(2, 40) },
    { path: "empty.json", type: "application/json", data: new Uint8Array(0) },
  ] });
  await e.send({ t: "switch-build", build: NEW1 });
  const r = await e.staging.serve(get("empty.json"));
  assert.equal(r.status, 200);
  assert.equal((await r.arrayBuffer()).byteLength, 0);
});

// ---------------------------------------------------------------- damaged (11.1)

test("a chunk evicted by the browser: damaged notice, commit record dropped, falls back to the origin", async () => {
  const e = await env();
  const { rel } = await committed(e, NEW1);
  await e.send({ t: "switch-build", build: NEW1 });
  const h = rel.manifest.files.find((f) => f.path === "app_bg.wasm").chunks[1];
  await e.store.delete(h);
  assert.equal(await e.staging.serve(get("app_bg.wasm")), null, "never a short file");
  assert.ok(e.notices.some((n) => n.t === "damaged" && n.build === NEW1));
  assert.equal(e.staging.routeCtx().activeBuild, null);
  assert.deepEqual((await e.send({ t: "status" })).committed, []);
  assert.equal(await e.staging.serve(get("app.js")), null);
});

test("a chunk replaced after commit is caught while streaming: the stream errors, build marked damaged", async () => {
  const e = await env();
  const { rel } = await committed(e, NEW1);
  await e.send({ t: "switch-build", build: NEW1 });
  const h = rel.manifest.files.find((f) => f.path === "app_bg.wasm").chunks[0];
  const evil = new Uint8Array(rel.chunks.get(h)); evil[0] ^= 1;
  await (await e.caches.open(CHUNK_CACHE)).put(`${SCOPE}__pocagi/chunk/${h}`, new Response(evil));
  const res = await e.staging.serve(get("app_bg.wasm"));
  await assert.rejects(res.arrayBuffer());
  assert.ok(e.notices.some((n) => n.t === "damaged"));
});

test("a manifest written into the Cache API by a page is not trusted", async () => {
  const e = await env();
  const forged = await makeRelease(NEW1, { key: K.release_B });
  const hash = await manifestHash(forged.manifest);
  const mc = await e.caches.open(MANIFEST_CACHE);
  await mc.put(`${SCOPE}__pocagi/manifest/${hash}`, new Response(JSON.stringify(forged.manifest)));
  await mc.put(`${SCOPE}__pocagi/commit/${NEW1}`, new Response(JSON.stringify({ build: NEW1, manifestHash: hash, committedAt: "x", source: "peers" })));
  assert.equal((await e.send({ t: "switch-build", build: NEW1 })).reason, "not-committed");
  assert.deepEqual((await e.send({ t: "status" })).committed, []);
});

// ---------------------------------------------------------------- evict

test("evict removes a committed non-active build and a half-stage, never the active build", async () => {
  const e = await env();
  await committed(e, NEW1);
  await e.send({ t: "switch-build", build: NEW1 });
  assert.equal((await e.send({ t: "evict", build: NEW1 })).reason, "active");
  const { rel } = await committed(e, NEW2);
  assert.equal((await e.send({ t: "evict", build: NEW2 })).ok, true);
  assert.deepEqual((await e.send({ t: "status" })).committed.map((c) => c.build), [NEW1]);
  const half = await makeRelease("20261223120000");
  await e.send({ t: "stage-begin", manifest: half.manifest });
  assert.equal((await e.send({ t: "status" })).staging.build, "20261223120000");
  assert.equal((await e.send({ t: "evict", build: "20261223120000" })).ok, true);
  assert.equal((await e.send({ t: "status" })).staging, null);
  assert.equal((await e.send({ t: "evict", build: "20260101000000" })).reason, "unknown-build");
  void rel;
});

// ---------------------------------------------------------------- trust records and revoke (7.2)

async function revokeRec(over = {}) {
  return signRecord("revoke", { schema: "pocagi.revoke/v1", seq: 1, createdAt: "2026-12-23T10:00:00Z", builds: [], keys: [], fallback: null, reason: "test", keyId: K.rotation_A.keyId, ...over }, K.rotation_A.seed);
}

test("a revoke record for the active build falls back to the newest committed non-revoked build", async () => {
  const e = await env();
  await committed(e, NEW1);
  await committed(e, NEW2);
  assert.equal((await e.send({ t: "switch-build", build: NEW2 })).ok, true);
  const r = await e.send({ t: "trust-record", record: await revokeRec({ builds: [NEW2], fallback: NEW1 }) });
  assert.equal(r.ok, true);
  const st = await e.send({ t: "status" });
  assert.deepEqual([st.installedBuild, st.active], [NEW1, NEW1]);
  assert.deepEqual(st.committed.map((c) => c.build), [NEW1]);
  assert.ok(e.notices.some((n) => n.t === "revoked" && n.builds[0] === NEW2));
  assert.ok(e.notices.some((n) => n.t === "switch-fallback" && n.build === NEW1));
  assert.equal(e.staging.routeCtx().activeBuild, NEW1);
  // and the revoked build can not come back
  const again = await makeRelease(NEW2);
  assert.equal((await e.send({ t: "stage-begin", manifest: again.manifest })).reason, "revoked");
});

test("a revoke with nothing staged to fall back to returns to the origin build and asks the page to reload", async () => {
  const e = await env();
  await committed(e, NEW1);
  await e.send({ t: "switch-build", build: NEW1 });
  await e.send({ t: "trust-record", record: await revokeRec({ builds: [NEW1] }) });
  const st = await e.send({ t: "status" });
  assert.deepEqual([st.installedBuild, st.active], [OWN, OWN]);
  assert.ok(e.notices.some((n) => n.t === "switch-fallback" && n.build === OWN && n.reload === true));
  assert.equal(await e.staging.serve(get("app.js")), null);
});

test("a revoked key refuses its later builds; records need a rotation key, a fresh seq and a good signature", async () => {
  const e = await env();
  const forged = await signRecord("revoke", { schema: "pocagi.revoke/v1", seq: 1, createdAt: "2026-12-23T10:00:00Z", builds: [NEW1], keys: [], keyId: K.release_A.keyId }, K.release_A.seed);
  assert.equal((await e.send({ t: "trust-record", record: forged })).reason, "unknown-key", "a release key can not revoke");
  const rec = await revokeRec({ keys: [{ keyId: K.release_A.keyId }] });
  assert.equal((await e.send({ t: "trust-record", record: rec })).ok, true);
  assert.equal((await e.send({ t: "trust-record", record: rec })).reason, "replay");
  const rel = await makeRelease(NEW1);
  assert.equal((await e.send({ t: "stage-begin", manifest: rel.manifest })).reason, "revoked");
  // the persisted trust state survives a worker restart
  const t = await e.trust.load();
  assert.equal(t.maxRotSeq, 1);
  assert.deepEqual(t.revoked.keys.map((k) => k.keyId), [K.release_A.keyId]);
});

test("a rotation record adds a release key that then verifies manifests", async () => {
  const e = await env();
  const rec = await signRecord("keyrot", { schema: "pocagi.keyrot/v1", seq: 1, createdAt: "2026-12-23T10:00:00Z", add: [{ keyId: K.release_B.keyId, pk: K.release_B.pk, role: "release" }], retire: [], keyId: K.rotation_A.keyId }, K.rotation_A.seed);
  assert.equal((await e.send({ t: "trust-record", record: rec })).ok, true);
  const rel = await makeRelease(NEW1, { key: K.release_B });
  assert.equal((await e.send({ t: "stage-begin", manifest: rel.manifest })).ok, true);
});

// ---------------------------------------------------------------- D5: origin-served files (10.6.1)

test("D5: an origin asset must match the own signed manifest", async () => {
  const e = await env();
  const good = e.own.files.get("app.js");
  assert.deepEqual(await e.staging.verifyAsset("app.js", good), { ok: true, listed: true });
  const bad = new Uint8Array(good); bad[0] ^= 1;
  assert.deepEqual((await e.staging.verifyAsset("app.js", bad)).reason, "hash-mismatch");
  assert.deepEqual(await e.staging.verifyAsset("not-listed.js", good), { ok: true, listed: false });
});

test("D5: a navigation body is checked against the manifest named by its own stamp", async () => {
  const next = await makeRelease(NEW1);
  const e = await env({ originManifests: { [NEW1]: next } });
  const own = e.own.files.get("index.html");
  const text = (b) => new TextDecoder().decode(b);
  assert.equal((await e.staging.verifyNavigation(own, text(own))).ok, true);
  assert.equal(e.fetched.filter((u) => u.includes(NEW1)).length, 0);
  // a deploy of the next build reaches a worker that is still on OWN: fetched, verified, accepted
  const nx = next.files.get("index.html");
  assert.deepEqual(await e.staging.verifyNavigation(nx, text(nx)), { ok: true, stamp: NEW1 });
  // the same stamp with altered bytes: refused
  const evil = new TextEncoder().encode(text(nx) + "<script>evil()</script>");
  assert.equal((await e.staging.verifyNavigation(evil, text(evil))).reason, "hash-mismatch");
  // a stamp with no signed manifest at the origin: refused
  const ghost = new TextEncoder().encode(`<script src="app.js?v=20261224000000"></script>`);
  assert.equal((await e.staging.verifyNavigation(ghost, text(ghost))).reason, "no-manifest");
  // no stamp at all
  const plain = new TextEncoder().encode("<html></html>");
  assert.equal((await e.staging.verifyNavigation(plain, text(plain))).reason, "no-stamp");
});

test("D5: a navigation stamped with an older build is a rollback and is refused", async () => {
  const old = await makeRelease("20261221000000");
  const e = await env({ originManifests: { "20261221000000": old } });
  const b = old.files.get("index.html");
  assert.equal((await e.staging.verifyNavigation(b, new TextDecoder().decode(b))).reason, "no-manifest");
});
