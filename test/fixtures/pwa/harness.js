// Shared fakes for the service-worker staging tests: fixture keys, signed releases with real 256 KiB chunks,
// a Cache API fake, and a ready-wired createStaging(). No network, no browser.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { signRecord } from "../../../src/release/manifest.js";
import { createChunkStore, CHUNK_CACHE } from "../../../src/release/store.js";
import { createStaging, MANIFEST_CACHE } from "../../../src/pwa/staging.js";
import { memoryTrust } from "../../../src/pwa/trust.js";
import { makeDisk, fakeCaches } from "../release_store/fakes.js";

export { CHUNK_CACHE, MANIFEST_CACHE };
export const K = JSON.parse(readFileSync(new URL("../release/keys.json", import.meta.url))).keys;
export const pin = (k) => ({ keyId: k.keyId, pk: k.pk, role: k.role });
export const PINS = [pin(K.release_A), pin(K.rotation_A)];
export const SCOPE = "https://pocagi.test/";
export const ORIGIN = "https://pocagi.test";
export const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
export const MIN = "20261201000000";
export const OWN = "20261222093000"; // the build this worker is "built for"
export const NEW1 = "20261223100000";
export const NEW2 = "20261223110000";
export const CS = 262144;

export const sha = (b) => createHash("sha256").update(b).digest("hex");
export const bytes = (seed, n) => { const u = new Uint8Array(n); for (let i = 0; i < n; i++) u[i] = (seed * 131 + i * 7 + (i >> 9) * 3) & 0xff; return u; };
const enc = new TextEncoder();
export const sender = { type: "window", url: `${SCOPE}index.html` };

/** Release over files [{path, type, data}], signed by `key` (default release A). Returns { manifest, chunks:Map, files }. */
export async function makeRelease(build, { files, prev = null, key = K.release_A, extra = {} } = {}) {
  const defs = files ?? [
    { path: "app_bg.wasm", type: "application/wasm", data: bytes(7, CS + 1000) },
    { path: "app.js", type: "application/javascript", data: enc.encode(`console.log("build ${build}")`) },
    { path: "index.html", type: "text/html; charset=utf-8", data: enc.encode(`<!doctype html><script src="app.js?v=${build}"></script>`) },
  ];
  const chunks = new Map();
  const list = defs.map((d) => {
    const cs = [];
    for (let o = 0; o < d.data.length; o += CS) { const c = d.data.slice(o, o + CS); const h = sha(c); chunks.set(h, c); cs.push(h); }
    return { path: d.path, size: d.data.length, type: d.type, sha256: sha(d.data), chunks: cs };
  }).sort((a, b) => (a.path < b.path ? -1 : 1));
  const body = { schema: "pocagi.release/v1", build, prev, createdAt: "2026-12-23T09:00:00Z", chunkSize: CS, keyId: key.keyId, files: list, ...extra };
  const manifest = await signRecord("release", body, key.seed);
  return { manifest, chunks, files: new Map(defs.map((d) => [d.path, d.data])) };
}

/** Everything wired: caches/store/trust fakes, a fake origin that serves `origin` manifests, a notice log. */
export async function setup({ own, originManifests = {}, pins = PINS, minBuild = MIN, ownBuild = OWN, quota = 50 * 1024 * 1024, installOwn = true, keep } = {}) {
  const disk = makeDisk(quota);
  const caches = fakeCaches(disk);
  const store = createChunkStore({ caches, opfsRoot: null, scope: SCOPE, estimate: disk.estimate, mobile: false, keep });
  const trust = memoryTrust();
  const notices = [];
  const served = new Map(); // build -> release served by the fake origin at /release/manifest-<build>.json
  if (own) served.set(own.manifest.build, own);
  for (const [b, r] of Object.entries(originManifests)) served.set(b, r);
  const fetched = [];
  const fakeFetch = async (url) => {
    fetched.push(String(url));
    const m = /release\/manifest-(\d{14})\.json$/.exec(String(url));
    const r = m && served.get(m[1]);
    return r ? new Response(JSON.stringify(r.manifest), { status: 200 }) : new Response("nope", { status: 404 });
  };
  const staging = createStaging({
    caches, store, trust, pins, minBuild, revoked: { builds: [], keys: [] }, ownBuild, scope: SCOPE,
    fetch: fakeFetch, now: () => NOW, notify: (m) => notices.push(m), estimate: disk.estimate,
  });
  if (installOwn) await staging.installOwn();
  const send = (msg, from = sender) => staging.handleMessage({ v: 1, ...msg }, from);
  /** Page side of 10.3: stage-begin, write the needed chunks (store.put verifies), return the begin reply. */
  const stage = async (rel) => {
    const r = await send({ t: "stage-begin", manifest: rel.manifest });
    if (r && r.ok) for (const h of r.need) await store.put(h, rel.chunks.get(h));
    return r;
  };
  const commit = (begin, extra = {}) => send({ t: "stage-commit", build: begin.build, manifestHash: begin.manifestHash, ...extra });
  return { disk, caches, store, trust, staging, notices, send, stage, commit, fetched, served };
}
