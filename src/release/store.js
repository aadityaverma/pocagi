// pocagi.release/v1 chunk store (spec specs/R0-release-v1.md, 5, 10.1, 10.7).
//
// Content-addressed: a chunk is named by the lower-case hex sha256 of its
// bytes. `put` refuses bytes that do not hash to the key. Backing is the Cache
// API (`pocagi-shell-chunks`, 10.1) with an OPFS fallback; both are injectable
// so the tests run in Node with in-memory fakes.
//
// Retention (10.7): keep two committed builds (the active one and the previous),
// one on mobile. Eviction order when space is short:
//   1. the uncommitted half-stage (a new stage replaces it),
//   2. chunks no kept build and no pending stage references,
//   3. committed builds beyond the keep count (oldest first, never the active one).
// The serving build (setServing: what the worker is answering requests from,
// which can trail the active one until the page reloads) is kept in addition to
// the keep count.
// Nothing else is ever touched: model caches live in other caches and are not
// opened by this module. If it still does not fit, beginStage answers `quota`.
//
// Bookkeeping (which chunks each build references) is a small JSON entry kept in
// the same backend, so a `sw_kill` that clears `pocagi-shell-*` clears it too.

export const CHUNK_CACHE = 'pocagi-shell-chunks';
export const MAX_STAGE_BYTES = 256 * 1024 * 1024;
export const KEEP_DESKTOP = 2;
export const KEEP_MOBILE = 1;
export const MOBILE_QUOTA_BYTES = 1024 * 1024 * 1024; // a quota below 1 GiB counts as mobile

const HEX64 = /^[0-9a-f]{64}$/;
const INDEX_KEY = 'index';

export class StoreError extends Error {
  constructor(code, message) { super(message || code); this.name = 'StoreError'; this.code = code; }
}

export async function sha256Hex(bytes) {
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  let s = '';
  for (const b of d) s += b.toString(16).padStart(2, '0');
  return s;
}

// Mobile rule (10.7): a user-agent hint, or a small storage quota.
export function detectMobile({ uaMobile, ua, quota } = {}) {
  if (uaMobile === true) return true;
  if (typeof ua === 'string' && /Android|iPhone|iPad|iPod|Mobile/i.test(ua)) return true;
  if (typeof quota === 'number' && quota > 0 && quota < MOBILE_QUOTA_BYTES) return true;
  return false;
}

// Flatten a manifest into [{sha256,size}] with the true size of every chunk.
export function manifestChunks(m) {
  const cs = m.chunkSize || 262144;
  const out = [];
  for (const f of m.files || []) {
    (f.chunks || []).forEach((h, i) => {
      out.push({ sha256: h, size: Math.min(cs, f.size - i * cs) });
    });
  }
  return out;
}

// ---- backends: { get, put, has, delete, keys } over string names -------------

export function cacheBackend(caches, { scope = 'https://pocagi.invalid/', cacheName = CHUNK_CACHE } = {}) {
  const prefix = `${scope}__pocagi/`;
  const url = (name) => prefix + name;
  let opened = null;
  const open = () => (opened ||= caches.open(cacheName));
  return {
    kind: 'cache',
    async has(name) { return !!(await (await open()).match(url(name))); },
    async get(name) {
      const r = await (await open()).match(url(name));
      return r ? new Uint8Array(await r.arrayBuffer()) : null;
    },
    async put(name, bytes) { await (await open()).put(url(name), new Response(bytes)); },
    async delete(name) { return (await open()).delete(url(name)); },
    async keys() {
      const out = [];
      for (const req of await (await open()).keys()) {
        const u = typeof req === 'string' ? req : req.url;
        if (u.startsWith(prefix)) out.push(u.slice(prefix.length));
      }
      return out;
    },
  };
}

// `getRoot` resolves to an OPFS directory handle (navigator.storage.getDirectory()).
export function opfsBackend(getRoot, { dirName = 'pocagi-chunks' } = {}) {
  let dir = null;
  const open = async () => (dir ||= await (await getRoot()).getDirectoryHandle(dirName, { create: true }));
  const file = (name) => name.replace(/\//g, '_');
  const unfile = (f) => f.replace(/_/g, '/');
  const notFound = (e) => e && (e.name === 'NotFoundError' || e.code === 8);
  return {
    kind: 'opfs',
    async has(name) {
      try { await (await open()).getFileHandle(file(name)); return true; }
      catch (e) { if (notFound(e)) return false; throw e; }
    },
    async get(name) {
      try {
        const fh = await (await open()).getFileHandle(file(name));
        return new Uint8Array(await (await fh.getFile()).arrayBuffer());
      } catch (e) { if (notFound(e)) return null; throw e; }
    },
    async put(name, bytes) {
      const fh = await (await open()).getFileHandle(file(name), { create: true });
      const w = await fh.createWritable();
      await w.write(bytes);
      await w.close();
    },
    async delete(name) {
      try { await (await open()).removeEntry(file(name)); return true; }
      catch (e) { if (notFound(e)) return false; throw e; }
    },
    async keys() {
      const out = [];
      for await (const [n] of (await open()).entries()) out.push(unfile(n));
      return out;
    },
  };
}

function pickBackend({ backend, caches, opfsRoot, scope }) {
  if (backend && typeof backend.get === 'function') return backend;
  const want = backend || 'auto';
  if (want !== 'opfs' && caches) return cacheBackend(caches, { scope });
  if (want !== 'cache' && opfsRoot) return opfsBackend(opfsRoot);
  throw new StoreError('no-backend', 'neither the Cache API nor OPFS is available');
}

// ---- the store ----------------------------------------------------------------

// opts: { caches, opfsRoot, backend, scope, estimate, mobile, keep, hash,
//         reserveBytes, maxStageBytes, onEvict }
//   estimate()  -> {usage, quota}; defaults to navigator.storage.estimate
//   mobile      -> boolean | () => boolean; default detectMobile(navigator, quota)
//   onEvict(ev) -> called with {step, ...} for each eviction step (used by tests/logs)
export function createChunkStore(opts = {}) {
  const g = globalThis;
  const be = pickBackend({
    backend: opts.backend,
    caches: 'caches' in opts ? opts.caches : g.caches,
    opfsRoot: 'opfsRoot' in opts ? opts.opfsRoot : (g.navigator?.storage?.getDirectory ? () => g.navigator.storage.getDirectory() : null),
    scope: opts.scope,
  });
  const estimate = opts.estimate || (() => g.navigator.storage.estimate());
  const hash = opts.hash || sha256Hex;
  const reserve = opts.reserveBytes || 0;
  const maxStage = opts.maxStageBytes || MAX_STAGE_BYTES;
  const note = (ev) => { try { opts.onEvict?.(ev); } catch { /* observer only */ } };
  const cname = (h) => `chunk/${h}`;

  let queue = Promise.resolve();
  const serial = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  async function readIndex() {
    const b = await be.get(INDEX_KEY);
    if (b) {
      try {
        const j = JSON.parse(new TextDecoder().decode(b));
        if (j && j.v === 1 && j.builds) return j;
      } catch { /* corrupt: start empty, GC cleans the chunks up */ }
    }
    return { v: 1, active: null, serving: null, builds: {}, stage: null };
  }
  const writeIndex = (ix) => be.put(INDEX_KEY, new TextEncoder().encode(JSON.stringify(ix)));

  async function room() {
    const e = await estimate();
    return Math.max(0, (e.quota || 0) - (e.usage || 0) - reserve);
  }
  async function isMobile() {
    if (typeof opts.mobile === 'function') return !!(await opts.mobile());
    if (typeof opts.mobile === 'boolean') return opts.mobile;
    const nav = g.navigator || {};
    let quota; try { quota = (await estimate()).quota; } catch { /* unknown */ }
    return detectMobile({ uaMobile: nav.userAgentData?.mobile, ua: nav.userAgent, quota });
  }
  async function keepCount() {
    return opts.keep || ((await isMobile()) ? KEEP_MOBILE : KEEP_DESKTOP);
  }

  const referenced = (ix) => {
    const s = new Set();
    for (const b of Object.values(ix.builds)) for (const h of b.chunks) s.add(h);
    if (ix.stage) for (const h of ix.stage.chunks) s.add(h);
    return s;
  };

  async function gcIx(ix) {
    const ref = referenced(ix);
    const dropped = [];
    for (const n of await be.keys()) {
      if (!n.startsWith('chunk/')) continue;
      const h = n.slice(6);
      if (!ref.has(h)) { await be.delete(n); dropped.push(h); }
    }
    if (dropped.length) note({ step: 'gc', chunks: dropped.length });
    return dropped.length;
  }

  // committed builds beyond `keep`, oldest first; never the active or serving one
  function evictable(ix, keep) {
    const nums = Object.keys(ix.builds).sort((a, b) => Number(b) - Number(a));
    const kept = new Set();
    if (ix.active && ix.builds[ix.active]) kept.add(ix.active);
    for (const n of nums) { if (kept.size >= keep) break; kept.add(n); }
    return nums.filter((n) => !kept.has(n) && n !== ix.serving).reverse();
  }

  async function pruneIx(ix) {
    const keep = await keepCount();
    const gone = evictable(ix, keep);
    for (const n of gone) { delete ix.builds[n]; note({ step: 'build', build: n }); }
    return gone;
  }

  return {
    backendKind: be.kind || 'custom',

    has(h) { return HEX64.test(h) ? be.has(cname(h)) : Promise.resolve(false); },

    async get(h, { verify = false } = {}) {
      if (!HEX64.test(h)) return null;
      const b = await be.get(cname(h));
      if (b && verify && (await hash(b)) !== h) { await be.delete(cname(h)); return null; }
      return b;
    },

    // Refuses bytes whose sha256 is not `h` (StoreError 'hash-mismatch').
    async put(h, bytes) {
      if (!HEX64.test(h)) throw new StoreError('bad-key', 'chunk key must be 64 lower-case hex');
      if (!(bytes instanceof Uint8Array)) bytes = new Uint8Array(bytes);
      if ((await hash(bytes)) !== h) throw new StoreError('hash-mismatch', `bytes do not hash to ${h}`);
      return serial(async () => {
        if (await be.has(cname(h))) return false;
        if (bytes.length > (await room())) throw new StoreError('quota', 'not enough storage for this chunk');
        try { await be.put(cname(h), bytes); }
        catch (e) {
          if (e && (e.name === 'QuotaExceededError' || e.code === 22)) throw new StoreError('quota', 'storage quota exceeded');
          throw e;
        }
        return true;
      });
    },

    delete(h) { return HEX64.test(h) ? be.delete(cname(h)) : Promise.resolve(false); },

    // Start staging `manifest` ({build, chunkSize, files}). `manifestHash` (or
    // manifest.manifestHash) records the hash and manifest for committed(). Replaces any pending
    // stage, makes room by the 10.7 order, and answers {ok:true} or
    // {ok:false, reason:'quota'|'too-large', needed, free}.
    beginStage(manifest, manifestHash) {
      return serial(async () => {
        const { manifestHash: ownHash, ...signed } = manifest;
        const mh = manifestHash ?? ownHash ?? null;
        const build = String(manifest.build);
        const chunks = manifestChunks(manifest);
        const uniq = new Map();
        for (const c of chunks) uniq.set(c.sha256, c.size);
        const total = chunks.reduce((s, c) => s + c.size, 0);
        if (total > maxStage) return { ok: false, reason: 'too-large', needed: total, free: await room() };
        const ix = await readIndex();
        // 1. the old half-stage goes; the new one is registered before any GC
        if (ix.stage) note({ step: 'stage', build: ix.stage.build });
        ix.stage = { build, chunks: [...uniq.keys()], size: total, ...(mh ? { manifestHash: mh, manifest: JSON.stringify(signed) } : {}) };
        await writeIndex(ix);
        const needed = async () => {
          let n = 0;
          for (const [h, size] of uniq) if (!(await be.has(cname(h)))) n += size;
          return n;
        };
        let need = await needed();
        let free = await room();
        if (need > free) {
          await gcIx(ix); // 2. unreferenced chunks
          need = await needed(); free = await room();
        }
        if (need > free) {
          const keep = await keepCount();
          for (const n of evictable(ix, keep)) { // 3. builds beyond the keep count
            delete ix.builds[n];
            note({ step: 'build', build: n });
            await writeIndex(ix);
            await gcIx(ix);
            need = await needed(); free = await room();
            if (need <= free) break;
          }
        }
        if (need > free) {
          return { ok: false, reason: 'quota', needed: need, free };
        }
        return { ok: true, needed: need, free };
      });
    },

    // Chunks of the pending stage that are not stored yet (what to fetch).
    missing() {
      return serial(async () => {
        const ix = await readIndex();
        if (!ix.stage) return [];
        const out = [];
        for (const h of ix.stage.chunks) if (!(await be.has(cname(h)))) out.push(h);
        return out;
      });
    },

    // Promote the pending stage to a committed build and make it active. Fails
    // if any of its chunks is absent. Then prune to the keep count and GC.
    commitStage() {
      return serial(async () => {
        const ix = await readIndex();
        if (!ix.stage) throw new StoreError('no-stage');
        for (const h of ix.stage.chunks) {
          if (!(await be.has(cname(h)))) throw new StoreError('incomplete', `chunk ${h} is not stored`);
        }
        const { build, ...record } = ix.stage;
        ix.builds[build] = record;
        ix.active = build;
        ix.stage = null;
        await pruneIx(ix);
        await writeIndex(ix);
        await gcIx(ix);
        return { build, kept: Object.keys(ix.builds).sort() };
      });
    },

    // switch-build back to an older kept build (revoke fallback). null: no
    // build is active (the origin serves), so the old one may be dropped.
    setActive(build) {
      return serial(async () => {
        const ix = await readIndex();
        if (build !== null && !ix.builds[build]) throw new StoreError('unknown-build');
        ix.active = build === null ? null : String(build);
        await writeIndex(ix);
      });
    },

    // Forget a committed build and collect the chunks no other build or pending
    // stage references. Refuses the active and the serving build (StoreError 'in-use'). Answers
    // false for a build that is not committed.
    async dropBuild(build) {
      return serial(async () => {
        const ix = await readIndex();
        const n = String(build);
        if (!ix.builds[n]) return false;
        if (n === ix.active || n === ix.serving) throw new StoreError('in-use', `build ${n} is in use`);
        delete ix.builds[n];
        await writeIndex(ix);
        note({ step: 'build', build: n });
        await gcIx(ix);
        return true;
      });
    },

    // Drop the pending stage and collect what only it referenced.
    abortStage() {
      return serial(async () => {
        const ix = await readIndex();
        ix.stage = null;
        await writeIndex(ix);
        return gcIx(ix);
      });
    },

    // Prune builds beyond the keep count (a build that stopped serving), then
    // collect every chunk that no kept build or pending stage references.
    gc() {
      return serial(async () => {
        const ix = await readIndex();
        if ((await pruneIx(ix)).length) await writeIndex(ix);
        return gcIx(ix);
      });
    },

    // The build the worker is serving from; null when it serves none. Persisted.
    setServing(build) {
      return serial(async () => {
        const ix = await readIndex();
        const n = build == null ? null : String(build);
        if ((ix.serving ?? null) === n) return;
        ix.serving = n;
        await writeIndex(ix);
      });
    },
    serving() { return serial(async () => (await readIndex()).serving ?? null); },

    // Every committed build, newest first: what this client can serve to others.
    // `manifest` is its JSON text. Both are null for a build staged without a hash.
    committed() {
      return serial(async () => {
        const { builds } = await readIndex();
        return Object.keys(builds).sort((a, b) => Number(b) - Number(a)).map((build) => ({
          build,
          manifestHash: builds[build].manifestHash ?? null,
          chunks: [...builds[build].chunks],
          manifest: builds[build].manifest ?? null,
        }));
      });
    },

    state() {
      return serial(async () => {
        const ix = await readIndex();
        return {
          active: ix.active,
          serving: ix.serving ?? null,
          builds: Object.keys(ix.builds).sort(),
          stage: ix.stage ? ix.stage.build : null,
          keep: await keepCount(),
        };
      });
    },
  };
}
