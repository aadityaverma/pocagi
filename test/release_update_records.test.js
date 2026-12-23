// R4-03: rotation and revoke records reach the page and are relayed to the service worker.
import { test } from "node:test";
import assert from "node:assert/strict";
import { signRecord } from "../src/release/manifest.js";
import { RECORDS_KEY } from "../src/release/update.js";
import { BundlePeers } from "../src/release/peer.js";
import { HeliaRelease } from "../src/release/helia.js";
import { K, B_OLD, B_NEW, NOW, makeRelease, fakePeers, fakeOrigin, setup, settle } from "./release_update_helpers.mjs";

const at = "2026-12-23T10:00:00Z";
const revoke = (seq, over = {}) => signRecord("revoke", { schema: "pocagi.revoke/v1", seq, createdAt: at, builds: [B_OLD], keys: [], keyId: K.rotation_A.keyId, ...over }, K.rotation_A.seed);
const keyrot = (seq) => signRecord("keyrot", { schema: "pocagi.keyrot/v1", seq, createdAt: at, add: [{ keyId: K.release_B.keyId, pk: K.release_B.pk, role: "release" }], retire: [], keyId: K.rotation_A.keyId }, K.rotation_A.seed);

/** An origin serving `records` by name; everything else is fakeOrigin. */
function originWith(records, releases = []) {
  const o = fakeOrigin(releases);
  const inner = o.fetch;
  o.records = records;
  o.fetch = async (url, init) => {
    const name = String(url).split("/release/")[1];
    if (!o.records[name]) return inner(url, init);
    o.urls.push(String(url));
    return new Response(JSON.stringify(o.records[name]));
  };
  return o;
}
/** setup() with a worker that accepts records, keeping what it was sent. */
function withSw(opts = {}) {
  const s = setup(opts);
  s.relayed = [];
  const inner = s.sw.request.bind(s.sw);
  s.sw.request = async (m) => (m.t === "trust-record" ? (s.relayed.push(m), { ok: true }) : inner(m));
  return s;
}
const memory = () => { const m = new Map(); return { m, getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };

test("records are fetched in seq order, verified, relayed with `trust-record`, and only new ones asked for later", async () => {
  const origin = originWith({ "keyrot-1.json": await keyrot(1), "revoke-3.json": await revoke(3) });
  const { u, relayed } = withSw({ origin });
  assert.deepEqual(await u.syncRecords(), { ok: true, applied: 2 });
  assert.deepEqual(relayed.map((m) => [m.t, m.record.seq]), [["trust-record", 1], ["trust-record", 3]]);
  assert.ok(u.active().some((k) => k.keyId === K.release_B.keyId));
  assert.deepEqual(u.trustState.revoked.builds, [B_OLD]);
  origin.urls.length = 0;
  assert.deepEqual(await u.syncRecords(), { ok: true, applied: 0 });
  assert.equal(origin.urls.length, 8); // seq 4..7, two names each
  assert.equal(relayed.length, 2);
});

test("a forged, mislabelled or wrong-seq record is neither applied nor relayed", async () => {
  const forged = { ...(await revoke(1)), builds: [B_NEW] };
  const origin = originWith({ "revoke-1.json": forged, "keyrot-2.json": await revoke(2), "revoke-3.json": await revoke(9) });
  const { u, relayed } = withSw({ origin });
  await u.syncRecords();
  assert.equal(relayed.length, 0);
  assert.equal(u.trustState.maxRotSeq, 0);
});

test("checkOrigin applies records before latest.json, so a build signed by a rotated-in key is taken", async () => {
  const rel = await makeRelease(B_NEW, { key: K.release_B });
  const latest = await signRecord("latest", { schema: "pocagi.latest/v1", build: B_NEW, manifestHash: rel.hash, keyId: K.release_B.keyId, ts: NOW / 1000 }, K.release_B.seed);
  const origin = originWith({ "keyrot-1.json": await keyrot(1), "latest.json": latest }, [rel]);
  const { u, sw } = withSw({ origin });
  await u.checkOrigin(); // the fake worker knows only the pins, so it refuses afterwards
  assert.ok(sw.log.includes("stage-begin"), "announcement and manifest passed the page's checks");
});

test("an unreachable worker gets the record on a later poll; kept records survive a reload and a silent origin", async () => {
  const storage = memory();
  const origin = originWith({ "revoke-1.json": await revoke(1) });
  const first = withSw({ origin, extra: { storage } });
  const relay = first.sw.request;
  first.sw.request = async (m) => { if (m.t === "trust-record") throw new Error("no controller"); return relay(m); };
  await first.u.syncRecords();
  assert.deepEqual(first.u.trustState.revoked.builds, [B_OLD]); // the page refuses it already
  assert.equal(first.relayed.length, 0);
  first.sw.request = relay;
  await first.u.syncRecords();
  assert.equal(first.relayed.length, 1);

  const second = withSw({ origin: originWith({}), extra: { storage } });
  await second.u.syncRecords();
  assert.deepEqual(second.u.trustState.revoked.builds, [B_OLD]);
  assert.equal(second.relayed.length, 1);

  storage.m.set(RECORDS_KEY, JSON.stringify([{ ...(await revoke(2)), builds: [B_NEW] }])); // tampered
  const third = withSw({ origin: originWith({}), extra: { storage } });
  await third.u.syncRecords();
  assert.deepEqual(third.u.trustState.revoked.builds, []);
});

test("a worker that already has a record answers `replay`; the page still applies it", async () => {
  const { u, sw } = setup({ origin: originWith({ "revoke-1.json": await revoke(1) }) });
  const inner = sw.request.bind(sw);
  sw.request = async (m) => (m.t === "trust-record" ? { ok: false, reason: "replay" } : inner(m));
  await u.syncRecords();
  assert.deepEqual(u.trustState.revoked.builds, [B_OLD]);
});

test("gossip records: from a peer announce frame, verified, earlier numbers fetched first", async () => {
  const origin = originWith({ "keyrot-1.json": await keyrot(1) });
  const hub = new BundlePeers({ store: {}, committed: () => [] });
  const { u, relayed } = withSw({ origin, peers: hub });
  let recv;
  hub.addPeer("p", { send() {}, close() {}, isOpen: () => true, drain: async () => {}, onMessage: (fn) => { recv = fn; }, onOpen() {}, onClose() {} });
  const rec = await revoke(2, { reason: "x".repeat(1500) }); // over the 1 KiB announcement limit, under 4 KiB
  recv(JSON.stringify({ t: "announce", msg: rec }));
  await settle(50);
  assert.deepEqual(relayed.map((m) => m.record.seq), [1, 2]);
  assert.equal((await u.handleRecord(rec)).reason, "replay");
  origin.urls.length = 0;
  assert.equal((await u.handleRecord({ ...(await revoke(50)), builds: [B_NEW] })).reason, "bad-sig");
  assert.equal(origin.urls.length, 0, "an unverified record causes no request");
  assert.equal((await u.handleRecord("not json")).reason, "bad-shape");
});

test("Helia gossip hands records to the updater", async () => {
  const got = [];
  let push;
  new HeliaRelease({ node: { subscribe: (_t, fn) => { push = fn; } }, trust: () => ({ active: [] }), onRecord: (r) => got.push(r) });
  const rec = await revoke(1, { reason: "x".repeat(1500) });
  push(JSON.stringify(rec), "peer");
  push("x".repeat(5000), "peer");
  await settle();
  assert.deepEqual(got, [rec]);
});

test("a revoke withdraws the notice of a staged build and the build is refused from then on", async () => {
  const rel = await makeRelease(B_NEW);
  const { u } = withSw({ peers: fakePeers(rel) });
  await u.consider({ build: B_NEW, manifestHash: rel.hash });
  assert.equal(u.staged.build, B_NEW);
  await u.handleRecord(await revoke(1, { builds: [B_NEW] }));
  assert.equal(u.staged, null);
  assert.equal((await u.check(rel.manifest)).reason, "revoked");
});
