import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createChunkStore, detectMobile, cacheBackend, CHUNK_CACHE,
} from '../src/release/store.js';
import {
  makeDisk, fakeCaches, fakeOpfsRoot, makeRelease, putAll, sha, bytesOf,
} from './fixtures/release_store/fakes.js';

const KB = 1024;
function setup(over = {}) {
  const disk = makeDisk(over.quota ?? 10_000 * KB);
  const caches = fakeCaches(disk);
  const evictions = [];
  const store = createChunkStore({
    caches, opfsRoot: null, estimate: disk.estimate, mobile: false,
    onEvict: (e) => evictions.push(e), ...over.opts,
  });
  return { disk, caches, store, evictions };
}
const rel = (build, seed, size = 3000) => makeRelease(build, [{ path: 'a.bin', size, seed }]);
async function commit(store, r) {
  assert.equal((await store.beginStage(r.manifest)).ok, true);
  await putAll(store, r);
  return store.commitStage();
}

for (const kind of ['cache', 'opfs']) {
  test(`put/get round trip (${kind})`, async () => {
    const disk = makeDisk(1000 * KB);
    const store = createChunkStore({
      caches: kind === 'cache' ? fakeCaches(disk) : null,
      opfsRoot: kind === 'opfs' ? fakeOpfsRoot(disk) : null,
      estimate: disk.estimate, mobile: false,
    });
    assert.equal(store.backendKind, kind);
    const b = bytesOf('hello', 500), h = sha(b);
    assert.equal(await store.has(h), false);
    assert.equal(await store.get(h), null);
    assert.equal(await store.put(h, b), true);
    assert.equal(await store.put(h, b), false); // already held
    assert.equal(await store.has(h), true);
    assert.deepEqual(await store.get(h), b);
    assert.deepEqual(await store.get(h, { verify: true }), b);
    assert.equal(await store.delete(h), true);
    assert.equal(await store.has(h), false);
  });
}

test('chunks live in the pocagi-shell-chunks cache under __pocagi/chunk/<sha256>', async () => {
  const { store, caches } = setup();
  const b = bytesOf('x', 10), h = sha(b);
  await store.put(h, b);
  const keys = (await (await caches.open(CHUNK_CACHE)).keys()).map((k) => k.url);
  assert.ok(keys.includes(`https://pocagi.invalid/__pocagi/chunk/${h}`));
});

test('put refuses data whose sha256 is not its key', async () => {
  const { store, disk } = setup();
  const b = bytesOf('good', 100);
  await assert.rejects(store.put(sha(bytesOf('other', 100)), b), { code: 'hash-mismatch' });
  await assert.rejects(store.put('nothex', b), { code: 'bad-key' });
  await assert.rejects(store.put(sha(b).toUpperCase(), b), { code: 'bad-key' });
  assert.equal(disk.usage(), 0);
});

test('get with verify drops a chunk that was tampered with on disk', async () => {
  const { store, caches } = setup();
  const b = bytesOf('good', 100), h = sha(b);
  await store.put(h, b);
  const c = await caches.open(CHUNK_CACHE);
  await c.put(`https://pocagi.invalid/__pocagi/chunk/${h}`, new Response(bytesOf('evil', 100)));
  assert.equal(await store.get(h, { verify: true }), null);
  assert.equal(await store.has(h), false);
});

test('an unreferenced chunk is collected, referenced ones survive', async () => {
  const { store } = setup();
  const r = rel('20261201000000', 'one');
  await commit(store, r);
  const junk = bytesOf('junk', 700), jh = sha(junk);
  await store.put(jh, junk);
  assert.equal(await store.has(jh), true);
  assert.equal(await store.gc(), 1);
  assert.equal(await store.has(jh), false);
  for (const h of r.chunkBytes.keys()) assert.equal(await store.has(h), true);
});

test('a replaced half-stage is collected; shared chunks stay', async () => {
  const { store } = setup();
  const a = makeRelease('20261202000000', [{ path: 'a', size: 2048, seed: 'A' }, { path: 'b', size: 1024, seed: 'B' }]);
  const b = makeRelease('20261203000000', [{ path: 'b', size: 1024, seed: 'B' }, { path: 'c', size: 1024, seed: 'C' }]);
  await store.beginStage(a.manifest);
  await putAll(store, a);
  await store.beginStage(b.manifest); // replaces the pending stage
  const bHashes = new Set(b.chunkBytes.keys());
  for (const h of a.chunkBytes.keys()) {
    // not yet collected (lazy) but a gc now removes only what b does not use
    assert.equal(await store.has(h), true);
  }
  await store.gc();
  for (const h of a.chunkBytes.keys()) assert.equal(await store.has(h), bHashes.has(h));
  assert.equal((await store.state()).stage, b.manifest.build);
});

test('missing() lists the chunks still to fetch; commit needs them all', async () => {
  const { store } = setup();
  const r = rel('20261204000000', 'm', 3000);
  await store.beginStage(r.manifest);
  assert.equal((await store.missing()).length, 3);
  await assert.rejects(store.commitStage(), { code: 'incomplete' });
  await putAll(store, r);
  assert.deepEqual(await store.missing(), []);
  await store.commitStage();
  await assert.rejects(store.commitStage(), { code: 'no-stage' });
});

test('retention: desktop keeps the active and the previous build', async () => {
  const { store } = setup();
  const r1 = rel('20261201000000', 'r1'), r2 = rel('20261202000000', 'r2'), r3 = rel('20261203000000', 'r3');
  await commit(store, r1); await commit(store, r2);
  assert.deepEqual((await store.state()).builds, ['20261201000000', '20261202000000']);
  await commit(store, r3);
  const st = await store.state();
  assert.deepEqual(st.builds, ['20261202000000', '20261203000000']);
  assert.equal(st.active, '20261203000000');
  for (const h of r1.chunkBytes.keys()) assert.equal(await store.has(h), false);
  for (const h of r2.chunkBytes.keys()) assert.equal(await store.has(h), true);
});

test('mobile keeps one build only', async () => {
  const { store } = setup({ opts: { mobile: true } });
  const r1 = rel('20261201000000', 'r1'), r2 = rel('20261202000000', 'r2');
  await commit(store, r1); await commit(store, r2);
  const st = await store.state();
  assert.equal(st.keep, 1);
  assert.deepEqual(st.builds, ['20261202000000']);
  for (const h of r1.chunkBytes.keys()) assert.equal(await store.has(h), false);
});

test('detectMobile: user-agent hint, UA string, small quota', () => {
  assert.equal(detectMobile({ uaMobile: true }), true);
  assert.equal(detectMobile({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0)' }), true);
  assert.equal(detectMobile({ ua: 'Mozilla/5.0 (Linux; Android 14) Mobile' }), true);
  assert.equal(detectMobile({ quota: 300 * 1024 * 1024 }), true);
  assert.equal(detectMobile({ ua: 'Mozilla/5.0 (X11; Linux x86_64)', quota: 50 * 1024 ** 3 }), false);
  assert.equal(detectMobile({}), false);
});

test('mobile is picked from the estimate when not injected', async () => {
  const disk = makeDisk(200 * 1024 * 1024);
  const store = createChunkStore({ caches: fakeCaches(disk), opfsRoot: null, estimate: disk.estimate });
  assert.equal((await store.state()).keep, 1);
});

test('eviction order (10.7): half-stage, then unreferenced, then old builds; models untouched', async () => {
  // chunkSize 1 KiB, each release is 3 KiB of chunks. Quota is tight.
  const { store, disk, caches, evictions } = setup({ quota: 100 * KB, opts: { keep: 2 } });
  // a "model cache" owned by someone else, large enough to matter
  const models = await caches.open('webllm/model');
  await models.put('https://x/model.bin', new Response(new Uint8Array(40 * KB)));
  const r1 = rel('20261201000000', 'r1', 8 * KB), r2 = rel('20261202000000', 'r2', 8 * KB);
  await commit(store, r1); await commit(store, r2);
  // half-stage of an abandoned build + junk chunk
  const half = rel('20261203000000', 'half', 8 * KB);
  await store.beginStage(half.manifest); await putAll(store, half);
  const junk = bytesOf('junk', 1 * KB); await store.put(sha(junk), junk);
  // shrink the quota so the next stage only fits after evicting everything evictable
  const free0 = disk.quota - disk.usage();
  const r4 = rel('20261204000000', 'r4', 8 * KB);
  disk.quota = disk.usage() + 8 * KB - 1; // not enough room for 8 KiB until things go
  evictions.length = 0;
  const res = await store.beginStage(r4.manifest);
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.ok(free0 > 0);
  const steps = evictions.map((e) => e.step);
  assert.deepEqual(steps.slice(0, 2), ['stage', 'gc']); // half-stage replaced, then unreferenced chunks
  assert.equal(steps.includes('build') ? steps.indexOf('build') > steps.indexOf('gc') : true, true);
  assert.equal(await store.has(sha(junk)), false);
  // model cache never touched
  assert.ok(await models.match('https://x/model.bin'));
});

test('old builds go only after unreferenced chunks, and the active build is never evicted', async () => {
  const { store, disk, evictions } = setup({ quota: 100 * KB, opts: { keep: 1 } });
  const r1 = rel('20261201000000', 'r1', 8 * KB);
  await commit(store, r1);
  // force a 2nd committed build to linger by using keep=2 first
  const s2 = createChunkStore({ caches: fakeCaches(disk), opfsRoot: null, estimate: disk.estimate, keep: 2 });
  void s2;
  disk.quota = disk.usage() + 4 * KB; // new 8 KiB release cannot fit beside r1
  const r2 = rel('20261202000000', 'r2', 8 * KB);
  evictions.length = 0;
  const res = await store.beginStage(r2.manifest);
  // r1 is active and kept (keep=1): nothing evictable, so quota refusal
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'quota');
  assert.equal((await store.state()).active, '20261201000000');
  for (const h of r1.chunkBytes.keys()) assert.equal(await store.has(h), true);
  assert.ok(!evictions.some((e) => e.step === 'build'));
});

test('builds beyond the keep count are evicted under pressure (oldest first)', async () => {
  const disk = makeDisk(100 * KB);
  const caches = fakeCaches(disk);
  const ev = [];
  const mk = (keep) => createChunkStore({ caches, opfsRoot: null, estimate: disk.estimate, keep, onEvict: (e) => ev.push(e) });
  const wide = mk(3), narrow = mk(1);
  const r1 = rel('20261201000000', 'r1', 8 * KB), r2 = rel('20261202000000', 'r2', 8 * KB), r3 = rel('20261203000000', 'r3', 8 * KB);
  await commit(wide, r1); await commit(wide, r2); await commit(wide, r3);
  assert.equal((await wide.state()).builds.length, 3);
  disk.quota = disk.usage() + 2 * KB;
  const r4 = rel('20261204000000', 'r4', 16 * KB); // needs two old builds gone
  ev.length = 0;
  const res = await narrow.beginStage(r4.manifest); // narrow policy: keep only 1
  assert.equal(res.ok, true);
  assert.deepEqual(ev.filter((e) => e.step === 'build').map((e) => e.build), ['20261201000000', '20261202000000']);
  assert.equal((await narrow.state()).active, '20261203000000');
});

test('quota refusal: beginStage answers quota, put throws quota', async () => {
  const { store, disk } = setup({ quota: 10 * KB });
  const big = rel('20261201000000', 'big', 20 * KB);
  const res = await store.beginStage(big.manifest);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'quota');
  assert.ok(res.needed > res.free);
  const b = bytesOf('z', 20 * KB);
  await assert.rejects(store.put(sha(b), b), { code: 'quota' });
  assert.equal(disk.usage() <= disk.quota, true);
});

test('quota refusal: a native QuotaExceededError from the backend maps to quota', async () => {
  const disk = makeDisk(1000 * KB);
  const store = createChunkStore({ caches: fakeCaches(disk), opfsRoot: null, mobile: false,
    estimate: async () => ({ usage: 0, quota: 1e12 }) }); // estimate lies, the disk is smaller
  const b = bytesOf('q', 2000 * KB);
  await assert.rejects(store.put(sha(b), b), { code: 'quota' });
});

test('a stage over 256 MiB is refused as too-large', async () => {
  const { store } = setup({ quota: 1e12 });
  const m = { build: '20261201000000', chunkSize: 262144, files: [{ path: 'x', size: 257 * 1024 * 1024, chunks: Array.from({ length: 257 * 4 }, (_, i) => sha(String(i))) }] };
  const res = await store.beginStage(m);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'too-large');
});

test('chunks already held do not count against the quota (unchanged chunks are not refetched)', async () => {
  const { store, disk } = setup({ quota: 100 * KB });
  const r1 = rel('20261201000000', 'same', 8 * KB);
  await commit(store, r1);
  disk.quota = disk.usage() + 1 * KB;
  const r2 = { manifest: { ...r1.manifest, build: '20261202000000' }, chunkBytes: r1.chunkBytes };
  const res = await store.beginStage(r2.manifest);
  assert.equal(res.ok, true);
  assert.equal(res.needed, 0);
});

test('index survives a new store instance over the same backend; setActive falls back', async () => {
  const disk = makeDisk(1000 * KB);
  const caches = fakeCaches(disk);
  const mk = () => createChunkStore({ caches, opfsRoot: null, estimate: disk.estimate, mobile: false });
  const a = mk();
  await commit(a, rel('20261201000000', 'r1')); await commit(a, rel('20261202000000', 'r2'));
  const b = mk();
  assert.deepEqual((await b.state()).builds, ['20261201000000', '20261202000000']);
  await b.setActive('20261201000000');
  assert.equal((await mk().state()).active, '20261201000000');
  await assert.rejects(b.setActive('20260101000000'), { code: 'unknown-build' });
});

test('no backend at all is an error', () => {
  assert.throws(() => createChunkStore({ caches: null, opfsRoot: null, estimate: async () => ({}) }), { code: 'no-backend' });
});

test('cacheBackend scope prefix is used for keys', async () => {
  const disk = makeDisk(1000 * KB), caches = fakeCaches(disk);
  const be = cacheBackend(caches, { scope: 'https://pocagi.com/' });
  await be.put('chunk/abc', new Uint8Array([1]));
  const keys = (await (await caches.open(CHUNK_CACHE)).keys()).map((k) => k.url);
  assert.deepEqual(keys, ['https://pocagi.com/__pocagi/chunk/abc']);
});

test('dropBuild frees only the unshared chunks of that build', async () => {
  const { store } = setup({ opts: { keep: 3 } });
  const a = makeRelease('20261201000000', [{ path: 'a', size: 2048, seed: 'A' }, { path: 's', size: 1024, seed: 'S' }]);
  const b = makeRelease('20261202000000', [{ path: 's', size: 1024, seed: 'S' }, { path: 'b', size: 1024, seed: 'B' }]);
  await commit(store, a); await commit(store, b);
  assert.equal(await store.dropBuild(a.manifest.build), true);
  assert.deepEqual((await store.state()).builds, [b.manifest.build]);
  for (const h of a.chunkBytes.keys()) assert.equal(await store.has(h), b.chunkBytes.has(h));
  for (const h of b.chunkBytes.keys()) assert.equal(await store.has(h), true);
  assert.equal(await store.dropBuild(a.manifest.build), false);
});

test('dropBuild refuses the active build until setActive(null)', async () => {
  const { store } = setup();
  const r = rel('20261201000000', 'r1');
  await commit(store, r);
  await assert.rejects(store.dropBuild(r.manifest.build), { code: 'in-use' });
  for (const h of r.chunkBytes.keys()) assert.equal(await store.has(h), true);
  await store.setActive(null);
  assert.equal(await store.dropBuild(r.manifest.build), true);
  for (const h of r.chunkBytes.keys()) assert.equal(await store.has(h), false);
});

const hasAll = async (store, r) => (await Promise.all([...r.chunkBytes.keys()].map((h) => store.has(h))));

test('mobile: committing N+1 while serving N keeps N; after setServing(N+1) a gc collects N', async () => {
  const { store } = setup({ opts: { mobile: true } });
  const n = rel('20261201000000', 'n'), n1 = rel('20261202000000', 'n1');
  await commit(store, n);
  await store.setServing(n.manifest.build);
  await commit(store, n1);
  let st = await store.state();
  assert.equal(st.active, n1.manifest.build);
  assert.equal(st.serving, n.manifest.build);
  assert.deepEqual(st.builds, [n.manifest.build, n1.manifest.build]);
  await store.gc();
  assert.ok((await hasAll(store, n)).every(Boolean));
  await assert.rejects(store.dropBuild(n.manifest.build), { code: 'in-use' });
  await assert.rejects(store.dropBuild(n1.manifest.build), { code: 'in-use' });
  await store.setServing(n1.manifest.build);
  assert.equal(await store.serving(), n1.manifest.build);
  await store.gc();
  st = await store.state();
  assert.deepEqual(st.builds, [n1.manifest.build]);
  assert.ok((await hasAll(store, n)).every((x) => !x));
  assert.ok((await hasAll(store, n1)).every(Boolean));
});

test('the serving build survives eviction under pressure and persists across instances', async () => {
  const disk = makeDisk(100 * KB), caches = fakeCaches(disk);
  const mk = (keep) => createChunkStore({ caches, opfsRoot: null, estimate: disk.estimate, keep });
  const wide = mk(3);
  const r1 = rel('20261201000000', 'r1', 8 * KB), r2 = rel('20261202000000', 'r2', 8 * KB), r3 = rel('20261203000000', 'r3', 8 * KB);
  await commit(wide, r1); await wide.setServing(r1.manifest.build);
  await commit(wide, r2); await commit(wide, r3);
  const narrow = mk(1);
  assert.equal(await narrow.serving(), r1.manifest.build);
  disk.quota = disk.usage() + 2 * KB;
  const res = await narrow.beginStage(rel('20261204000000', 'r4', 8 * KB).manifest);
  assert.equal(res.ok, true);
  assert.deepEqual((await narrow.state()).builds, [r1.manifest.build, r3.manifest.build]);
  assert.ok((await hasAll(narrow, r1)).every(Boolean));
});

test('committed() lists builds newest first with their hashes, chunks and manifest', async () => {
  const { store, caches, disk } = setup();
  assert.deepEqual(await store.committed(), []);
  const a = rel('20261201000000', 'a'), b = rel('20261202000000', 'b');
  const ha = sha('manifest-a'), hb = sha('manifest-b');
  assert.equal((await store.beginStage(a.manifest, ha)).ok, true);
  await putAll(store, a); await store.commitStage();
  assert.equal((await store.beginStage({ ...b.manifest, manifestHash: hb })).ok, true);
  assert.deepEqual((await store.committed()).map((c) => c.build), [a.manifest.build]); // a stage is not committed
  await putAll(store, b); await store.commitStage();
  const again = createChunkStore({ caches, opfsRoot: null, estimate: disk.estimate, mobile: false });
  const list = await again.committed();
  assert.deepEqual(list.map((c) => [c.build, c.manifestHash]), [[b.manifest.build, hb], [a.manifest.build, ha]]);
  assert.deepEqual(list[0].chunks, [...b.chunkBytes.keys()]);
  assert.deepEqual(JSON.parse(list[0].manifest), b.manifest);
});
