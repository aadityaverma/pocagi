import { test } from "node:test";
import assert from "node:assert/strict";
import { CHECK_ALARM, RECHECK_ALARM } from "../extension/src/core.js";
import { BUILD, OLDER, NEWER, NOW, fresh, release, revocation, fakeApi, fakeSite, setup, swText, sha } from "./extension_helpers.mjs";

const keys = await fresh();

test("a signed release whose sw.js matches is ok, with no badge", async () => {
  const rel = await release(keys);
  const site = fakeSite(rel.served);
  const { core, api } = setup(keys, site);
  const r = await core.check();
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.equal(r.build, BUILD);
  assert.equal(r.keyId, keys.release.keyId);
  assert.equal(api.badge.text, "");
  assert.ok(site.log.includes("sw.js") && site.log.includes(`sw.js?v=${BUILD}`));
  core.schedule();
  assert.equal(api.created.at(-1).name, CHECK_ALARM);
});

test("a different sw.js is flagged, badge and stored warning, until a check passes", async () => {
  const rel = await release(keys);
  const site = fakeSite(new Map(rel.served).set("sw.js", Buffer.from(swText(BUILD, "steal();"))));
  const { core, api } = setup(keys, site);
  const r = await core.check();
  assert.equal(r.status, "mismatch");
  assert.equal(r.reason, "sw-mismatch");
  assert.equal(api.badge.text, "!");
  assert.ok(api.created.some((a) => a.name === RECHECK_ALARM));
  assert.equal((await core.status()).warning.status, "mismatch");

  site.down = true; // going offline does not clear it
  assert.equal((await core.check()).status, "unreachable");
  assert.equal(api.badge.text, "!");
  assert.equal((await core.status()).warning.status, "mismatch");

  site.down = false;
  site.served = rel.served;
  assert.equal((await core.check()).status, "ok");
  assert.equal(api.badge.text, "");
  assert.equal((await core.status()).warning, null);
});

test("sw.js differing only under its ?v= spelling, or missing, is a mismatch", async () => {
  const rel = await release(keys);
  const site = fakeSite(new Map(rel.served).set(`sw.js?v=${BUILD}`, Buffer.from("evil")));
  const { core } = setup(keys, site);
  const r = await core.check();
  assert.deepEqual([r.status, r.detail], ["mismatch", `sw.js?v=${BUILD}`]);
  site.served = new Map(rel.served);
  site.served.delete("sw.js");
  assert.equal((await core.check()).status, "mismatch");
});

test("a deploy in progress is accepted only against the next build's signed manifest", async () => {
  const [a, b] = [await release(keys), await release(keys, { build: NEWER })];
  const served = new Map([...a.served, [`release/manifest-${NEWER}.json`, b.served.get(`release/manifest-${NEWER}.json`)], ["sw.js", b.worker]]);
  const r = await setup(keys, fakeSite(served)).core.check();
  assert.deepEqual([r.status, r.build, r.pendingBuild], ["ok", BUILD, NEWER]);
  served.delete(`release/manifest-${NEWER}.json`);
  assert.equal((await setup(keys, fakeSite(served)).core.check()).status, "mismatch");
});

test("a release signed by a key that is not pinned is refused", async () => {
  const other = await fresh();
  const rel = await release(keys, { signer: other.release });
  const { core, api } = setup(keys, fakeSite(rel.served));
  const r = await core.check();
  assert.deepEqual([r.status, r.reason], ["refused", "unknown-key"]);
  assert.equal(api.badge.text, "!");
  assert.equal((await core.status()).accepted, null);
});

test("a manifest tampered after signing is refused", async () => {
  const rel = await release(keys);
  const m = structuredClone(rel.manifest);
  m.sw.sha256 = "0".repeat(64);
  rel.served.set(`release/manifest-${BUILD}.json`, Buffer.from(JSON.stringify(m)));
  const r = await setup(keys, fakeSite(rel.served)).core.check();
  assert.deepEqual([r.status, r.reason], ["refused", "bad-sig"]);
});

test("an older release after a newer one is a rollback and is refused", async () => {
  const [old, cur] = [await release(keys, { build: OLDER }), await release(keys)];
  const site = fakeSite(cur.served);
  const { core } = setup(keys, site);
  assert.equal((await core.check()).status, "ok");
  site.served = old.served;
  const r = await core.check();
  assert.deepEqual([r.status, r.reason], ["refused", "rollback"]);
  assert.equal((await core.status()).accepted.build, BUILD);
});

test("the same build with different content is equivocation; a build below the floor is refused", async () => {
  const [a, b] = [await release(keys), await release(keys, { files: { "app.js": "other" } })];
  const site = fakeSite(a.served);
  const { core } = setup(keys, site);
  await core.check();
  site.served = b.served;
  assert.equal((await core.check()).reason, "equivocation");
  const low = await setup(keys, fakeSite(a.served), { minBuild: NEWER }).core.check();
  assert.equal(low.reason, "min-build");
});

test("a signed revoke record from the origin refuses the build and lifts the floor", async () => {
  const [old, cur] = [await release(keys, { build: OLDER }), await release(keys)];
  const site = fakeSite(cur.served);
  const { core } = setup(keys, site);
  await core.check();
  const record = Buffer.from(JSON.stringify(await revocation(keys, { builds: [BUILD] })));
  site.served = new Map(cur.served).set("release/revoke-1.json", record);
  assert.equal((await core.check()).reason, "revoked");
  site.served = old.served; // the records are remembered even when the origin stops serving them
  const r = await core.check();
  assert.deepEqual([r.status, r.build], ["ok", OLDER]);
  site.served = cur.served;
  assert.equal((await core.check()).reason, "revoked");
});

test("sw.sha256 as `build` writes it: green on a match, flagged when the served sw.js differs", async () => {
  const rel = await release(keys);
  assert.deepEqual(rel.manifest.sw, { sha256: sha(rel.worker) });
  const site = fakeSite(rel.served);
  const { core, api } = setup(keys, site);
  const r = await core.check();
  assert.deepEqual([r.status, r.swSha256, api.badge.text], ["ok", sha(rel.worker), ""]);
  site.served = new Map(rel.served).set("sw.js", Buffer.concat([rel.worker, Buffer.from(" ")]));
  assert.deepEqual([(await core.check()).status, api.badge.text], ["mismatch", "!"]);
});

test("a manifest with no sw entry is unverified, not ok", async () => {
  const rel = await release(keys, { sw: false });
  const { core, api } = setup(keys, fakeSite(rel.served));
  const r = await core.check();
  assert.deepEqual([r.status, r.reason], ["unverified", "no-sw-entry"]);
  assert.equal(api.badge.text, "?");
});

test("a latest.json older than 30 days still works; withdrawn release files are flagged", async () => {
  const rel = await release(keys, { ts: NOW / 1000 - 40 * 86400 });
  const site = fakeSite(rel.served);
  const { core } = setup(keys, site);
  assert.equal((await core.check()).status, "ok");
  site.served = new Map([["sw.js", rel.worker]]);
  assert.deepEqual([(await core.check()).status, (await core.status()).warning.reason], ["refused", "no-release"]);
});

test("unpinned builds and a missing host permission never report ok", async () => {
  const rel = await release(keys);
  assert.equal((await setup(keys, fakeSite(rel.served), { pins: [] }).core.check()).reason, "no-pins");
  const site = fakeSite(rel.served);
  const r = await setup(keys, site, { api: fakeApi({ permitted: false }) }).core.check();
  assert.equal(r.status, "no-permission");
  assert.deepEqual(site.log, []);
});
