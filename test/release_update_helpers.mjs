// Fakes for the R3-update tests: a signed release, a store, a service worker, peers, Helia and an origin.
import { readFileSync } from "node:fs";
import { signRecord, manifestHash, sha256Hex, parseManifest, verifyManifest, activeKeys, newTrustState, markInstalled } from "../src/release/manifest.js";
import { manifestChunks } from "../src/release/store.js";
import { Updater } from "../src/release/update.js";

export const K = JSON.parse(readFileSync(new URL("./fixtures/release/keys.json", import.meta.url))).keys;
export const pin = (k) => ({ keyId: k.keyId, pk: k.pk, role: k.role });
export const PINS = [pin(K.release_A), pin(K.rotation_A)];
export const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
export const B_OLD = "20261220100000", B_MID = "20261221100000", B_NEW = "20261222093000", B_NEWER = "20261223100000";
export const CS = 262144;
export const settle = (ms = 5) => new Promise((r) => setTimeout(r, ms));

const bytesOf = (n, seed) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 7 + (i >> 8)) & 255);
const concat = (parts) => { const o = new Uint8Array(parts.reduce((s, p) => s + p.length, 0)); let k = 0; for (const p of parts) { o.set(p, k); k += p.length; } return o; };

/** A signed release of two files (one of them two chunks). Returns {manifest, hash, chunks: Map(hash -> bytes)}. */
export async function makeRelease(build, { seed = 1, key = K.release_A, prev = null, signWith = key, keyId = key.keyId } = {}) {
  const chunks = new Map();
  const mk = async (path, size, type, s) => {
    const data = bytesOf(size, s);
    const parts = [];
    for (let o = 0; o < Math.max(size, 0); o += CS) parts.push(data.subarray(o, o + CS));
    const hs = [];
    for (const p of parts) { const h = await sha256Hex(p); chunks.set(h, p); hs.push(h); }
    return { path, size, type, sha256: await sha256Hex(concat(parts)), chunks: hs };
  };
  const files = [
    await mk("app.wasm", CS + 1000, "application/wasm", seed),
    await mk("index.html", 2000, "text/html; charset=utf-8", seed + 50),
  ];
  const body = { schema: "pocagi.release/v1", build, prev, createdAt: "2026-12-22T09:30:00Z", chunkSize: CS, keyId, files };
  const manifest = await signRecord("release", body, signWith.seed);
  return { build, manifest, hash: await manifestHash(manifest), chunks };
}

/** Hash-verifying chunk store with the API of store.js (put/has/get) plus committed(). */
export function fakeStore() {
  const m = new Map();
  const st = { m, puts: 0, commits: [],
    async put(h, bytes) { if ((await sha256Hex(bytes)) !== h) { const e = new Error("hash-mismatch"); e.code = "hash-mismatch"; throw e; } if (m.has(h)) return false; m.set(h, bytes); st.puts++; return true; },
    async has(h) { return m.has(h); },
    async get(h) { return m.get(h) ?? null; },
    async delete(h) { return m.delete(h); },
    async committed() { return st.commits.map((c) => ({ build: c.build, manifestHash: c.hash, chunks: manifestChunks(c.manifest).map((x) => x.sha256), manifest: JSON.stringify(c.manifest) })); },
  };
  return st;
}

/** A service worker that verifies for real (manifest.js) and records what it was asked. */
export function fakeSw({ store, installed = null, active = PINS, corrupt = new Set() } = {}) {
  const sw = {
    log: [], listeners: [], staging: null, committed: [], installedBuild: installed?.build ?? null, installed,
    onMessage(fn) { sw.listeners.push(fn); },
    push(m) { for (const fn of sw.listeners) fn(m); },
    async request(msg) {
      sw.log.push(msg.t);
      const trust = newTrustState({ pinned: active });
      const ctx = { active: activeKeys(trust), installed: sw.installed, now: NOW };
      switch (msg.t) {
        case "status":
          return { ok: true, installedBuild: sw.installedBuild, committed: sw.committed.map((c) => ({ build: c.build, manifestHash: c.hash })), staging: sw.staging && { build: sw.staging.manifest.build } };
        case "stage-begin": {
          const p = parseManifest(msg.manifest);
          if (!p.ok) return { ok: false, reason: p.reason };
          const v = await verifyManifest(p.manifest, ctx);
          if (!v.ok) return { ok: false, reason: v.reason, detail: v.detail };
          sw.staging = { manifest: p.manifest, hash: v.hash };
          const need = [];
          for (const c of manifestChunks(p.manifest)) if (!(await store.has(c.sha256)) && !need.includes(c.sha256)) need.push(c.sha256);
          return { ok: true, build: p.manifest.build, manifestHash: v.hash, need };
        }
        case "stage-commit": {
          if (!sw.staging || sw.staging.hash !== msg.manifestHash) return { ok: false, reason: "no-stage" };
          const bad = [], missing = [];
          for (const c of manifestChunks(sw.staging.manifest)) {
            const b = await store.get(c.sha256);
            if (!b) { if (!missing.includes(c.sha256)) missing.push(c.sha256); } else if (corrupt.has(c.sha256)) { corrupt.delete(c.sha256); await store.delete(c.sha256); bad.push(c.sha256); }
          }
          if (bad.length || missing.length) return { ok: false, reason: bad.length ? "bad-chunk" : "incomplete", bad, missing };
          const c = { build: sw.staging.manifest.build, hash: sw.staging.hash, manifest: sw.staging.manifest, source: msg.source };
          sw.committed.unshift(c); store.commits.unshift(c); sw.staging = null;
          sw.committedSource = msg.source;
          sw.push({ t: "staged", build: c.build, manifestHash: c.hash, source: msg.source });
          return { ok: true, bad: [], missing: [] };
        }
        case "switch-build": {
          const c = sw.committed.find((x) => x.build === msg.build);
          if (!c) return { ok: false, reason: "not-committed" };
          if (sw.installedBuild && msg.build <= sw.installedBuild) return { ok: false, reason: "rollback" };
          sw.installedBuild = c.build; sw.installed = { build: c.build, hash: c.hash };
          return { ok: true };
        }
        case "trust-record": return { ok: false, reason: "unsupported" };
        default: return { ok: false, reason: "unknown" };
      }
    },
  };
  return sw;
}

/** Peers that hold `release` (or only part of it). */
export function fakePeers(release, { lack = new Set(), tamper = new Set(), manifest = true } = {}) {
  const p = { calls: [], manifests: 0, caps: { enabled: false },
    async getManifest(mh) { p.manifests++; return manifest && mh === release.hash ? structuredClone(release.manifest) : null; },
    async getChunk(h) { p.calls.push(h); if (lack.has(h)) return null; const b = release.chunks.get(h); if (!b) return null; if (tamper.has(h)) { const t = b.slice(); t[0] ^= 1; return t; } return b; },
    sync() {}, advertiseAll() {},
  };
  return p;
}
export function fakeHelia(release, { have = true } = {}) {
  const h = { fetched: [], provided: [], async fetch(sha, size) { h.fetched.push(sha); const b = have ? release.chunks.get(sha) : null; return b && b.length === size ? b : null; }, async provide(sha, bytes) { h.provided.push(sha); } };
  return h;
}
/** An origin as a fetch(): serves release/manifest-<build>.json and release/chunk/<h>; `down` makes every call throw. */
export function fakeOrigin(releases, { down = false, tamper = new Set() } = {}) {
  const o = { urls: [] };
  o.fetch = async (url) => {
    o.urls.push(String(url));
    if (down) throw new Error("origin down");
    const res = (body, status = 200) => ({ ok: status === 200, status, arrayBuffer: async () => body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength), text: async () => new TextDecoder().decode(body) });
    const u = new URL(url);
    for (const r of releases) {
      if (u.pathname.endsWith(`/release/manifest-${r.build}.json`)) return res(new TextEncoder().encode(JSON.stringify(r.manifest)));
      const m = /\/release\/chunk\/([0-9a-f]{64})$/.exec(u.pathname);
      if (m && r.chunks.has(m[1])) { const b = r.chunks.get(m[1]).slice(); if (tamper.has(m[1])) b[0] ^= 1; return res(b); }
    }
    return res(new Uint8Array(), 404);
  };
  return o;
}

export function setup({ release, peers, helia, origin, installed = null, sw: swOpts = {}, extra = {} } = {}) {
  const store = fakeStore();
  const sw = fakeSw({ store, installed, ...swOpts });
  const notices = [], events = [];
  const u = new Updater({
    pinned: PINS, store, peers: peers ?? null, helia: helia ?? null, sw, fetch: origin?.fetch ?? (async () => { throw new Error("no origin"); }),
    origin: "https://pocagi.test/", now: () => NOW, notice: (i) => notices.push(i), onEvent: (e) => events.push(e),
    reload: () => { u.reloaded = true; }, peerFetch: () => true, ...extra,
  });
  u.attach();
  return { u, store, sw, notices, events };
}
export { markInstalled };
