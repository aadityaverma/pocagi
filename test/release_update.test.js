import { test } from "node:test";
import assert from "node:assert/strict";
import { signRecord } from "../src/release/manifest.js";
import { noticeText, sourceLabel, bootRelease } from "../src/release/update.js";
import { K, B_OLD, B_MID, B_NEW, B_NEWER, NOW, makeRelease, fakePeers, fakeHelia, fakeOrigin, setup, settle } from "./release_update_helpers.mjs";

const announce = (r, { key = K.release_A, ts = NOW / 1000, hash = r.hash, keyId = key.keyId } = {}) =>
  signRecord("latest", { schema: "pocagi.latest/v1", build: r.build, manifestHash: hash, keyId, ts }, key.seed);
const installedOf = async (build) => { const r = await makeRelease(build, { seed: 9 }); return { build, hash: r.hash }; };

test("a staged build, then switch-build and reload", async () => {
  const r = await makeRelease(B_NEW, { prev: B_OLD });
  const peers = fakePeers(r);
  const { u, sw, notices, store } = setup({ release: r, peers, installed: await installedOf(B_OLD) });
  sw.committed = []; // the running build is not in the committed list: its hash is unknown to the page
  const out = await u.onAnnouncement(await announce(r), { carrier: "peer" });
  assert.equal(out.ok, true);
  assert.equal(out.source, "peers");
  assert.deepEqual(sw.log.filter((t) => t !== "status"), ["stage-begin", "stage-commit"]);
  assert.equal(sw.committedSource, "peers");
  assert.equal(store.m.size, r.chunks.size);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].build, B_NEW);
  assert.match(notices[0].text, /from peers, verified/);
  assert.equal((await store.committed())[0].manifestHash, r.hash);
  assert.equal(u.committed()[0].build, B_NEW); // the sync callback BundlePeers needs
  const sw1 = await u.switchAndReload();
  assert.equal(sw1.ok, true);
  assert.equal(u.reloaded, true);
  assert.equal(sw.installedBuild, B_NEW);
  assert.equal(sw.log.at(-1), "switch-build");
});

test("no origin contact is needed when peers have everything", async () => {
  const r = await makeRelease(B_NEW);
  const origin = fakeOrigin([r]);
  const { u, notices } = setup({ release: r, peers: fakePeers(r), origin });
  const out = await u.onAnnouncement(await announce(r));
  assert.equal(out.ok, true);
  assert.deepEqual(origin.urls, []);
  assert.equal(notices[0].source, "peers");
});

test("a Helia hint works, and Helia serves chunks the peers lack, still without the origin", async () => {
  const r = await makeRelease(B_NEW);
  const origin = fakeOrigin([r]);
  const peers = fakePeers(r, { lack: new Set(r.chunks.keys()) });
  const helia = fakeHelia(r);
  const { u, notices } = setup({ release: r, peers, helia, origin });
  await u.onHint({ build: r.build, manifestHash: r.hash, from: "gossip" });
  await u.queue;
  assert.equal(notices.length, 1);
  assert.equal(helia.fetched.length, r.chunks.size);
  assert.deepEqual(origin.urls, []);
});

test("origin fallback when peers lack a chunk (per chunk); the notice says mixed", async () => {
  const r = await makeRelease(B_NEW);
  const [first] = [...r.chunks.keys()];
  const origin = fakeOrigin([r]);
  const { u, notices, sw } = setup({ release: r, peers: fakePeers(r, { lack: new Set([first]) }), origin });
  const out = await u.onAnnouncement(await announce(r));
  assert.equal(out.ok, true);
  assert.deepEqual(origin.urls, [`https://pocagi.test/release/chunk/${first}`]);
  assert.equal(notices[0].source, "mixed");
  assert.equal(sw.committedSource, "mixed");
});

test("with no peers at all the origin supplies manifest and chunks (source: origin)", async () => {
  const r = await makeRelease(B_NEW);
  const origin = fakeOrigin([r]);
  const { u, notices } = setup({ release: r, origin });
  assert.equal((await u.onAnnouncement(await announce(r))).ok, true);
  assert.equal(notices[0].source, "origin");
  assert.doesNotMatch(notices[0].text, /peers/);
});

test("a tampered chunk from a peer is refused, never stored, and fetched from the next source", async () => {
  const r = await makeRelease(B_NEW);
  const [bad] = [...r.chunks.keys()];
  const origin = fakeOrigin([r]);
  const peers = fakePeers(r, { tamper: new Set([bad]) });
  const marked = [];
  peers.reportBad = (h) => marked.push(h);
  const { u, store, events } = setup({ release: r, peers, origin });
  const out = await u.onAnnouncement(await announce(r));
  assert.equal(out.ok, true);
  assert.deepEqual(marked, [bad]);
  assert.ok(events.some((e) => e.t === "bad-chunk" && e.source === "peers" && e.hash === bad));
  assert.deepEqual(store.m.get(bad), r.chunks.get(bad)); // the good copy, from the origin
  assert.equal(u.stats.badChunks, 1);
});

test("a tampered chunk everywhere fails the update and stores nothing wrong", async () => {
  const r = await makeRelease(B_NEW);
  const [bad] = [...r.chunks.keys()];
  const { u, store, notices, sw } = setup({ release: r, peers: fakePeers(r, { tamper: new Set([bad]) }), origin: fakeOrigin([r], { tamper: new Set([bad]) }) });
  const out = await u.onAnnouncement(await announce(r));
  assert.equal(out.ok, false);
  assert.equal(out.reason, "chunk-unavailable");
  assert.equal(store.m.has(bad), false);
  assert.equal(notices.length, 0);
  assert.ok(!sw.log.includes("stage-commit"));
});

test("the sw reporting a bad chunk at commit: only that chunk is re-fetched, not from the peers again", async () => {
  const r = await makeRelease(B_NEW);
  const [bad] = [...r.chunks.keys()];
  const origin = fakeOrigin([r]);
  const peers = fakePeers(r);
  const { u, sw, notices } = setup({ release: r, peers, origin, sw: { corrupt: new Set([bad]) } });
  const out = await u.onAnnouncement(await announce(r));
  assert.equal(out.ok, true);
  assert.equal(sw.log.filter((t) => t === "stage-commit").length, 2);
  assert.equal(peers.calls.filter((h) => h === bad).length, 1); // second round skips the peers
  assert.deepEqual(origin.urls, [`https://pocagi.test/release/chunk/${bad}`]);
  assert.equal(notices.length, 1);
});

test("commit that keeps failing gives up after 3 rounds", async () => {
  const r = await makeRelease(B_NEW);
  const [bad] = [...r.chunks.keys()];
  const { u, sw, notices } = setup({ release: r, peers: fakePeers(r), origin: fakeOrigin([r]) });
  const orig = sw.request.bind(sw);
  sw.request = async (m) => (m.t === "stage-commit" ? (sw.log.push("stage-commit"), { ok: false, reason: "bad-chunk", bad: [bad], missing: [] }) : orig(m));
  const out = await u.onAnnouncement(await announce(r));
  assert.equal(out.reason, "commit-failed");
  assert.equal(sw.log.filter((t) => t === "stage-commit").length, 3);
  assert.equal(notices.length, 0);
});

test("an old signed build is refused (rollback), before any chunk is fetched", async () => {
  const old = await makeRelease(B_MID);
  const peers = fakePeers(old);
  const { u, sw, store } = setup({ release: old, peers, installed: await installedOf(B_NEW) });
  // the announcement path drops it as not newer ...
  const a = await u.onAnnouncement(await announce(old));
  assert.equal(a.ok, false);
  // ... and a lying hint that gets as far as the manifest is refused by verifyManifest
  const h = await u.consider({ build: old.build, manifestHash: old.hash, from: "liar", carrier: "have" });
  assert.equal(h.ok, false);
  assert.equal(store.puts, 0);
  assert.ok(!sw.log.includes("stage-begin"));
  assert.equal(peers.calls.length, 0);
});

test("an old build claiming to be newer is refused by the manifest check (rollback)", async () => {
  // installed build is newer than the manifest build, but the page believes (stale status) nothing is installed
  const old = await makeRelease(B_MID);
  const { u, sw, store } = setup({ release: old, peers: fakePeers(old), installed: await installedOf(B_NEW) });
  const orig = sw.request.bind(sw);
  sw.request = async (m) => (m.t === "status" ? { ok: true, installedBuild: null, committed: [] } : orig(m));
  const h = await u.consider({ build: old.build, manifestHash: old.hash, carrier: "have" });
  assert.equal(h.ok, false);
  assert.equal(h.reason, "rollback"); // the sw's own check
  assert.equal(store.puts, 0);
});

test("a manifest signed by a wrong key is refused", async () => {
  const wrong = await makeRelease(B_NEW, { key: K.release_B }); // release_B is not pinned
  const origin = fakeOrigin([wrong]);
  const { u, store, sw } = setup({ release: wrong, peers: fakePeers(wrong), origin });
  // the announcement itself fails (unknown key) ...
  assert.equal((await u.onAnnouncement(await announce(wrong, { key: K.release_B }))).ok, false);
  // ... and so does a manifest reached through an unsigned hint
  const h = await u.consider({ build: wrong.build, manifestHash: wrong.hash, carrier: "have" });
  assert.equal(h.ok, false);
  assert.equal(h.reason, "unknown-key");
  assert.equal(store.puts, 0);
  assert.ok(!sw.log.includes("stage-begin"));
});

test("a manifest claiming a pinned keyId but signed by another key is refused (bad-sig), both sources tried", async () => {
  const forged = await makeRelease(B_NEW, { signWith: K.release_B, keyId: K.release_A.keyId });
  const origin = fakeOrigin([forged]);
  const { u, store } = setup({ release: forged, peers: fakePeers(forged), origin });
  const h = await u.consider({ build: forged.build, manifestHash: forged.hash });
  assert.equal(h.ok, false);
  assert.equal(h.reason, "bad-sig");
  assert.equal(store.puts, 0);
  assert.equal(origin.urls.length, 1); // peers failed verification, the origin copy is the same forgery
});

test("a manifest that is not the announced one is refused", async () => {
  const real = await makeRelease(B_NEW, { seed: 1 });
  const other = await makeRelease(B_NEW, { seed: 2 }); // same build, different content, validly signed
  const liar = fakePeers(other);
  liar.getManifest = async () => structuredClone(other.manifest); // answers with its own manifest whatever was asked
  const { u, store } = setup({ release: other, peers: liar });
  const h = await u.consider({ build: real.build, manifestHash: real.hash });
  assert.equal(h.ok, false);
  assert.equal(h.reason, "hash-mismatch");
  assert.equal(store.puts, 0);
});

test("equivocation: same build as the one installed, different content, is refused", async () => {
  const mine = await makeRelease(B_NEW, { seed: 1 });
  const evil = await makeRelease(B_NEW, { seed: 2 });
  const { u, sw, store } = setup({ release: evil, peers: fakePeers(evil), installed: { build: B_NEW, hash: mine.hash } });
  sw.committed = [{ build: B_NEW, hash: mine.hash }];
  const a = await u.onAnnouncement(await announce(evil));
  assert.equal(a.ok, false);
  assert.equal(u.stats.equivocations, 1);
  const h = await u.consider({ build: B_NEW, manifestHash: evil.hash, carrier: "have" });
  assert.equal(h.ok, false);
  assert.equal(store.puts, 0);
  assert.ok(!sw.log.includes("stage-begin"));
});

test("equivocation between two hints for a new build: the first wins, the second is counted", async () => {
  const a = await makeRelease(B_NEW, { seed: 1 });
  const b = await makeRelease(B_NEW, { seed: 2 });
  const peers = fakePeers(a);
  const { u, notices } = setup({ release: a, peers });
  assert.equal((await u.onAnnouncement(await announce(a))).ok, true);
  const second = await u.onAnnouncement(await announce(b));
  assert.equal(second.ok, false);
  assert.equal(u.stats.equivocations, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].manifestHash, a.hash);
});

test("a revoked build is refused", async () => {
  const r = await makeRelease(B_NEW);
  const { u, store } = setup({ release: r, peers: fakePeers(r), extra: { revoked: { builds: [B_NEW], keys: [] } } });
  assert.equal((await u.onAnnouncement(await announce(r))).ok, false);
  const h = await u.consider({ build: r.build, manifestHash: r.hash });
  assert.equal(h.reason, "revoked");
  assert.equal(store.puts, 0);
});

test("announcements are only hints: unsigned, badly signed, stale and not-newer ones start nothing", async () => {
  const r = await makeRelease(B_NEW);
  const peers = fakePeers(r);
  const { u, sw } = setup({ release: r, peers, installed: await installedOf(B_NEW) });
  sw.committed = [];
  const good = await announce(r);
  const cases = [
    JSON.stringify({ ...good, sig: "0".repeat(128) }),
    "not json",
    JSON.stringify({ ...good, ts: 1 }),
    JSON.stringify(await announce(await makeRelease(B_OLD))),
  ];
  for (const c of cases) assert.equal((await u.onAnnouncement(c)).ok, false);
  assert.equal(peers.manifests, 0);
  assert.ok(!sw.log.includes("stage-begin"));
  assert.equal(u.stats.dropped, cases.length);
});

test("a refused (build, hash) is not retried; the same hint twice stages once", async () => {
  const r = await makeRelease(B_NEW);
  const peers = fakePeers(r);
  const { u, notices } = setup({ release: r, peers });
  const [a, b] = await Promise.all([u.onAnnouncement(await announce(r)), u.onAnnouncement(await announce(r))]);
  assert.equal([a, b].filter((x) => x.ok).length, 1);
  assert.equal(notices.length, 1);
  assert.equal(peers.manifests, 1);
});

test("an unreachable origin is retried later, a refused build is not", async () => {
  const r = await makeRelease(B_NEW);
  let t = NOW;
  const { u } = setup({ release: r, origin: fakeOrigin([r], { down: true }), extra: { now: () => t } });
  assert.equal((await u.consider({ build: r.build, manifestHash: r.hash })).reason, "origin-unreachable");
  assert.equal((await u.consider({ build: r.build, manifestHash: r.hash })).reason, "duplicate");
  t += 61_000;
  assert.equal((await u.consider({ build: r.build, manifestHash: r.hash })).reason, "origin-unreachable");
});

test("checkOrigin reads latest.json and stages from it; a manifest over the wire is verified", async () => {
  const r = await makeRelease(B_NEWER);
  const latest = JSON.stringify(await announce(r));
  const origin = fakeOrigin([r]);
  const inner = origin.fetch;
  origin.fetch = async (url, init) => (String(url).endsWith("/release/latest.json")
    ? (origin.urls.push(String(url)), { ok: true, status: 200, text: async () => latest })
    : inner(url, init));
  const { u, notices } = setup({ release: r, origin });
  const out = await u.checkOrigin();
  assert.equal(out.ok, true);
  assert.equal(notices.length, 1);
});

test("the sw's own stage-begin refusal is reported and stops the update", async () => {
  const r = await makeRelease(B_NEW);
  const { u, sw, store } = setup({ release: r, peers: fakePeers(r) });
  const orig = sw.request.bind(sw);
  sw.request = async (m) => (m.t === "stage-begin" ? { ok: false, reason: "quota" } : orig(m));
  const out = await u.onAnnouncement(await announce(r));
  assert.equal(out.reason, "quota");
  assert.equal(store.puts, 0);
});

test("a `staged` push from the sw (another tab) shows the notice once", async () => {
  const r = await makeRelease(B_NEW);
  const { u, sw, notices } = setup({ release: r });
  sw.committed = [{ build: B_NEW, hash: r.hash }];
  sw.push({ t: "staged", build: B_NEW, manifestHash: r.hash, source: "peers" });
  sw.push({ t: "staged", build: B_NEW, manifestHash: r.hash, source: "peers" });
  await settle(20);
  assert.equal(notices.length, 1);
});

test("peers.onHave starts an update; BundlePeers gets its committed() callback", async () => {
  const r = await makeRelease(B_NEW);
  const peers = fakePeers(r);
  const { u, notices } = setup({ release: r, peers });
  peers.onHave({ peerId: "p1", builds: new Map([[B_NEW, r.hash]]) });
  await settle(30);
  await u.queue;
  assert.equal(notices.length, 1);
  assert.equal(typeof u.committed, "function");
  assert.ok(Array.isArray(u.committed()));
});

test("seeding: fetched chunks go to Helia after the commit when seeding is on", async () => {
  const r = await makeRelease(B_NEW);
  const helia = fakeHelia(r, { have: false });
  const { u } = setup({ release: r, peers: fakePeers(r), helia, extra: { seed: () => true } });
  assert.equal((await u.onAnnouncement(await announce(r))).ok, true);
  await settle();
  assert.equal(helia.provided.length, r.chunks.size);
});

test("text and bootstrap: the notice marks peers; bootRelease is inert without pins", () => {
  assert.match(noticeText("peers"), /from peers, verified/);
  assert.doesNotMatch(noticeText("origin"), /from peers/);
  assert.equal(sourceLabel(new Set(["helia"])), "peers");
  assert.equal(sourceLabel(new Set(["peers", "origin"])), "mixed");
  assert.equal(bootRelease({ navigator: { serviceWorker: {} } }), null); // no pins in this build
  assert.equal(bootRelease({ navigator: {} }, { pinned: [{ keyId: "x" }], build: "20261223100000" }), null); // no service worker
  assert.equal(bootRelease({ navigator: { serviceWorker: {} } }, { pinned: [{ keyId: "x" }], build: "dev" }), null); // unstamped
});
