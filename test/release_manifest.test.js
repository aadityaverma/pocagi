import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  parseManifest, verifyManifest, manifestHash, verifyAnnouncement, verifyKeyRot, verifyRevoke, applyTrust,
  activeKeys, newTrustState, signRecord, signedBytes, checkPins, keyIdOf, markInstalled, LIMITS,
} from "../src/release/manifest.js";
import { signBytes, toHex } from "../src/share/sign.js";
import { signedBytes as shareSignedBytes } from "../src/share/canon.js";

const K = JSON.parse(readFileSync(new URL("./fixtures/release/keys.json", import.meta.url))).keys;
const pin = (k) => ({ keyId: k.keyId, pk: k.pk, role: k.role });
const PINS = [pin(K.release_A), pin(K.rotation_A)];
const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
const B1 = "20261220100000", B2 = "20261222093000", B3 = "20261223120000";
const hex = (n, c = "a") => c.repeat(n);
const state0 = () => newTrustState({ pinned: PINS });

function body(over = {}) {
  return {
    schema: "pocagi.release/v1", build: B3, prev: B2, createdAt: "2026-12-23T12:00:00Z", chunkSize: 262144,
    keyId: K.release_A.keyId,
    files: [
      { path: "app.wasm", size: 262145, type: "application/wasm", sha256: hex(64, "1"), chunks: [hex(64, "2"), hex(64, "3")] },
      { path: "assets/empty.png", size: 0, type: "image/png", sha256: hex(64, "4"), chunks: [] },
      { path: "index.html", size: 10, type: "text/html; charset=utf-8", sha256: hex(64, "5"), chunks: [hex(64, "6")] },
    ],
    ...over,
  };
}
const sign = (o, key = K.release_A) => signRecord("release", o, key.seed);
const good = (over, key) => sign(body(over), key);
const ctx = (over = {}) => ({ active: activeKeys(state0()), installed: null, minBuild: B1, now: NOW, revoked: { builds: [], keys: [] }, ...over });
const reason = async (m, c) => { const r = await verifyManifest(m, c ?? ctx()); return r.ok ? "ok" : r.reason; };

test("a good manifest verifies and has a stable hash", async () => {
  const m = await good();
  const r = await verifyManifest(m, ctx());
  assert.equal(r.ok, true);
  assert.equal(r.hash, await manifestHash(m));
  assert.match(r.hash, /^[0-9a-f]{64}$/);
  // formatting on disk does not matter: parse of pretty and compact text gives the same hash
  const a = parseManifest(JSON.stringify(m)), b = parseManifest(JSON.stringify(m, null, 2));
  assert.equal(await manifestHash(a.manifest), await manifestHash(b.manifest));
  assert.equal(await manifestHash(a.manifest), r.hash);
});

test("unknown fields are allowed and covered by the signature", async () => {
  const m = await good({ extra: { n: 1 } });
  assert.equal(await reason(m), "ok");
  assert.equal(await reason({ ...m, extra: { n: 2 } }), "bad-sig");
});

const shapeCases = {
  "not an object": () => [],
  "missing schema": (m) => { delete m.schema; },
  "build not 14 digits": (m) => { m.build = "2026122312"; },
  "build is a number": (m) => { m.build = 20261223120000; },
  "build not a real date": (m) => { m.build = "20261323120000"; },
  "prev not null or stamp": (m) => { m.prev = "x"; },
  "prev >= build": (m) => { m.prev = m.build; },
  "createdAt not RFC3339 Z": (m) => { m.createdAt = "2026-12-23 12:00:00"; },
  "chunkSize 1 MiB": (m) => { m.chunkSize = 1048576; },
  "keyId uppercase": (m) => { m.keyId = m.keyId.toUpperCase(); },
  "keyId short": (m) => { m.keyId = "abc"; },
  "files not array": (m) => { m.files = {}; },
  "file not object": (m) => { m.files[0] = 1; },
  "size negative": (m) => { m.files[0].size = -1; },
  "size float": (m) => { m.files[0].size = 1.5; },
  "size 2^53": (m) => { m.files[0].size = 2 ** 53; },
  "type not allowed": (m) => { m.files[0].type = "text/plain"; },
  "sha256 short": (m) => { m.files[0].sha256 = "abc"; },
  "sha256 uppercase": (m) => { m.files[0].sha256 = hex(64, "A"); },
  "chunk count too small": (m) => { m.files[0].chunks.pop(); },
  "chunk count too big": (m) => { m.files[0].chunks.push(hex(64, "7")); },
  "empty file with a chunk": (m) => { m.files[1].chunks = [hex(64, "7")]; },
  "chunk not hex": (m) => { m.files[0].chunks[0] = "zz"; },
  "sig missing": (m) => { delete m.sig; },
  "sig short": (m) => { m.sig = "ab"; },
  "canon refuses (float out of range)": (m) => { m.extra = 1e-9; },
};
for (const [name, mut] of Object.entries(shapeCases)) {
  test(`bad shape: ${name}`, async () => {
    let m = structuredClone(await good());
    const r = mut(m); if (r !== undefined) m = r;
    const p = parseManifest(m);
    assert.equal(p.ok, false); assert.equal(p.reason, "bad-shape");
    assert.equal(await reason(m), "bad-shape");
  });
}
test("bad shape: not JSON, and over 1 MiB", () => {
  assert.equal(parseManifest("{nope").reason, "bad-shape");
  assert.equal(parseManifest(" ".repeat(LIMITS.manifestBytes + 1)).reason, "bad-shape");
  assert.equal(parseManifest(new Uint8Array([0xff, 0xfe])).reason, "bad-shape");
});
test("requireSig:false accepts an unsigned manifest body", () => {
  assert.equal(parseManifest(body(), { requireSig: false }).ok, true);
});

test("schema: other string is bad-schema, higher version is schema-newer", async () => {
  assert.equal(parseManifest(await good({ schema: "pocagi.share/v1" })).reason, "bad-schema");
  assert.equal(parseManifest(await good({ schema: "pocagi.release/v2" })).reason, "schema-newer");
  assert.equal(await reason(await good({ schema: "pocagi.release/v9" })), "schema-newer");
  assert.equal(await reason(await good({ schema: "pocagi.release/v0" })), "bad-schema");
});

test("limits: 512 files ok, 513 refused", async () => {
  const mk = (n) => Array.from({ length: n }, (_, i) => ({ path: `f${String(i).padStart(4, "0")}`, size: 0, type: "image/png", sha256: hex(64, "1"), chunks: [] }));
  assert.equal(parseManifest(await good({ files: mk(512) })).ok, true);
  assert.equal(parseManifest(await good({ files: mk(513) })).reason, "bad-shape");
});
test("limits: total size 256 MiB ok, one byte more refused", async () => {
  const cs = 262144, total = LIMITS.totalSize;
  const chunks = (n) => Array.from({ length: Math.ceil(n / cs) }, (_, i) => hex(63, "a") + (i % 10));
  const f = (path, size) => ({ path, size, type: "application/octet-stream", sha256: hex(64, "1"), chunks: chunks(size) });
  assert.equal(parseManifest(await good({ files: [f("a", total - 5), f("b", 5)] })).ok, true);
  const r = parseManifest(await good({ files: [f("a", total - 5), f("b", 6)] }));
  assert.equal(r.reason, "bad-shape"); assert.match(r.detail, /total size/);
});
test("limits: path length 200 ok, 201 refused", async () => {
  const f = (path) => [{ path, size: 0, type: "image/png", sha256: hex(64, "1"), chunks: [] }];
  assert.equal(parseManifest(await good({ files: f("a".repeat(200)) })).ok, true);
  assert.equal(parseManifest(await good({ files: f("a".repeat(201)) })).reason, "bad-shape");
});
test("limits: last chunk is 1..chunkSize (size exactly one chunk, and one over)", async () => {
  const f = (size, n) => [{ path: "a", size, type: "application/wasm", sha256: hex(64, "1"), chunks: Array(n).fill(hex(64, "2")) }];
  assert.equal(parseManifest(await good({ files: f(262144, 1) })).ok, true);
  assert.equal(parseManifest(await good({ files: f(262145, 1) })).ok, false);
  assert.equal(parseManifest(await good({ files: f(262145, 2) })).ok, true);
});

const pathCases = {
  "leading slash": "/a.js", "dotdot": "../a.js", "dotdot inside": "a/../b.js", "dot segment": "./a.js", "empty segment": "a//b.js",
  "trailing slash": "a/", "empty": "", "query": "a.js?x=1", "fragment": "a.js#x", "backslash": "a\\b.js", "percent escape": "%2e%2e/a.js",
  "non-ascii": "caf\u00e9.js", "space": "a b.js", "control char": "a\u0001.js", "NFD": "e\u0301.js",
  "sw.js": "sw.js", "SW.JS": "SW.JS", "model dir": "models/x.json", "weights": "weights.json", "bin file": "p.bin", "onnx": "a/b.onnx",
};
for (const [name, path] of Object.entries(pathCases)) {
  test(`path rule: ${name} refused`, async () => {
    const files = [{ path, size: 0, type: "application/json", sha256: hex(64, "1"), chunks: [] }];
    const r = parseManifest(await good({ files }));
    assert.equal(r.ok, false); assert.equal(r.reason, "bad-shape"); assert.match(r.detail, /path/);
  });
}
test("path rule: nested names that are fine", async () => {
  const files = ["a/b/c.js", "ort/ort-wasm.wasm", "sw.json", "x/sw.js"].sort().map((path) => ({ path, size: 0, type: "application/json", sha256: hex(64, "1"), chunks: [] }));
  assert.equal(parseManifest(await good({ files })).ok, true);
});
test("path rule: files must be sorted and unique", async () => {
  const f = (path) => ({ path, size: 0, type: "image/png", sha256: hex(64, "1"), chunks: [] });
  assert.match(parseManifest(await good({ files: [f("b"), f("a")] })).detail, /not sorted/);
  assert.match(parseManifest(await good({ files: [f("a"), f("a")] })).detail, /duplicate/);
  assert.equal(parseManifest(await good({ files: [f("B"), f("a")] })).ok, true); // byte order: uppercase first
});

test("wrong keyId: not in the active set, or a rotation key, is refused", async () => {
  assert.equal(await reason(await good({ keyId: K.release_B.keyId }, K.release_B)), "unknown-key");
  assert.equal(await reason(await good({ keyId: K.rotation_A.keyId }, K.rotation_A)), "unknown-key"); // rotation never signs manifests
  assert.equal(await reason(await good({ keyId: "0".repeat(16) })), "unknown-key");
});
test("keyId names release A but release B signed it: bad-sig", async () => {
  assert.equal(await reason(await good({}, K.release_B)), "bad-sig");
});
test("bad signature: any change after signing, or a flipped sig bit", async () => {
  const m = await good();
  assert.equal(await reason({ ...m, build: "20261223120001" }), "bad-sig");
  const f = structuredClone(m); f.files[0].chunks[0] = hex(64, "9");
  assert.equal(await reason(f), "bad-sig");
  const flipped = m.sig.slice(0, -1) + (m.sig.endsWith("0") ? "1" : "0");
  assert.equal(await reason({ ...m, sig: flipped }), "bad-sig");
});

test("domain confusion: a share signature over the same body never verifies as a release", async () => {
  const b = body();
  const shareSig = await signBytes(shareSignedBytes(b), K.release_A.seed);          // pocagi.share.v1 domain
  assert.equal(await reason({ ...b, sig: shareSig }), "bad-sig");
  // and the other direction: a release signature does not verify as a share
  const rel = await signBytes(signedBytes("release", b), K.release_A.seed);
  const { verifyBytes } = await import("../src/share/sign.js");
  assert.equal(await verifyBytes(shareSignedBytes(b), K.release_A.pk, rel), false);
  // a key-rotation signature cannot stand in for a manifest signature either
  const rot = await signBytes(signedBytes("keyrot", b), K.release_A.seed);
  assert.equal(await reason({ ...b, sig: rot }), "bad-sig");
});
test("domain confusion: a signature from the share author key (no role) is unknown-key", async () => {
  assert.equal(await reason(await good({ keyId: K.share_author.keyId }, K.share_author)), "unknown-key");
});

test("rollback, equivocation, idempotent restage, upgrade", async () => {
  const m = await good(), hash = await manifestHash(m);
  assert.equal(await reason(m, ctx({ installed: { build: B2, hash: hex(64, "e") } })), "ok");
  assert.equal(await reason(m, ctx({ installed: { build: "20261224000000", hash: hex(64, "e") } })), "rollback");
  const same = await verifyManifest(m, ctx({ installed: { build: B3, hash } }));
  assert.deepEqual([same.ok, same.same], [true, true]);
  // same build, different hash: equivocation, even though both are validly signed
  const other = await good({ createdAt: "2026-12-23T12:00:01Z" });
  assert.notEqual(await manifestHash(other), hash);
  const eq = await verifyManifest(other, ctx({ installed: { build: B3, hash } }));
  assert.equal(eq.reason, "equivocation");
});
test("min build floor", async () => {
  assert.equal(await reason(await good(), ctx({ minBuild: "20261223120001" })), "min-build");
  assert.equal(await reason(await good(), ctx({ minBuild: B3 })), "ok");
});
test("future build: more than 24 h ahead of now is refused, exactly 24 h is not", async () => {
  const at = (ms) => stamp(ms);
  const stamp = (ms) => new Date(ms).toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const ok = await good({ build: at(NOW + 24 * 3600e3), prev: null });
  const late = await good({ build: at(NOW + 24 * 3600e3 + 1000), prev: null });
  assert.equal(await reason(ok), "ok");
  assert.equal(await reason(late), "future");
  assert.equal(await reason(await good({ build: "99999999999999", prev: null })), "bad-shape"); // not a real date
  assert.equal(await reason(await good({ build: "20991231235959", prev: null })), "future");
  assert.equal(await reason(late, ctx({ now: new Date(NOW + 2 * 3600e3) })), "ok"); // Date works too
});
test("revoked build", async () => {
  assert.equal(await reason(await good(), ctx({ revoked: { builds: [B3], keys: [] } })), "revoked");
});
test("revoked key with validUntilBuild: builds up to it pass, later ones fail", async () => {
  const rv = { builds: [], keys: [{ keyId: K.release_A.keyId, validUntilBuild: B2 }] };
  assert.equal(await reason(await good(), ctx({ revoked: rv })), "revoked");
  const old = await good({ build: B2, prev: B1 });
  assert.equal(await reason(old, ctx({ revoked: rv })), "ok");
  assert.equal(await reason(await good(), ctx({ revoked: { builds: [], keys: [{ keyId: K.release_A.keyId }] } })), "revoked");
});

// ---------------------------------------------------------------- announcements

const ann = (over = {}, key = K.release_A) => signRecord("latest", {
  schema: "pocagi.latest/v1", build: B3, manifestHash: hex(64, "c"), keyId: key.keyId, ts: Math.floor(NOW / 1000) - 60, ...over,
}, key.seed);
const actx = (over = {}) => ({ active: activeKeys(state0()), installed: { build: B2, hash: hex(64, "d") }, staged: null, now: NOW, revoked: { builds: [], keys: [] }, ...over });
const areason = async (a, c) => { const r = await verifyAnnouncement(a, c ?? actx()); return r.ok ? "ok" : r.reason; };

test("announcement: good one verifies, from object or text", async () => {
  const a = await ann();
  assert.equal(await areason(a), "ok");
  assert.equal(await areason(JSON.stringify(a)), "ok");
});
test("announcement: refusals", async () => {
  const a = await ann();
  assert.equal(await areason("x".repeat(1025)), "too-big");
  assert.equal(await areason("{bad"), "bad-shape");
  assert.equal(await areason(await ann({ schema: "pocagi.latest/v2" })), "bad-shape");
  assert.equal(await areason({ ...a, sig: undefined }), "bad-shape");
  assert.equal(await areason({ ...a, build: "20261223120001" }), "bad-sig");
  assert.equal(await areason(await ann({}, K.release_B)), "unknown-key");
  assert.equal(await areason(await ann({ keyId: K.release_A.keyId }, K.release_B)), "bad-sig");
  assert.equal(await areason(await ann({ ts: Math.floor(NOW / 1000) + 24 * 3600 + 5 })), "ts-future");
  assert.equal(await areason(await ann({ ts: Math.floor(NOW / 1000) - 30 * 24 * 3600 - 5 })), "ts-old");
  assert.equal(await areason(a, actx({ installed: { build: B3, hash: hex(64, "c") } })), "not-newer");
  assert.equal(await areason(a, actx({ installed: { build: B3, hash: hex(64, "d") } })), "equivocation");
  assert.equal(await areason(a, actx({ staged: B3 })), "not-newer");
  assert.equal(await areason(await ann({ build: B1 })), "not-newer"); // replay of an old announcement
  assert.equal(await areason(a, actx({ revoked: { builds: [B3], keys: [] } })), "revoked");
  assert.equal(await areason(await ann({ build: "20991231235959" })), "future");
  assert.equal(await areason(a, actx({ installed: null })), "ok");
});
test("announcement: domain confusion with a manifest or share signature", async () => {
  const base = { schema: "pocagi.latest/v1", build: B3, manifestHash: hex(64, "c"), keyId: K.release_A.keyId, ts: Math.floor(NOW / 1000) };
  for (const kind of ["release", "keyrot", "revoke"]) {
    const sig = await signBytes(signedBytes(kind, base), K.release_A.seed);
    assert.equal(await areason({ ...base, sig }), "bad-sig", kind);
  }
  assert.equal(await areason({ ...base, sig: await signBytes(shareSignedBytes(base), K.release_A.seed) }), "bad-sig");
});

// ---------------------------------------------------------------- rotation and revoke records

const rot = (over = {}, key = K.rotation_A) => signRecord("keyrot", {
  schema: "pocagi.keyrot/v1", seq: 1, createdAt: "2027-03-01T10:00:00Z", add: [pin(K.release_B)], retire: [], keyId: key.keyId, ...over,
}, key.seed);
const rev = (over = {}, key = K.rotation_A) => signRecord("revoke", {
  schema: "pocagi.revoke/v1", seq: 1, createdAt: "2027-03-02T08:00:00Z", builds: [], keys: [], fallback: B2, reason: "test", keyId: key.keyId, ...over,
}, key.seed);

test("rotation: adds a release key, which then verifies manifests", async () => {
  const st = state0();
  assert.equal(await reason(await good({ keyId: K.release_B.keyId }, K.release_B), ctx({ active: activeKeys(st) })), "unknown-key");
  const r = await applyTrust(st, await rot());
  assert.equal(r.ok, true);
  assert.equal(r.state.maxRotSeq, 1);
  assert.equal(st.maxRotSeq, 0); assert.equal(st.added.length, 0);                 // input untouched
  assert.equal(await reason(await good({ keyId: K.release_B.keyId }, K.release_B), ctx({ active: activeKeys(r.state) })), "ok");
});
test("rotation: retire without validUntilBuild refuses all of that key's manifests; with it, up to that build", async () => {
  let r = await applyTrust(state0(), await rot({ retire: [K.release_A.keyId] }));
  assert.equal(await reason(await good({ build: B2, prev: B1 }), ctx({ active: activeKeys(r.state) })), "unknown-key");
  r = await applyTrust(state0(), await rot({ retire: [{ keyId: K.release_A.keyId, validUntilBuild: B2 }] }));
  assert.equal(await reason(await good({ build: B2, prev: B1 }), ctx({ active: activeKeys(r.state) })), "ok");
  assert.equal(await reason(await good(), ctx({ active: activeKeys(r.state) })), "key-retired");
});
test("rotation: a record that tries to add a rotation key is refused", async () => {
  const bad = await rot({ add: [{ keyId: K.release_C.keyId, pk: K.release_C.pk, role: "rotation" }] });
  const v = await verifyKeyRot(bad, state0());
  assert.equal(v.reason, "rotation-key-add");
  assert.equal((await applyTrust(state0(), bad)).ok, false);
  const sneaky = await rot({ add: [{ keyId: K.release_C.keyId, pk: K.release_C.pk, role: "Rotation" }] });
  assert.equal((await verifyKeyRot(sneaky, state0())).ok, false);
});
test("rotation: cannot retire or revoke the pinned rotation key", async () => {
  assert.equal((await verifyKeyRot(await rot({ add: [], retire: [K.rotation_A.keyId] }), state0())).reason, "rotation-key-retire");
  assert.equal((await verifyRevoke(await rev({ keys: [{ keyId: K.rotation_A.keyId }] }), state0())).reason, "rotation-key-revoke");
});
test("rotation: seq replay and out-of-order are refused", async () => {
  const r1 = await applyTrust(state0(), await rot({ seq: 3 }));
  assert.equal(r1.ok, true);
  const again = await verifyKeyRot(await rot({ seq: 3, add: [pin(K.release_C)] }), r1.state);
  assert.equal(again.reason, "replay");
  assert.equal((await verifyKeyRot(await rot({ seq: 2, add: [pin(K.release_C)] }), r1.state)).reason, "replay");
  assert.equal((await verifyRevoke(await rev({ seq: 3 }), r1.state)).reason, "replay"); // one counter for all records
  assert.equal((await verifyKeyRot(await rot({ seq: 4, add: [pin(K.release_C)] }), r1.state)).ok, true);
  // replaying the old record cannot bring a retired key back
  const r2 = await applyTrust(r1.state, await rot({ seq: 4, add: [], retire: [K.release_B.keyId] }));
  assert.equal((await applyTrust(r2.state, await rot({ seq: 3 }))).reason, "replay");
  assert.equal(activeKeys(r2.state).some((k) => k.keyId === K.release_B.keyId), false);
});
test("rotation and revoke: signer must be an active rotation key, and the signature must verify", async () => {
  assert.equal((await verifyKeyRot(await rot({}, K.release_A), state0())).reason, "unknown-key");        // release key cannot rotate
  assert.equal((await verifyRevoke(await rev({}, K.release_A), state0())).reason, "unknown-key");        // nor revoke
  assert.equal((await verifyKeyRot(await rot({ keyId: K.rotation_A.keyId }, K.release_A), state0())).reason, "bad-sig");
  const r = await rot();
  assert.equal((await verifyKeyRot({ ...r, seq: 2 }, state0())).reason, "bad-sig");
  assert.equal((await verifyRevoke(await signRecord("keyrot", { ...(await rev()), sig: undefined }, K.rotation_A.seed), state0())).reason, "bad-sig"); // keyrot sig on a revoke
});
test("rotation: shape refusals", async () => {
  const wrongId = await rot({ add: [{ keyId: "0".repeat(16), pk: K.release_B.pk, role: "release" }] });
  assert.equal((await verifyKeyRot(wrongId, state0())).reason, "bad-shape");
  const dup = await rot({ add: [pin(K.release_A)] });
  assert.equal((await verifyKeyRot(dup, state0())).reason, "bad-shape");
  assert.equal((await verifyKeyRot(await rot({ seq: 0 }), state0())).reason, "bad-shape");
  assert.equal((await verifyKeyRot(await rot({ add: "x" }), state0())).reason, "bad-shape");
  assert.equal((await verifyKeyRot(await rot({ add: [], retire: [], reason: "x".repeat(5000) }), state0())).reason, "too-big");
  assert.equal((await verifyKeyRot(null, state0())).reason, "bad-shape");
});

test("revoke: build, key with validUntilBuild, and installed-build effects", async () => {
  let st = markInstalled(state0(), { build: B3, keyId: K.release_A.keyId }, hex(64, "c"));
  const r = await applyTrust(st, await rev({ builds: [B3], keys: [{ keyId: K.release_A.keyId, validUntilBuild: B2 }] }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.effects, { kind: "revoke", evict: [B3], installedRevoked: true, fallback: B2 });
  const c = ctx({ active: activeKeys(r.state), revoked: r.state.revoked });
  assert.equal(await reason(await good(), c), "revoked");
  assert.equal(await reason(await good({ build: B2, prev: B1 }), c), "ok");
  assert.equal(await reason(await good({ build: "20261224000000", prev: B3 }), c), "revoked");
  assert.equal(activeKeys(r.state).find((k) => k.keyId === K.release_A.keyId).validUntilBuild, B2);
});
test("revoke: installed build signed by a key refused for it counts as revoked; an older one does not", async () => {
  const keyOnly = { keys: [{ keyId: K.release_A.keyId, validUntilBuild: B2 }] };
  let r = await applyTrust(markInstalled(state0(), { build: B3, keyId: K.release_A.keyId }, "h"), await rev(keyOnly));
  assert.equal(r.effects.installedRevoked, true);
  r = await applyTrust(markInstalled(state0(), { build: B2, keyId: K.release_A.keyId }, "h"), await rev(keyOnly));
  assert.equal(r.effects.installedRevoked, false);
  r = await applyTrust(state0(), await rev({ builds: [B1] }));
  assert.equal(r.effects.installedRevoked, false);
});
test("revoke: shape refusals", async () => {
  for (const over of [{ builds: ["x"] }, { builds: "x" }, { keys: [{ keyId: "bad" }] }, { keys: [{ keyId: K.release_A.keyId, validUntilBuild: "x" }] }, { fallback: "x" }]) {
    assert.equal((await verifyRevoke(await rev(over), state0())).reason, "bad-shape", JSON.stringify(over));
  }
});
test("applyTrust: unknown schema, input state never mutated", async () => {
  assert.equal((await applyTrust(state0(), { schema: "pocagi.release/v1" })).ok, false);
  assert.equal((await applyTrust(state0(), null)).ok, false);
  const st = state0(), snap = JSON.stringify(st);
  await applyTrust(st, await rot()); await applyTrust(st, await rev({ builds: [B1] }));
  assert.equal(JSON.stringify(st), snap);
});
test("markInstalled never lowers the build", () => {
  const st = markInstalled(state0(), { build: B3, keyId: "k" }, "h3");
  assert.equal(markInstalled(st, { build: B2, keyId: "k" }, "h2").installedBuild, B3);
  assert.equal(markInstalled(st, { build: "20270101000000", keyId: "k" }, "h4").installedHash, "h4");
});
test("sw.js REVOKED baked in at install is honoured from the start", async () => {
  const st = newTrustState({ pinned: PINS, revoked: { builds: [B3], keys: [] } });
  assert.equal(await reason(await good(), ctx({ revoked: st.revoked })), "revoked");
});

test("pins: keyId must match pk (fail closed)", async () => {
  assert.equal((await checkPins(PINS)).ok, true);
  assert.equal((await checkPins([{ ...PINS[0], keyId: K.release_B.keyId }])).ok, false);
  assert.equal((await checkPins([])).ok, false);
  assert.equal(await keyIdOf(K.release_A.pk), K.release_A.keyId);
});
test("verifiers never throw on hostile input", async () => {
  for (const x of [undefined, null, 1, "s", [], {}, { schema: "pocagi.release/v1" }, { files: null }]) {
    assert.equal((await verifyManifest(x, ctx())).ok, false);
    assert.equal(parseManifest(x).ok, false);
    assert.equal((await verifyAnnouncement(x, actx())).ok, false);
    assert.equal((await verifyKeyRot(x, state0())).ok, false);
    assert.equal((await verifyRevoke(x, state0())).ok, false);
  }
  assert.equal(toHex(new Uint8Array([1])), "01");
});

test("sw.sha256 is optional, shape-checked and covered by the signature", async () => {
  assert.equal(await reason(await good()), "ok"); // a manifest from before the field
  const m = await good({ sw: { sha256: hex(64, "8") } });
  assert.equal(await reason(m), "ok");
  assert.equal(await reason({ ...m, sw: { sha256: hex(64, "9") } }), "bad-sig");
  const { sw: _sw, ...stripped } = m;
  assert.equal(await reason(stripped), "bad-sig");
  for (const sw of [null, [], "x", {}, { sha256: 1 }, { sha256: "ab" }, { sha256: hex(64, "A") }, { sha256: hex(65, "a") }, { sha256: [hex(64, "a")] }]) {
    assert.equal(await reason(await good({ sw })), "bad-shape", JSON.stringify(sw));
  }
});
