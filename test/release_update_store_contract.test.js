// R3-update's fake store must match the real chunk store's committed() shape (store-fix API).
import test from "node:test";
import assert from "node:assert/strict";
import { createChunkStore } from "../src/release/store.js";
import { makeDisk, fakeCaches } from "./fixtures/release_store/fakes.js";
import { makeRelease, fakeStore, B_NEW } from "./release_update_helpers.mjs";

test("real store committed() matches the shape update.js is tested against", async () => {
  const r = await makeRelease(B_NEW);
  const disk = makeDisk(64 * 1024 * 1024);
  const real = createChunkStore({ caches: fakeCaches(disk), opfsRoot: null, estimate: disk.estimate, mobile: false });
  assert.equal((await real.beginStage(r.manifest, r.hash)).ok, true);
  for (const [h, bytes] of r.chunks) assert.equal(await real.put(h, bytes), true);
  await real.commitStage();

  const fake = fakeStore();
  fake.commits.push({ build: r.build, hash: r.hash, manifest: r.manifest });

  const got = await real.committed();
  const want = await fake.committed();
  assert.equal(got.length, 1);
  assert.equal(got[0].build, want[0].build);
  assert.equal(got[0].manifestHash, want[0].manifestHash);
  assert.deepEqual([...got[0].chunks].sort(), [...want[0].chunks].sort());
  assert.equal(typeof got[0].manifest, "string");
  assert.deepEqual(JSON.parse(got[0].manifest), JSON.parse(want[0].manifest));
  for (const h of got[0].chunks) assert.equal(await real.has(h), true);
});
