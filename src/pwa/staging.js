// Staging, trust and serving logic for the pocagi service worker (spec specs/R0-release-v1.md, 6, 7, 10, 11).
// Everything environmental is injected (caches, chunk store, trust store, fetch, clock, notifier), so the whole
// thing runs in Node tests with fakes. src/pwa/sw.js wires the real globals.
//
// Trust boundary: pages fetch, verify and stage chunks; this module re-verifies the manifest and every chunk at
// stage-commit, writes the commit record last, and serves only what a commit record names. Manifests read back from
// the Cache API are re-verified (signature + hash) because a same-origin page can write to Cache storage too.
import {
  parseManifest, verifyManifest, manifestHash, newTrustState, activeKeys, applyTrust, markInstalled, checkPins,
  sha256Hex, LIMITS, CONTENT_TYPES,
} from "../release/manifest.js";

export const MANIFEST_CACHE = "pocagi-shell-manifests";
export const MSG_LIMIT = 64 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;
const STAMP = /^\d{14}$/;
const big = (s) => BigInt(s);
const gt = (a, b) => big(a) > big(b);
const ok = (extra) => ({ ok: true, ...extra });
const no = (reason, extra) => ({ ok: false, reason, ...extra });

/** Headers for every synthesised response (11.1). `type` comes from the signed manifest, never the extension. */
export function stagedHeaders(type, size) {
  return {
    "Content-Type": type,
    "Content-Length": String(size),
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "no-store",
    "x-pocagi-source": "staged",
  };
}

export function verifyFailedResponse() {
  return new Response("pocagi: this file failed release verification", {
    status: 502,
    headers: { "content-type": "text/plain; charset=utf-8", "x-pocagi-verify": "failed", "x-content-type-options": "nosniff", "cache-control": "no-store" },
  });
}

export function createStaging(deps) {
  const {
    caches, store, trust, pins = [], minBuild = null, revoked: bakedRevoked, ownBuild, scope,
    fetch: doFetch = globalThis.fetch, now = () => Date.now(), notify = () => {}, estimate,
  } = deps;
  const origin = new URL(scope).origin;
  const kp = (n) => `${scope}__pocagi/${n}`;

  // ---- persisted state ----------------------------------------------------------------------------------------
  let S = null; // newTrustState shape (pinned from sw.js)
  let X = null; // extras: { activeBuild, own, staging }
  let enabled = false;
  let route = { activeBuild: null, paths: new Set(), ownPaths: new Set() };
  const manifestMem = new Map(); // hash -> verified manifest
  let next = null; // verified manifest of a newer build, see loadNext()
  let ready = null;
  let loaded = false;

  let chain = Promise.resolve();
  const serial = (fn) => { const r = chain.then(fn, fn); chain = r.catch(() => {}); return r; };

  async function mf() { return caches.open(MANIFEST_CACHE); }
  async function mfPut(name, text) { await (await mf()).put(kp(name), new Response(text)); }
  async function mfGet(name) { const r = await (await mf()).match(kp(name)); return r ? r.text() : null; }
  async function mfDel(name) { return (await mf()).delete(kp(name)); }
  async function mfKeys(prefix) {
    const out = [], full = kp(prefix);
    for (const r of await (await mf()).keys()) { const u = typeof r === "string" ? r : r.url; if (u.startsWith(full)) out.push(u.slice(full.length)); }
    return out;
  }

  const rotPins = pins.filter((k) => k.role === "rotation").map((k) => k.keyId);
  const baseState = () => newTrustState({ pinned: pins, revoked: bakedRevoked });
  async function loadState() {
    const p = await trust.load();
    const st = baseState();
    X = { activeBuild: null, own: null, staging: null };
    if (p && p.v === 1) {
      // Persisted trust is bound to the pinned rotation keys it was accepted under (12.3). When an origin deploy drops
      // one of them, everything its records did (added, retired, revoked keys and builds, seq) is forgotten: the pins
      // and the REVOKED list of this sw.js are all that is left. Adding a pin changes nothing.
      const bound = Array.isArray(p.rotPins) && p.rotPins.every((id) => rotPins.includes(id));
      if (bound) {
        st.added = p.added ?? []; st.retired = p.retired ?? [];
        const seen = new Set(st.revoked.keys.map((k) => `${k.keyId}/${k.validUntilBuild ?? ""}`));
        for (const k of p.revoked?.keys ?? []) if (!seen.has(`${k.keyId}/${k.validUntilBuild ?? ""}`)) st.revoked.keys.push(k);
        st.revoked.builds = [...new Set([...st.revoked.builds, ...(p.revoked?.builds ?? [])])];
        st.maxRotSeq = p.maxRotSeq ?? 0;
      }
      X = { activeBuild: p.activeBuild ?? null, own: p.own ?? null, staging: p.staging ?? null };
      // An installed build signed by a key the dropped records added must not stay as the rollback floor.
      if (bound || pins.some((k) => k.keyId === p.installedKeyId)) {
        st.installedBuild = p.installedBuild ?? null; st.installedHash = p.installedHash ?? null; st.installedKeyId = p.installedKeyId ?? null;
      } else {
        X.activeBuild = null; X.staging = null;
      }
    }
    S = st;
  }
  async function persist() {
    await trust.save({
      v: 1, rotPins, added: S.added, retired: S.retired, revoked: S.revoked, maxRotSeq: S.maxRotSeq,
      installedBuild: S.installedBuild, installedHash: S.installedHash, installedKeyId: S.installedKeyId,
      activeBuild: X.activeBuild, own: X.own, staging: X.staging,
    });
  }
  const installedRef = () => (S.installedBuild ? { build: S.installedBuild, hash: S.installedHash } : null);
  const vctx = (over = {}) => ({ active: activeKeys(S), installed: null, minBuild, now: now(), revoked: S.revoked, ...over });

  // ---- committed builds -----------------------------------------------------------------------------------------
  /** Read a manifest back from storage and re-verify it. Returns the manifest or null. */
  async function loadManifest(hash) {
    if (manifestMem.has(hash)) return manifestMem.get(hash);
    const text = await mfGet(`manifest/${hash}`);
    if (text === null) return null;
    const p = parseManifest(text);
    if (!p.ok) return null;
    // Lenient on purpose: signature by a pinned/added key only. Revocation and the build floor are applied by
    // refused() and by the callers, so that a revoked build can still be found, evicted or fallen back from.
    const v = await verifyManifest(p.manifest, vctx({
      active: activeKeys({ ...S, retired: [], revoked: { builds: [], keys: [] } }), minBuild: null, revoked: { builds: [], keys: [] },
    }));
    if (!v.ok || v.hash !== hash) return null;
    manifestMem.set(hash, p.manifest);
    return p.manifest;
  }
  async function commitRecord(build) {
    const t = await mfGet(`commit/${build}`);
    if (t === null) return null;
    try { const r = JSON.parse(t); return r && r.build === build && HEX64.test(r.manifestHash) ? r : null; } catch { return null; }
  }
  /** { record, manifest } of a committed build, or null (no commit record, or the manifest does not verify). */
  async function loadCommitted(build) {
    const record = await commitRecord(build);
    if (!record) return null;
    const manifest = await loadManifest(record.manifestHash);
    return manifest && manifest.build === build ? { record, manifest } : null;
  }
  async function committedBuilds() {
    const out = [];
    for (const b of await mfKeys("commit/")) { if (STAMP.test(b)) { const c = await loadCommitted(b); if (c) out.push(c); } }
    return out.sort((a, b) => (gt(a.manifest.build, b.manifest.build) ? -1 : 1));
  }
  /** Is the key that signed `build` no longer good for it: revoked or retired (6.4: with no validUntilBuild, for all). */
  const keyRefused = (keyId, build) => {
    const k = activeKeys(S).find((x) => x.keyId === keyId && x.role === "release");
    return !k || (!!k.validUntilBuild && gt(build, k.validUntilBuild));
  };
  const refused = (m) => S.revoked.builds.includes(m.build) || keyRefused(m.keyId, m.build);

  // The worker of the previous build shares the trust store and may write its own `own` over ours, so the hash of
  // each build's manifest is also kept under its own name.
  async function ownHash() {
    if (X.own?.build === ownBuild) return X.own.hash;
    const t = await mfGet(`own/${ownBuild}`);
    return t !== null && HEX64.test(t) ? t : null;
  }
  async function loadOwn() {
    const h = await ownHash();
    return h ? loadManifest(h) : null;
  }

  // The newest build later than this worker's that a navigation has verified (a deploy this worker has not been
  // replaced for yet). Its unstamped files (workers, ORT) are accepted beside our own.
  async function loadNext() {
    const t = await mfGet("next");
    if (t === null) return null;
    const p = parseManifest(t);
    return p.ok && gt(p.manifest.build, ownBuild) && (await usable(p.manifest)) ? p.manifest : null;
  }

  async function refreshRoute() {
    let ownPaths = new Set(), paths = new Set(), activeBuild = null;
    next = null;
    if (enabled) {
      const m = await loadOwn();
      next = await loadNext();
      for (const x of [m, next]) for (const f of x?.files ?? []) ownPaths.add(f.path);
    }
    if (enabled && X.activeBuild && X.activeBuild !== ownBuild) {
      const c = await loadCommitted(X.activeBuild);
      if (c && !refused(c.manifest)) { activeBuild = X.activeBuild; paths = new Set(c.manifest.files.map((f) => f.path)); }
    }
    route = { activeBuild, paths, ownPaths };
    await syncServing();
  }

  /** Tell the chunk store which build is served from it, so retention keeps that one. */
  async function syncServing() {
    try { if (typeof store.setServing === "function") await store.setServing(X.activeBuild !== ownBuild ? X.activeBuild : null); } catch { /* retention index only */ }
  }

  async function dropCommitted(build) {
    const rec = await commitRecord(build);
    await mfDel(`commit/${build}`); // the commit record goes first: nothing can be served without it
    if (rec) { manifestMem.delete(rec.manifestHash); await mfDel(`manifest/${rec.manifestHash}`); }
    try {
      if (typeof store.dropBuild !== "function") return;
      await syncServing();
      const s = await store.state();
      // The store's active build is the last committed one, which need not be the one served here.
      if (s.active === build && X.activeBuild !== build) await store.setActive(s.builds.includes(X.activeBuild) ? X.activeBuild : null);
      await store.dropBuild(build);
    } catch { /* retention catches up at the next commit */ }
  }

  // ---- start-up -------------------------------------------------------------------------------------------------
  function init() {
    return (ready ||= serial(async () => {
      await loadState();
      const pc = await checkPins(pins);
      enabled = pc.ok && STAMP.test(ownBuild ?? "");
      if (enabled) await sweepRevoked();
      await refreshRoute();
      loaded = true;
    }));
  }

  /** D5 / 10.6.1: the worker's own manifest. Throws (so `install` fails) on any problem. */
  function installOwn() {
    return serial(async () => {
      if (!S) await loadState();
      const pc = await checkPins(pins);
      enabled = pc.ok && STAMP.test(ownBuild ?? "");
      if (!enabled) return { ok: true, skipped: true };
      const res = await doFetch(`${scope}release/manifest-${ownBuild}.json`, { cache: "no-store", credentials: "same-origin" });
      if (!res.ok) throw new Error(`own manifest: HTTP ${res.status}`);
      const text = await res.text();
      const p = parseManifest(text);
      if (!p.ok) throw new Error(`own manifest: ${p.reason}`);
      if (p.manifest.build !== ownBuild) throw new Error("own manifest: wrong build");
      // Standalone check: an operator rollback of the origin must not stop an older worker from running (10.5).
      const v = await verifyManifest(p.manifest, vctx());
      if (!v.ok) throw new Error(`own manifest: ${v.reason}`);
      manifestMem.set(v.hash, p.manifest);
      await mfPut(`manifest/${v.hash}`, JSON.stringify(p.manifest));
      X.own = { build: ownBuild, hash: v.hash };
      await mfPut(`own/${ownBuild}`, v.hash);
      if (!S.installedBuild || gt(ownBuild, S.installedBuild)) S = markInstalled(S, p.manifest, v.hash);
      await persist();
      await refreshRoute();
      return { ok: true, hash: v.hash };
    });
  }

  /** Activate step (10.5): drop a peer build older than this worker; GC. */
  function onActivate() {
    return serial(async () => {
      // Read the store again: the previous worker may have written it (records, its own `own`) since we installed.
      await loadState();
      const h = await ownHash();
      const m = h ? await loadManifest(h) : null;
      if (m) {
        X.own = { build: ownBuild, hash: h };
        if (!refused(m) && (!S.installedBuild || gt(ownBuild, S.installedBuild))) S = markInstalled(S, m, h);
      }
      for (const n of await mfKeys("own/")) if (n !== ownBuild) await mfDel(`own/${n}`);
      if (X.activeBuild && gt(ownBuild, X.activeBuild)) X.activeBuild = null;
      await persist();
      await refreshRoute();
      try { await store.gc(); } catch { /* best effort */ }
      await reconcile();
    });
  }

  // ---- revoke sweep (7.2) ---------------------------------------------------------------------------------------
  async function sweepRevoked() {
    const evicted = [];
    let fallback = null;
    const all = await committedBuilds();
    // committedBuilds() checks signatures only; revoked and retired keys and revoked builds are refused here
    for (const c of all) {
      if (!refused(c.manifest)) continue;
      if (c.manifest.build === X.activeBuild) continue;
      await dropCommitted(c.manifest.build);
      evicted.push(c.manifest.build);
    }
    const act = X.activeBuild;
    const activeRefused = !!act && (() => { const c = all.find((x) => x.manifest.build === act); return !c || refused(c.manifest); })();
    const installedRefused = !!S.installedBuild && (S.revoked.builds.includes(S.installedBuild)
      || (!!S.installedKeyId && keyRefused(S.installedKeyId, S.installedBuild)));
    if (activeRefused) { X.activeBuild = null; await dropCommitted(act); evicted.push(act); }
    if (activeRefused || (installedRefused && !X.activeBuild)) {
      // 7.2 step 3, the one way installedBuild goes down: newest committed, non-revoked build at or above the floor
      const cand = (await committedBuilds()).find((c) => !refused(c.manifest) && (!minBuild || !gt(minBuild, c.manifest.build)));
      if (cand) {
        X.activeBuild = cand.manifest.build;
        S = { ...S, installedBuild: cand.manifest.build, installedHash: cand.record.manifestHash, installedKeyId: cand.manifest.keyId };
        try { await store.setActive(cand.manifest.build); } catch { /* index may lag */ }
        fallback = { build: cand.manifest.build };
      } else {
        const ownM = await loadOwn();
        const ownOk = !!ownM && !refused(ownM);
        if (ownOk) S = { ...S, installedBuild: ownM.build, installedHash: await ownHash(), installedKeyId: ownM.keyId };
        fallback = { build: ownOk ? ownM.build : null, reload: true }; // back to the origin
      }
    }
    await persist();
    await refreshRoute();
    if (fallback) notify({ t: "switch-fallback", ...fallback });
    return { evicted, fallback };
  }

  // ---- messages (10.2) ------------------------------------------------------------------------------------------
  const sameOriginWindow = (sender) => {
    if (!sender || sender.type !== "window" || typeof sender.url !== "string") return false;
    try { return new URL(sender.url).origin === origin; } catch { return false; }
  };

  /** Returns the reply object, or null when the message must be ignored (not from a window of our origin, not ours). */
  async function handleMessage(msg, sender) {
    if (!sameOriginWindow(sender)) return null;
    if (!msg || typeof msg !== "object" || msg.v !== 1 || typeof msg.t !== "string") return null;
    await init();
    if (!enabled) return no("unpinned");
    if (msg.t !== "stage-begin") {
      let n; try { n = JSON.stringify(msg).length; } catch { n = Infinity; }
      if (n > MSG_LIMIT) return no("too-big");
    }
    try {
      switch (msg.t) {
        case "stage-begin": return await serial(() => stageBegin(msg));
        case "stage-chunk-ack": return ok();
        case "stage-commit": return await serial(() => stageCommit(msg));
        case "switch-build": return await serial(() => switchBuild(msg));
        case "status": return await serial(() => status());
        case "evict": return await serial(() => evict(msg));
        case "trust-record": return await serial(() => trustRecord(msg));
        default: return no("unknown-message");
      }
    } catch (e) {
      return no("error", { detail: String(e && e.message || e) });
    }
  }

  /** 7.1: two signed manifests for one stamp. The committed one stays, unless its key or build is refused by now. */
  const equivocates = (committed, hash) => !!committed && committed.record.manifestHash !== hash && !refused(committed.manifest);
  function equivocation(build) {
    notify({ t: "equivocation", build });
    return no("equivocation");
  }

  async function stageBegin(msg) {
    const p = parseManifest(msg.manifest);
    if (!p.ok) return no(p.reason === "schema-newer" ? "schema-newer" : p.reason, { detail: p.detail });
    const m = p.manifest;
    const v = await verifyManifest(m, vctx({ installed: installedRef() }));
    if (!v.ok) {
      if (v.reason === "equivocation") notify({ t: "equivocation", build: m.build });
      return no(v.reason, { detail: v.detail });
    }
    if (!m.files.some((f) => f.path === "index.html")) return no("bad-shape", { detail: "no index.html" });
    const have = await loadCommitted(m.build);
    if (equivocates(have, v.hash)) return equivocation(m.build);
    if (have && have.record.manifestHash === v.hash) return ok({ build: m.build, manifestHash: v.hash, need: [], committed: true });
    const b = await store.beginStage(m, v.hash);
    if (!b.ok) return no("quota", { detail: b.reason, needed: b.needed, free: b.free });
    X.staging = { build: m.build, hash: v.hash, manifest: m };
    await persist();
    return ok({ build: m.build, manifestHash: v.hash, need: await store.missing() });
  }

  async function concat(parts, size) {
    const out = new Uint8Array(size);
    let o = 0;
    for (const c of parts) { out.set(c, o); o += c.length; }
    return out;
  }

  async function stageCommit(msg) {
    const { build, manifestHash: mh } = msg;
    if (typeof build !== "string" || !STAMP.test(build) || typeof mh !== "string" || !HEX64.test(mh)) return no("bad-shape");
    const done = await loadCommitted(build);
    if (done && done.record.manifestHash === mh) return ok({ build, manifestHash: mh, idempotent: true, bad: [], missing: [] });
    if (equivocates(done, mh)) return equivocation(build);
    if (!X.staging || X.staging.build !== build || X.staging.hash !== mh) return no("no-stage");

    // 1. the manifest again, from scratch: signature, rollback, revoke, clock
    const p = parseManifest(X.staging.manifest);
    if (!p.ok) return no(p.reason);
    const m = p.manifest;
    const v = await verifyManifest(m, vctx({ installed: installedRef() }));
    if (!v.ok) return no(v.reason, { detail: v.detail });
    if (v.hash !== mh) return no("no-stage");
    if (!m.files.some((f) => f.path === "index.html")) return no("bad-shape", { detail: "no index.html" });

    // 2. every chunk, re-hashed here; whole-file hash recomputed from the bytes
    const bad = [], missing = [];
    const cs = m.chunkSize;
    const checked = new Map(); // chunk hash -> true when good (a chunk shared by several files is hashed once)
    for (const f of m.files) {
      const parts = [];
      let fileOk = true;
      for (let i = 0; i < f.chunks.length; i++) {
        const h = f.chunks[i];
        const want = Math.min(cs, f.size - i * cs);
        const bytes = await store.get(h);
        if (!bytes) { if (!missing.includes(h)) missing.push(h); fileOk = false; continue; }
        if (bytes.length !== want || (!checked.get(h) && (await sha256Hex(bytes)) !== h)) {
          if (!bad.includes(h)) bad.push(h);
          fileOk = false;
          continue;
        }
        checked.set(h, true);
        parts.push(bytes);
      }
      if (fileOk && f.size > 0) {
        const whole = await concat(parts, f.size);
        if ((await sha256Hex(whole)) !== f.sha256) { fileOk = false; for (const h of f.chunks) if (!bad.includes(h)) bad.push(h); }
      } else if (fileOk && f.size === 0 && (await sha256Hex(new Uint8Array(0))) !== f.sha256) {
        fileOk = false; bad.push(f.sha256);
      }
    }
    if (bad.length || missing.length) {
      for (const h of bad) await store.delete(h);
      return no(bad.length ? "bad-chunk" : "incomplete", { bad, missing });
    }

    if ((await store.state()).stage !== build) return no("no-stage", { detail: "chunk store stage differs" });

    // 3. write: manifest, store index, commit record LAST
    await mfPut(`manifest/${v.hash}`, JSON.stringify(m));
    manifestMem.set(v.hash, m);
    try { await store.commitStage(); }
    catch (e) { return no("store", { detail: String(e && e.code || e && e.message || e), bad: [], missing: [] }); }
    const source = ["peers", "origin", "mixed"].includes(msg.source) ? msg.source : "peers";
    await mfPut(`commit/${build}`, JSON.stringify({ build, manifestHash: v.hash, committedAt: new Date(now()).toISOString(), source }));
    X.staging = null;
    await persist();
    await reconcile();
    notify({ t: "staged", build, manifestHash: v.hash, source });
    return ok({ build, manifestHash: v.hash, bad: [], missing: [] });
  }

  /** Commit records of builds the chunk store no longer keeps (retention) are removed with their manifests. */
  async function reconcile() {
    let kept;
    try { kept = new Set((await store.state()).builds); } catch { return; }
    for (const b of await mfKeys("commit/")) {
      if (!kept.has(b) && b !== X.activeBuild) await dropCommitted(b);
    }
    await refreshRoute();
  }

  async function switchBuild(msg) {
    const { build } = msg;
    if (typeof build !== "string" || !STAMP.test(build)) return no("bad-shape");
    if (build === X.activeBuild) return ok({ build });
    const c = await loadCommitted(build);
    if (!c) return no("not-committed");
    const v = await verifyManifest(c.manifest, vctx());
    if (!v.ok) return no(v.reason);
    if (S.installedBuild && !gt(build, S.installedBuild)) return no("rollback", { detail: S.installedBuild });
    X.activeBuild = build; // activeBuild first, then installedBuild (10.5)
    await persist();
    S = markInstalled(S, c.manifest, c.record.manifestHash);
    await persist();
    try { await store.setActive(build); } catch { /* retention index only */ }
    await refreshRoute();
    return ok({ build });
  }

  async function status() {
    const committed = (await committedBuilds()).map((c) => ({ build: c.manifest.build, manifestHash: c.record.manifestHash }));
    let storage = null;
    try { storage = { ...(await store.state()), estimate: estimate ? await estimate() : null }; } catch { /* unknown */ }
    return {
      ok: true, installedBuild: S.installedBuild, ownBuild, active: X.activeBuild ?? ownBuild, committed,
      staging: X.staging ? { build: X.staging.build, manifestHash: X.staging.hash } : null, storage,
    };
  }

  async function evict(msg) {
    const { build } = msg;
    if (typeof build !== "string" || !STAMP.test(build)) return no("bad-shape");
    if (build === X.activeBuild) return no("active");
    let did = false;
    if (X.staging && X.staging.build === build) { X.staging = null; await persist(); try { await store.abortStage(); } catch { /* ok */ } did = true; }
    if (await commitRecord(build)) { await dropCommitted(build); did = true; }
    try { await store.gc(); } catch { /* best effort */ }
    await reconcile();
    return did ? ok({ build }) : no("unknown-build");
  }

  async function trustRecord(msg) {
    const r = await applyTrust(S, msg.record);
    if (!r.ok) return no(r.reason, { detail: r.detail });
    S = { ...r.state, revoked: r.state.revoked };
    await persist();
    manifestMem.clear();
    otherManifests.clear();
    await sweepRevoked(); // a rotation record can retire the key of a committed build too
    if (r.effects.kind === "revoke") notify({ t: "revoked", builds: msg.record.builds, keys: msg.record.keys });
    return ok({ effects: r.effects.kind });
  }

  // ---- serving (10.6, 11) ---------------------------------------------------------------------------------------
  const relOf = (url) => {
    const u = typeof url === "string" ? new URL(url, origin) : url;
    const sp = new URL(scope).pathname;
    return u.pathname.startsWith(sp) ? u.pathname.slice(sp.length) : null;
  };
  const isNavLike = (req, url) => req.mode === "navigate" || url.pathname.endsWith("/") || url.pathname.endsWith("/index.html");

  async function markDamaged(build) {
    if (X.activeBuild === build) { X.activeBuild = null; await persist(); }
    await dropCommitted(build);
    await refreshRoute();
    notify({ t: "damaged", build });
  }

  /** Response for a request the router called "staged", or null (caller then goes to the origin). */
  async function serve(req) {
    await init();
    const url = new URL(req.url, origin);
    const build = X.activeBuild;
    if (!build || build === ownBuild) return null;
    const c = await loadCommitted(build);
    if (!c || refused(c.manifest)) return null;
    const rel = isNavLike(req, url) ? "index.html" : relOf(url);
    const f = rel && c.manifest.files.find((x) => x.path === rel);
    if (!f) return null;
    const type = f.type;
    if (!CONTENT_TYPES.includes(type)) return null;
    for (const h of f.chunks) {
      if (!(await store.has(h))) { await markDamaged(build); return null; }
    }
    const headers = stagedHeaders(type, f.size);
    if ((req.method || "GET").toUpperCase() === "HEAD") return new Response(null, { status: 200, headers });
    let i = 0;
    const stream = new ReadableStream({
      async pull(ctl) {
        if (i >= f.chunks.length) { ctl.close(); return; }
        // every chunk is re-hashed on the way out: no unverified byte reaches the page, and a replaced chunk is "damaged"
        const bytes = await store.get(f.chunks[i], { verify: true });
        if (!bytes) { await markDamaged(build); ctl.error(new Error("pocagi: staged chunk missing")); return; }
        i++;
        ctl.enqueue(bytes);
      },
    });
    return new Response(stream, { status: 200, headers });
  }

  // ---- D5: origin-served files against the signed manifest (10.6.1) ----------------------------------------------
  async function ownManifest() {
    await init();
    return enabled ? loadOwn() : null;
  }
  const otherManifests = new Map(); // stamp -> signed manifest as fetched
  async function usable(m) {
    const v = await verifyManifest(m, vctx({ installed: installedRef() }));
    return v.ok && !equivocates(await loadCommitted(m.build), v.hash);
  }
  /** The manifest of build `stamp`, verified against the trust state as it is now, or null. */
  async function manifestForStamp(stamp) {
    if (stamp === ownBuild) return ownManifest();
    try {
      let m = otherManifests.get(stamp) ?? (next?.build === stamp ? next : null);
      if (!m) {
        const res = await doFetch(`${scope}release/manifest-${stamp}.json`, { cache: "no-store", credentials: "same-origin" });
        if (!res.ok) return null;
        const p = parseManifest(await res.text());
        if (!p.ok || p.manifest.build !== stamp) return null;
        m = p.manifest;
      }
      if (!(await usable(m))) return null;
      otherManifests.set(stamp, m);
      return m;
    } catch { return null; }
  }
  async function rememberNext(m) {
    if (next && !gt(m.build, next.build)) return;
    await mfPut("next", JSON.stringify(m));
    await refreshRoute();
  }

  /** Is `bytes` the index.html some verified manifest signs? `bodyText` supplies the stamp. */
  async function verifyNavigation(bytes, bodyText) {
    await init();
    if (!enabled) return ok({ skipped: true });
    const stamp = /v=(\d{14})/.exec(bodyText)?.[1];
    if (!stamp) return no("no-stamp");
    const m = await manifestForStamp(stamp);
    if (!m) return no("no-manifest");
    const f = m.files.find((x) => x.path === "index.html");
    if (!f || f.size !== bytes.length || (await sha256Hex(bytes)) !== f.sha256) return no("hash-mismatch");
    // Before the page sees it: the assets it is about to ask for are judged against this manifest.
    if (gt(stamp, ownBuild)) await rememberNext(m);
    return ok({ stamp });
  }

  /**
   * Is `bytes` the body a signed manifest lists for `rel`? `stamp` is the request's ?v=. A stamp newer than this
   * worker's build is judged by that build's manifest only, and fails when there is none. Otherwise our own manifest
   * decides, or for an unstamped request also the newer build a navigation has shown. `bytes` null = a response that
   * cannot be checked. Unlisted paths are `listed:false`; `newer:true` = matched a build other than ours.
   */
  async function verifyAsset(rel, bytes, stamp = null) {
    await init();
    if (!enabled) return ok({ skipped: true });
    const sources = [];
    if (STAMP.test(stamp ?? "") && gt(stamp, ownBuild)) {
      const m = await manifestForStamp(stamp);
      if (!m) return no("no-manifest");
      sources.push(m);
    } else {
      const m = await ownManifest();
      if (!m) return no("no-manifest");
      sources.push(m);
      if (stamp === null && next && (await usable(next))) sources.push(next);
    }
    let listed = false;
    for (const m of sources) {
      const f = m.files.find((x) => x.path === rel);
      if (!f) continue;
      listed = true;
      if (bytes && f.size === bytes.length && (await sha256Hex(bytes)) === f.sha256) {
        return ok(m.build === ownBuild ? { listed: true } : { listed: true, newer: true });
      }
    }
    if (listed) return no(bytes ? "hash-mismatch" : "bad-response");
    return ok({ listed: false });
  }

  return {
    init, installOwn, onActivate, handleMessage, serve, verifyNavigation, verifyAsset, relOf,
    isEnabled: () => enabled,
    /** ctx fields for decide(): synchronous snapshot, refreshed on every state change. */
    routeCtx: () => ({
      activeBuild: route.activeBuild,
      verifying: enabled,
      manifestHas: (p) => (route.activeBuild ? route.paths : route.ownPaths).has(p),
    }),
    isReady: () => loaded,
    _state: () => ({ S, X, route }),
  };
}
