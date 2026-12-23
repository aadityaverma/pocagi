import { test } from "node:test";
import assert from "node:assert/strict";
import { externalizeInline, serveApp } from "../extension/src/serve.js";
import { BUILD, NEWER, fresh, release, revocation, fakeSite, setup, sha } from "./extension_helpers.mjs";

const keys = await fresh();

test("nothing is downloaded or stored without opting in", async () => {
  const rel = await release(keys);
  const site = fakeSite(rel.served);
  const { core } = setup(keys, site);
  await core.check();
  assert.ok(!site.log.some((p) => p.startsWith("release/chunk/")));
  assert.equal((await core.status()).offline.build, null);
});

test("the offline copy assembles files that hash-match, with the origin down", async () => {
  const rel = await release(keys);
  const site = fakeSite(rel.served);
  const { core } = setup(keys, site);
  await core.setOffline(true);
  const s = (await core.status()).offline;
  assert.equal(s.build, BUILD);
  assert.equal(s.error, null);
  assert.equal(s.bytes, rel.manifest.files.reduce((n, f) => n + f.size, 0));
  site.down = true;
  for (const f of rel.manifest.files) {
    const got = await core.readFile(f.path);
    assert.equal(sha(got.bytes), f.sha256, f.path);
    assert.equal(got.type, f.type);
  }
  assert.equal(await core.readFile("nope.js"), null);
});

test("boot pages: inline scripts become files, pwa.js is emptied, headers isolate", async () => {
  const rel = await release(keys);
  const { core } = setup(keys, fakeSite(rel.served));
  await core.setOffline(true);
  const page = await serveApp("", core.readFile);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cross-origin-embedder-policy"), "require-corp");
  assert.equal(page.headers.get("cross-origin-opener-policy"), "same-origin");
  const html = await page.text();
  assert.ok(html.includes('<script src="./__inline/0.js"></script>'));
  assert.ok(html.includes('<script type="module" src="./__inline/1.js"></script>'));
  assert.ok(html.includes("a <script> in a comment"));
  assert.equal(await (await serveApp("__inline/0.js", core.readFile)).text(), "delete WebAssembly.instantiateStreaming;");
  assert.equal(await (await serveApp("__inline/1.js", core.readFile)).text(), `globalThis.booted = "${BUILD}";`);
  assert.equal((await serveApp("__inline/2.js", core.readFile)).status, 404);
  assert.equal(await (await serveApp("pwa.js", core.readFile)).text(), "");
  assert.equal((await serveApp("big.wasm", core.readFile)).headers.get("content-type"), "application/wasm");
  assert.equal((await serveApp("release/latest.json", core.readFile)).status, 404);
  assert.deepEqual(externalizeInline('<script type="application/ld+json">{}</script>').scripts, []);
});

test("the size cap holds: nothing is fetched or stored for a build over it", async () => {
  const rel = await release(keys);
  const site = fakeSite(rel.served);
  const { core, caches } = setup(keys, site, { capBytes: 100_000 });
  await core.setOffline(true);
  const s = (await core.status()).offline;
  assert.equal(s.build, null);
  assert.match(s.error, /^too-large/);
  assert.equal(s.bytes, 0);
  assert.ok(!site.log.some((p) => p.startsWith("release/chunk/")));
  assert.equal([...caches.all.values()].reduce((n, m) => n + m.size, 0), 0);
});

test("an update over the cap keeps the previous copy; one under it replaces it", async () => {
  const [a, big, b] = [
    await release(keys),
    await release(keys, { build: NEWER, files: { "big.wasm": Buffer.alloc(600_000, 4) } }),
    await release(keys, { build: "20261223135000" }),
  ];
  const site = fakeSite(a.served);
  const { core } = setup(keys, site, { capBytes: 400_000 });
  await core.setOffline(true);
  site.served = big.served;
  await core.check();
  let s = (await core.status()).offline;
  assert.equal(s.build, BUILD);
  assert.match(s.error, /^too-large/);
  site.served = b.served;
  await core.check();
  s = (await core.status()).offline;
  assert.deepEqual([s.build, s.error], ["20261223135000", null]);
  assert.ok(s.bytes <= 400_000);
});

test("a wrong chunk from the origin is not stored; the previous copy stays and a retry completes", async () => {
  const [a, b] = [await release(keys), await release(keys, { build: NEWER })];
  const site = fakeSite(a.served);
  const { core } = setup(keys, site);
  await core.setOffline(true);
  const bad = new Map(b.served);
  const newChunk = b.manifest.files.find((f) => f.path === "app.js").chunks[0];
  bad.set(`release/chunk/${newChunk}`, Buffer.from("tampered"));
  site.served = bad;
  await core.check();
  let s = (await core.status()).offline;
  assert.deepEqual([s.build, s.error], [BUILD, "hash-mismatch"]);
  site.served = b.served;
  await core.check();
  s = (await core.status()).offline;
  assert.deepEqual([s.build, s.error], [NEWER, null]);
});

test("damaged cache storage is never served", async () => {
  const rel = await release(keys);
  const { core, caches } = setup(keys, fakeSite(rel.served));
  await core.setOffline(true);
  const chunk = rel.manifest.files.find((f) => f.path === "app.js").chunks[0];
  for (const m of caches.all.values()) for (const [url] of m) if (url.endsWith(chunk)) m.set(url, new TextEncoder().encode("evil"));
  assert.equal(await core.readFile("app.js"), null);
  assert.equal((await serveApp("app.js", core.readFile)).status, 404);
});

test("turning the copy off deletes it, and it can be turned on again", async () => {
  const rel = await release(keys);
  const { core, caches } = setup(keys, fakeSite(rel.served));
  await core.setOffline(true);
  await core.setOffline(false);
  assert.equal(caches.all.size, 0);
  assert.equal(await core.readFile("index.html"), null);
  await core.setOffline(true);
  assert.equal((await core.status()).offline.build, BUILD);
  assert.ok(await core.readFile("index.html"));
});

test("a revoked build is removed from the offline copy", async () => {
  const rel = await release(keys);
  const site = fakeSite(rel.served);
  const { core } = setup(keys, site);
  await core.setOffline(true);
  site.served = new Map(rel.served).set("release/revoke-1.json", Buffer.from(JSON.stringify(await revocation(keys, { builds: [BUILD] }))));
  await core.check();
  assert.equal((await core.status()).offline.build, null);
  assert.equal(await core.readFile("index.html"), null);
});

test("a browser without a service worker stores nothing", async () => {
  const rel = await release(keys);
  const { core } = setup(keys, fakeSite(rel.served), { offlineSupported: false });
  await core.setOffline(true);
  const s = (await core.status()).offline;
  assert.deepEqual([s.supported, s.enabled, s.build], [false, false, null]);
});
