// R4 security review: build, deploy and wiring findings (docs/W4-security-review.md). todo = not fixed yet.
// Several are static checks of the scripts: the gap is a missing step, so there is nothing to execute.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadKeys } from "../scripts/release_manifest.mjs";
import { K, PINS, NOW, B_OLD, fakeStore, fakeSw } from "./release_update_helpers.mjs";
import { Updater } from "../src/release/update.js";
import { signRecord } from "../src/release/manifest.js";
import { ModelShare, sharedUploadSlots } from "../src/model_share.js";

const TODO = { todo: true };
const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("R4-03 a signed revoke record published on the origin reaches the service worker", TODO, async () => {
  const revoke = await signRecord("revoke", { schema: "pocagi.revoke/v1", seq: 1, createdAt: "2026-12-23T10:00:00Z", builds: [B_OLD], keys: [], keyId: K.rotation_A.keyId }, K.rotation_A.seed);
  const store = fakeStore();
  const sw = fakeSw({ store });
  const fetch = async (url) => (String(url).endsWith("release/revoke-1.json") ? new Response(JSON.stringify(revoke)) : new Response("", { status: 404 }));
  const u = new Updater({ pinned: PINS, store, sw, fetch, now: () => NOW, origin: "https://pocagi.test/" });
  await u.checkOrigin();
  assert.ok(sw.log.includes("trust-record"));
});

test("R4-05 build.sh pins the release keys into the page bundle too (else bootRelease is inert)", TODO, () => {
  assert.match(read("build.sh"), /pins --file "\$OUT_DIR\/webllm_bridge\.js"/);
});

test("R4-05 the hosting settings bridge is part of some page bundle", TODO, () => {
  assert.match(read("src/webllm_bridge.js") + read("build.sh") + read("package.json"), /hosting_settings/);
});

test("R4-06 a release build puts the signed manifest where sw.js install fetches it", TODO, () => {
  assert.match(read("scripts/release_hook.sh") + read("build.sh") + read("deploy.sh"), /(OUT_DIR|LOCAL_DIR|web_demo)[^\n]*\/release/);
});

test("R4-20 every committed test key is refused as a release pin", TODO, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "r4-"));
  const file = path.join(dir, "keys.json");
  const k = (x, role) => ({ keyId: x.keyId, pk: x.pk, role });
  fs.writeFileSync(file, JSON.stringify({ keys: [k(K.release_B, "release")] })); // its seed is in the repo
  try {
    await assert.rejects(loadKeys(file, { needRotation: false }), /TEST ONLY/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("R4-19 model_share counts its uploads against the shared slot counter", async () => {
  const slots = sharedUploadSlots();
  let release;
  const gate = new Promise((r) => (release = r));
  const share = new ModelShare({ listCachedShards: async () => [], readCached: () => gate });
  const sent = [];
  const ch = { readyState: "open", bufferedAmount: 0, send: (d) => sent.push(d) };
  share.addPeer("p", ch);
  const want = (id) => ch.onmessage({ data: JSON.stringify({ t: "want", id, url: "https://x/params_shard_0.bin" }) });
  slots.n += 1; // a channel-2 upload is in flight
  want(1);
  want(2);
  assert.equal(slots.n, 2);
  assert.ok(sent.some((d) => typeof d === "string" && JSON.parse(d).t === "busy" && JSON.parse(d).id === 2));
  release(null);
  await new Promise((r) => setTimeout(r, 5));
  slots.n -= 1;
  assert.equal(slots.n, 0);
});
