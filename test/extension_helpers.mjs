// Fakes for the extension tests: chrome.* APIs, Cache Storage and a pocagi.com that serves a release built and signed
// by scripts/release_manifest.mjs with per-run keys. No network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import * as R from "../scripts/release_manifest.mjs";
import { signRecord } from "../src/release/manifest.js";
import { canon } from "../src/share/canon.js";
import { createCore, ORIGIN } from "../extension/src/core.js";
import { fresh, keysJson } from "./fixtures/release_build/keys.mjs";

export { fresh };
export const BUILD = "20261223120000";
export const OLDER = "20261223100000";
export const NEWER = "20261223130000";
export const NOW = Date.UTC(2026, 11, 23, 14, 0, 0);
export const sha = (b) => createHash("sha256").update(b).digest("hex");
export const swText = (build, extra = "") => `(() => { var BUILD = "${build}"; ${extra}})();\n`;

export const INDEX = (build) => `<!doctype html><!-- a <script> in a comment -->
<script>delete WebAssembly.instantiateStreaming;</script>
<script src="./app.js?v=${build}"></script>
<script type="module">globalThis.booted = "${build}";</script>
<script src="./pwa.js?v=${build}"></script>`;

/** A signed, published release as a Map<url path, bytes>. `sw: false` leaves the manifest without the sw field. */
export async function release(keys, { build = BUILD, sw = true, files = {}, signer = keys.release, ts = NOW / 1000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-ext-"));
  const tree = {
    "index.html": INDEX(build),
    "app.js": `console.log("${build}")`,
    "pwa.js": "navigator.serviceWorker.register('./sw.js')",
    "big.wasm": Buffer.alloc(R.CHUNK_SIZE + 100, 3),
    ...files,
  };
  for (const [name, data] of Object.entries(tree)) fs.writeFileSync(path.join(dir, name), data);
  const worker = Buffer.from(swText(build));
  fs.writeFileSync(path.join(dir, "sw.js"), worker);
  const keysFile = path.join(dir, "..", `${path.basename(dir)}-keys.json`);
  fs.writeFileSync(keysFile, keysJson(signer, keys.rotation));
  const pinned = await R.loadKeys(keysFile);
  const unsigned = await R.buildManifest(dir, { keysFile, build });
  if (!sw) delete unsigned.sw; // a manifest from before the field
  const manifest = await R.signManifest(unsigned, signer.seed, pinned);
  const latest = await R.signAnnouncement(manifest, signer.seed, pinned, Math.floor(ts));
  const served = new Map([
    ["sw.js", worker],
    [`release/manifest-${build}.json`, Buffer.from(R.manifestText(manifest))],
    ["release/latest.json", Buffer.from(canon(latest))],
  ]);
  for (const f of manifest.files) {
    const bytes = fs.readFileSync(path.join(dir, f.path));
    f.chunks.forEach((h, i) => served.set(`release/chunk/${h}`, bytes.subarray(i * R.CHUNK_SIZE, (i + 1) * R.CHUNK_SIZE)));
  }
  fs.rmSync(dir, { recursive: true });
  fs.rmSync(keysFile);
  return { served, manifest, latest, tree, worker };
}

export async function revocation(keys, { seq = 1, builds = [], revokedKeys = [] } = {}) {
  return signRecord("revoke", { schema: "pocagi.revoke/v1", seq, createdAt: "2026-12-23T12:00:00Z", builds, keys: revokedKeys, keyId: keys.rotation.keyId }, keys.rotation.seed);
}

export function fakeApi({ permitted = true } = {}) {
  const data = new Map();
  const badge = { text: "", color: null };
  const created = [];
  return {
    badge, created, data,
    storage: {
      local: {
        async get(k) { return data.has(k) ? { [k]: structuredClone(data.get(k)) } : {}; },
        async set(o) { for (const [k, v] of Object.entries(o)) data.set(k, structuredClone(v)); },
      },
    },
    permissions: { async contains() { return permitted; } },
    action: {
      async setBadgeText({ text }) { badge.text = text; },
      async setBadgeBackgroundColor({ color }) { badge.color = color; },
    },
    alarms: { create: (name, info) => created.push({ name, ...info }) },
  };
}

export function fakeCaches() {
  const all = new Map();
  return {
    all,
    async open(name) {
      if (!all.has(name)) all.set(name, new Map());
      const m = all.get(name);
      return {
        async match(url) { return m.has(url) ? new Response(m.get(url)) : undefined; },
        async put(url, res) { m.set(url, new Uint8Array(await res.arrayBuffer())); },
        async delete(url) { return m.delete(url); },
        async keys() { return [...m.keys()]; },
      };
    },
    async delete(name) { return all.delete(name); },
  };
}

/** site.served may be swapped or edited between checks; site.down makes every fetch fail. */
export function fakeSite(served = new Map()) {
  const site = { served, down: false, log: [] };
  site.fetch = async (url) => {
    if (!url.startsWith(ORIGIN)) throw new Error(`unexpected url ${url}`);
    const p = url.slice(ORIGIN.length);
    site.log.push(p);
    if (site.down) throw new TypeError("fetch failed");
    const body = site.served.get(p) ?? (p.startsWith("sw.js?") ? site.served.get("sw.js") : undefined);
    return body === undefined ? new Response("", { status: 404 }) : new Response(Uint8Array.from(body));
  };
  return site;
}

export function setup(keys, site, opts = {}) {
  const api = opts.api ?? fakeApi();
  const caches = opts.caches ?? fakeCaches();
  const pins = [keys.release, keys.rotation].map(({ keyId, pk, role }) => ({ keyId, pk, role }));
  const core = createCore({
    api, caches, fetch: site.fetch, pins, minBuild: "20261223000000", now: () => NOW,
    estimate: async () => ({ usage: 0, quota: 1e10 }), ...opts,
  });
  return { api, caches, core };
}
