// The pin step stamps the verified revoke list into sw.js (R0 7.2), so revokes survive a rotation-key change.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import * as R from "../scripts/release_manifest.mjs";
import { signRecord } from "../src/release/manifest.js";
import { createStaging } from "../src/pwa/staging.js";
import { fresh } from "./fixtures/release_build/keys.mjs";
import { setup, makeRelease, K, pin, SCOPE, OWN, NEW1, NEW2, MIN, NOW, PINS } from "./fixtures/pwa/harness.js";

const TOOL = fileURLToPath(new URL("../scripts/release_manifest.mjs", import.meta.url));
const SW = buildSync({ entryPoints: [fileURLToPath(new URL("../src/pwa/sw.js", import.meta.url))], bundle: true, format: "iife", write: false }).outputFiles[0].text;
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-revoked-"));
const entry = ({ keyId, pk, role }) => ({ keyId, pk, role });
const revoke = (seq, key, over = {}) => signRecord("revoke", { schema: "pocagi.revoke/v1", seq, createdAt: "2026-12-23T10:00:00Z", builds: [], keys: [], keyId: key.keyId, ...over }, key.seed);
const stampedIn = (text) => JSON.parse(/\{"builds":\[[^\]]*\],"keys":\[[^\]]*\]\}/.exec(text)[0]);

async function project({ records = [], past = [], pastKeys = [], keys } = {}) {
  const dir = tmp();
  const keysFile = path.join(dir, "keys.json");
  fs.writeFileSync(keysFile, JSON.stringify({ keys: [entry(keys.release), entry(keys.rotation)], minBuild: MIN, pastRotationKeys: pastKeys.map(({ keyId, pk }) => ({ keyId, pk })) }));
  fs.mkdirSync(path.join(dir, "past"));
  for (const r of records) fs.writeFileSync(path.join(dir, `revoke-${r.seq}.json`), JSON.stringify(r));
  for (const r of past) fs.writeFileSync(path.join(dir, "past", `revoke-${r.seq}.json`), JSON.stringify(r));
  const sw = path.join(dir, "sw.js");
  fs.writeFileSync(sw, SW);
  const env = { ...process.env };
  delete env.POCAGI_RELEASE_RECORDS;
  const pins = () => spawnSync(process.execPath, [TOOL, "pins", "--file", sw, "--keys", keysFile], { encoding: "utf8", env });
  return { dir, keysFile, sw, pins };
}

test("pins stamps the union of the verified revoke records into the sw.js bundle", async () => {
  assert.ok(SW.includes("__REVOKED__"), "the unpinned bundle has the placeholder");
  const keys = await fresh();
  const p = await project({ keys, records: [
    await revoke(1, keys.rotation, { builds: [NEW2] }),
    await revoke(3, keys.rotation, { builds: [NEW1, NEW2], keys: [{ keyId: "0".repeat(16), validUntilBuild: OWN }] }),
  ] });
  const r = p.pins();
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(p.sw, "utf8");
  assert.ok(!text.includes("__REVOKED__"));
  new Function(text); // still parses
  assert.deepEqual(stampedIn(text), { builds: [NEW1, NEW2], keys: [{ keyId: "0".repeat(16), validUntilBuild: OWN }] });
});

test("pins with no records stamps an empty list", async () => {
  const p = await project({ keys: await fresh() });
  assert.equal(p.pins().status, 0);
  assert.deepEqual(stampedIn(fs.readFileSync(p.sw, "utf8")), { builds: [], keys: [] });
});

test("pins refuses a forged record, and one by an unlisted rotation key, and leaves sw.js alone", async () => {
  const keys = await fresh(), old = (await fresh()).rotation;
  const forged = { ...(await revoke(1, keys.rotation, { builds: [NEW1] })), builds: [NEW2] };
  for (const [record, why] of [[forged, /bad-sig/], [await revoke(1, old, { builds: [NEW1] }), /unknown-key.*pastRotationKeys/], [await revoke(1, keys.release, { builds: [NEW1] }), /unknown-key/]]) {
    const p = await project({ keys, records: [record] });
    const r = p.pins();
    assert.equal(r.status, 1);
    assert.match(r.stderr, why);
    assert.equal(fs.readFileSync(p.sw, "utf8"), SW);
  }
});

test("a revoke signed by a replaced rotation key is still stamped, from past/ and pastRotationKeys", async () => {
  const keys = await fresh(), old = (await fresh()).rotation;
  const p = await project({ keys, pastKeys: [old], past: [await revoke(1, old, { builds: [NEW1] })], records: [await revoke(1, keys.rotation, { builds: [NEW2] })] });
  const r = p.pins();
  assert.equal(r.status, 0, r.stderr);
  const text = fs.readFileSync(p.sw, "utf8");
  assert.deepEqual(stampedIn(text).builds, [NEW1, NEW2]);
  assert.ok(!R.pinsIn(text).some((k) => k.keyId === old.keyId), "a past key is never pinned");
});

test("the stamped list keeps a build revoked after the rotation key is replaced", async () => {
  const e = await setup({ own: await makeRelease(OWN) });
  const record = await revoke(1, K.rotation_A, { builds: [NEW1] });
  assert.equal((await e.send({ t: "trust-record", record })).ok, true);

  const dir = tmp();
  fs.writeFileSync(path.join(dir, "revoke-1.json"), JSON.stringify(record));
  const stamped = await R.loadRevoked(dir, { keys: PINS });
  const text = R.substitutePins(SW, { keys: PINS }, MIN, stamped);
  const next = [pin(K.release_A), { ...pin(K.release_C), role: "rotation" }];
  const release = await makeRelease(NEW1);
  const worker = async (revoked) => {
    const s = createStaging({ caches: e.caches, store: e.store, trust: e.trust, pins: next, minBuild: MIN, revoked, ownBuild: OWN, scope: SCOPE, now: () => NOW, fetch: async () => new Response("", { status: 404 }) });
    await s.init();
    return s.handleMessage({ v: 1, t: "stage-begin", manifest: release.manifest }, { type: "window", url: SCOPE });
  };
  assert.equal((await worker({ builds: [], keys: [] })).ok, true, "without the stamp the revoke is forgotten");
  const refused = await worker(stampedIn(text));
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "revoked");
});

test("loadKeys refuses a past rotation key that is still pinned", async () => {
  const keys = await fresh();
  const p = await project({ keys, pastKeys: [keys.rotation] });
  await assert.rejects(R.loadKeys(p.keysFile), /still pinned/);
});

test("check-publish refuses a sw.js stamped before a published revoke record existed", async () => {
  const keys = await fresh();
  const build = "20261223120000";
  const dir = tmp(), rec = tmp();
  const keysFile = path.join(rec, "keys.json");
  fs.writeFileSync(keysFile, JSON.stringify({ keys: [entry(keys.release), entry(keys.rotation)], minBuild: MIN }));
  fs.writeFileSync(path.join(dir, "index.html"), `<script src="a.js?v=${build}"></script>`);
  fs.writeFileSync(path.join(dir, "a.js"), "a()");
  const loaded = await R.loadKeys(keysFile);
  const swText = (revoked) => R.substitutePins(`const B="${build}";const P=__PINNED_KEYS__;const V=__REVOKED__;`, loaded, MIN, revoked);
  fs.writeFileSync(path.join(dir, "sw.js"), swText());
  const m = await R.signManifest(await R.buildManifest(dir, { keysFile, build }), keys.release.seed, loaded);
  const manifestFile = path.join(rec, "m.json"), latestFile = path.join(rec, "latest.json");
  fs.writeFileSync(manifestFile, R.manifestText(m));
  fs.writeFileSync(latestFile, JSON.stringify(await R.signAnnouncement(m, keys.release.seed, loaded)));
  fs.writeFileSync(path.join(rec, "revoke-1.json"), JSON.stringify(await revoke(1, keys.rotation, { builds: [NEW1] })));
  await R.publishRelease(dir, { manifestFile, latestFile, keys: loaded, recordsDir: rec });
  await assert.rejects(R.checkPublished(dir, build), /REVOKED does not cover/);
  fs.writeFileSync(path.join(dir, "sw.js"), swText(await R.loadRevoked(rec, loaded)));
  // a repinned sw.js is new bytes: the manifest that recorded the old ones has to be signed and published again
  await assert.rejects(R.checkPublished(dir, build), /sw\.js: sha256/);
  const again = await R.signManifest(await R.buildManifest(dir, { keysFile, build }), keys.release.seed, loaded);
  fs.writeFileSync(manifestFile, R.manifestText(again));
  fs.writeFileSync(latestFile, JSON.stringify(await R.signAnnouncement(again, keys.release.seed, loaded)));
  await R.publishRelease(dir, { manifestFile, latestFile, keys: loaded, recordsDir: rec });
  assert.deepEqual(await R.checkPublished(dir, build), { pinned: true });
});
