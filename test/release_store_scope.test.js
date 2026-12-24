// The page reads the chunk store the service worker writes: both must key it by the worker's registration scope.
import test from "node:test";
import assert from "node:assert/strict";
import { createChunkStore } from "../src/release/store.js";
import { storeScope } from "../src/release/update.js";
import { makeDisk, fakeCaches } from "./fixtures/release_store/fakes.js";
import { makeRelease, B_NEW } from "./release_update_helpers.mjs";

const SCOPE = "https://pocagi.example/";

test("a page store with the worker's scope sees what the worker committed", async () => {
  const r = await makeRelease(B_NEW);
  const disk = makeDisk(64 * 1024 * 1024);
  const caches = fakeCaches(disk);
  const sw = createChunkStore({ caches, opfsRoot: null, scope: SCOPE, estimate: disk.estimate, mobile: false });
  assert.equal((await sw.beginStage(r.manifest, r.hash)).ok, true);
  for (const [h, bytes] of r.chunks) assert.equal(await sw.put(h, bytes), true);
  await sw.commitStage();

  const page = createChunkStore({ caches, opfsRoot: null, scope: SCOPE, estimate: disk.estimate, mobile: false });
  assert.deepEqual((await page.committed()).map((b) => b.build), [String(r.build)]);
  const unscoped = createChunkStore({ caches, opfsRoot: null, estimate: disk.estimate, mobile: false });
  assert.deepEqual(await unscoped.committed(), [], "the default scope is a different set of keys: the bug this guards");
});

test("storeScope uses the registration's scope, else the page's folder", async () => {
  const reg = { navigator: { serviceWorker: { getRegistration: async () => ({ scope: SCOPE }) } }, location: { href: "https://x.test/a/b" } };
  assert.equal(await storeScope(reg), SCOPE);
  const none = { navigator: { serviceWorker: { getRegistration: async () => undefined } }, location: { href: "https://x.test/app/index.html" } };
  assert.equal(await storeScope(none), "https://x.test/app/");
  const broken = { navigator: { serviceWorker: { getRegistration: async () => { throw new Error("no"); } } }, location: { href: "https://x.test/" } };
  assert.equal(await storeScope(broken), "https://x.test/");
});
