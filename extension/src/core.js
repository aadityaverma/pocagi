// The extension's logic, with every browser dependency injected so it runs in Node (test/extension_*.test.js).
// Trust comes only from the pins built into the package and the records they sign; nothing the origin serves is
// believed before it verifies with src/release/manifest.js.
import {
  LIMITS, activeKeys, applyTrust, checkPins, newTrustState, parseManifest, sha256Hex, verifyAnnouncement, verifyManifest,
} from "../../src/release/manifest.js";
import { CHUNK_CACHE, createChunkStore } from "../../src/release/store.js";

export const ORIGIN = "https://pocagi.com/";
export const DEFAULT_CAP_BYTES = 128 * 1024 * 1024; // one offline copy; an update briefly holds old + new
export const CHECK_ALARM = "pocagi-check";
export const RECHECK_ALARM = "pocagi-recheck";
export const CHECK_MINUTES = 60;
const RECHECK_MINUTES = 5;
const MAX_RECORDS = 32;
const RECORD_GAP = 3;
const MAX_SW_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 15000;
const HEX64 = /^[0-9a-f]{64}$/;
const SW_BUILD_RE = /\bBUILD\s*=\s*"(\d{14})"/;
const BADGE = { mismatch: ["!", "#b91c1c"], refused: ["!", "#b91c1c"], unverified: ["?", "#b45309"] };

class Unreachable extends Error {}

export function createCore({
  api, fetch, caches, estimate, pins, minBuild, builtinRecords = [], now = () => Date.now(),
  origin = ORIGIN, capBytes = DEFAULT_CAP_BYTES, offlineSupported = true,
}) {
  const newStore = () => createChunkStore({ caches, estimate, maxStageBytes: capBytes, keep: 1, mobile: false });
  let store = newStore();
  const get = async (key, dflt = null) => (await api.storage.local.get(key))[key] ?? dflt;
  const set = (obj) => api.storage.local.set(obj);

  let queue = Promise.resolve();
  const serial = (fn) => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  // ---- trust -------------------------------------------------------------------------------------------------------

  // Records are stored, never the state: it is rebuilt from the pins each time, so a record that no pinned rotation
  // key signed (for example after an extension update with a new rotation key) simply stops applying.
  async function trust() {
    let state = newTrustState({ pinned: pins });
    const all = [...builtinRecords, ...(await get("records", []))].sort((a, b) => a.seq - b.seq);
    for (const record of all) {
      const r = await applyTrust(state, record);
      if (r.ok) state = r.state;
    }
    return state;
  }

  const refusedKey = (state, keyId, build) =>
    state.revoked.keys.some((k) => k.keyId === keyId && (!k.validUntilBuild || build > k.validUntilBuild));
  const revoked = (state, b) => state.revoked.builds.includes(b.build) || refusedKey(state, b.keyId, b.build);

  // ---- network -----------------------------------------------------------------------------------------------------

  async function request(path) {
    let res;
    try {
      res = await fetch(origin + path, { cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      throw new Unreachable(String(e?.message ?? e));
    }
    if (res.status >= 500) throw new Unreachable(`http ${res.status}`);
    return res;
  }
  async function body(res, max) {
    let b;
    try { b = new Uint8Array(await res.arrayBuffer()); } catch (e) { throw new Unreachable(String(e?.message ?? e)); }
    return b.length > max ? null : b;
  }

  async function syncRecords() {
    let state = await trust();
    const stored = await get("records", []);
    const added = [];
    for (let seq = state.maxRotSeq + 1, misses = 0; misses < RECORD_GAP && added.length < MAX_RECORDS; seq++) {
      misses++;
      for (const kind of ["keyrot", "revoke"]) {
        const res = await request(`release/${kind}-${seq}.json`);
        if (!res.ok) continue;
        const bytes = await body(res, LIMITS.recordBytes * 2);
        let record;
        try { record = JSON.parse(new TextDecoder().decode(bytes)); } catch { continue; }
        if (record?.schema !== `pocagi.${kind}/v1` || record.seq !== seq) continue;
        const r = await applyTrust(state, record);
        if (!r.ok) continue;
        state = r.state;
        added.push(record);
        misses = 0;
        break;
      }
    }
    if (added.length) await set({ records: [...stored, ...added].slice(-MAX_RECORDS) });
    return state;
  }

  // ---- manifest ----------------------------------------------------------------------------------------------------

  async function fetchManifest(build, opts) {
    const res = await request(`release/manifest-${build}.json`);
    if (!res.ok) return { ok: false, reason: `manifest-http-${res.status}` };
    const bytes = await body(res, LIMITS.manifestBytes);
    if (!bytes) return { ok: false, reason: "bad-shape", detail: "manifest over 1 MiB" };
    const p = parseManifest(bytes);
    if (!p.ok) return p;
    if (p.manifest.build !== build) return { ok: false, reason: "hash-mismatch", detail: "manifest is for another build" };
    const v = await verifyManifest(p.manifest, opts);
    return v.ok ? { ok: true, manifest: p.manifest, hash: v.hash } : v;
  }

  // null when both spellings of sw.js hash to the signed value, else what differs.
  async function checkWorker(manifest) {
    const want = manifest.sw.sha256;
    for (const path of ["sw.js", `sw.js?v=${manifest.build}`]) {
      const res = await request(path);
      const bytes = res.status === 200 && !res.redirected ? await body(res, MAX_SW_BYTES) : null;
      if (!bytes) return { path, got: null, text: "" };
      const got = await sha256Hex(bytes);
      if (got !== want) return { path, got, text: new TextDecoder().decode(bytes) };
    }
    return null;
  }

  async function evaluate() {
    const pinned = await checkPins(pins);
    if (!pinned.ok) return { status: "unverified", reason: "no-pins", detail: pinned.detail };
    if (api.permissions && !(await api.permissions.contains({ origins: [`${origin}*`] }))) {
      return { status: "no-permission", reason: "host-permission" };
    }
    const state = await syncRecords();
    const active = activeKeys(state);
    let accepted = await get("accepted");
    // The floor is dropped only for a revoked build (R0 7.2 fallback) or a key this package no longer knows (6.4).
    if (accepted && (revoked(state, accepted) || ![...state.pinned, ...state.added].some((k) => k.keyId === accepted.keyId))) accepted = null;

    const res = await request("release/latest.json");
    if (!res.ok) return { status: accepted ? "refused" : "unverified", reason: "no-release", detail: `latest.json: http ${res.status}` };
    const bytes = await body(res, LIMITS.announceBytes * 2);
    if (!bytes) return { status: "refused", reason: "too-big" };
    const text = new TextDecoder().decode(bytes);
    const a = await verifyAnnouncement(text, { active, now: now(), revoked: state.revoked });
    let claim = a;
    // "ts-old" is reported only after the signature passed. A quiet month is not an attack on the origin path: the
    // manifest is verified in full below and the no-rollback floor still applies.
    if (!a.ok && a.reason === "ts-old") claim = JSON.parse(text);
    else if (!a.ok) return { status: "refused", reason: a.reason, detail: a.detail };

    const opts = { active, installed: accepted, minBuild, now: now(), revoked: state.revoked };
    const m = await fetchManifest(claim.build, opts);
    if (!m.ok) return { status: "refused", reason: m.reason, detail: m.detail, build: claim.build };
    if (m.hash !== claim.manifestHash) return { status: "refused", reason: "hash-mismatch", detail: "manifest is not the announced one", build: claim.build };

    const { build, keyId } = m.manifest;
    await set({ accepted: { build, keyId, hash: m.hash } });
    const found = { build, keyId, manifest: m.manifest, hash: m.hash };
    if (!HEX64.test(m.manifest.sw?.sha256 ?? "")) return { ...found, status: "unverified", reason: "no-sw-entry" };

    const diff = await checkWorker(m.manifest);
    if (!diff) return { ...found, status: "ok", swSha256: m.manifest.sw.sha256 };
    // A deploy in progress: sw.js is already the next build. Accept it only against that build's signed manifest.
    const next = SW_BUILD_RE.exec(diff.text)?.[1];
    if (next && next > build) {
      const n = await fetchManifest(next, { ...opts, installed: { build, hash: m.hash } });
      if (n.ok && n.manifest.sw?.sha256 === diff.got) return { ...found, status: "ok", swSha256: diff.got, pendingBuild: next };
    }
    return { ...found, status: "mismatch", reason: "sw-mismatch", detail: diff.path, swSha256: diff.got };
  }

  async function showBadge() {
    const last = await get("last");
    const warning = await get("warning");
    const [text, color] = BADGE[warning?.status ?? last?.status] ?? ["", null];
    await api.action.setBadgeText({ text });
    if (color) await api.action.setBadgeBackgroundColor({ color });
  }

  async function runCheck() {
    let r;
    try {
      r = await evaluate();
    } catch (e) {
      r = e instanceof Unreachable
        ? { status: "unreachable", reason: "origin-unreachable", detail: e.message }
        : { status: "unverified", reason: "internal", detail: String(e?.message ?? e) };
    }
    const { manifest, hash, ...result } = r;
    result.at = now();
    await set({ last: result });
    // A warning stays until a check passes: going offline or losing a permission must not clear it.
    if (result.status === "mismatch" || result.status === "refused") await set({ warning: result });
    else if (result.status === "ok") await set({ warning: null });
    if (result.status === "mismatch") api.alarms.create(RECHECK_ALARM, { delayInMinutes: RECHECK_MINUTES });
    await showBadge();
    if (manifest) await syncOffline(manifest, hash);
    await dropRevokedCopy();
    return result;
  }

  // ---- offline copy ------------------------------------------------------------------------------------------------

  const copyEntry = async () => (await store.committed())[0] ?? null;

  async function syncOffline(manifest, hash) {
    if (!offlineSupported || !(await get("offlineEnabled", false))) return;
    try {
      const have = await copyEntry();
      if (have?.manifestHash === hash && (await complete(have))) return set({ offlineError: null });
      const total = manifest.files.reduce((n, f) => n + f.size, 0);
      if (total > capBytes) return set({ offlineError: `too-large: ${total} bytes, cap ${capBytes}` });
      const begun = await store.beginStage(manifest, hash);
      if (!begun.ok) return set({ offlineError: begun.reason });
      let n = 0;
      for (const h of await store.missing()) {
        const res = await request(`release/chunk/${h}`);
        if (!res.ok) throw new Error(`chunk http ${res.status}`);
        const bytes = await body(res, LIMITS.chunkSize);
        if (!bytes) throw new Error("chunk over 256 KiB");
        await store.put(h, bytes); // refuses bytes that do not hash to h
        // An extension API call now and then keeps the MV3 worker alive through a long download.
        if (++n % 16 === 0) await set({ offlineProgress: n });
      }
      await store.commitStage();
      await set({ offlineError: null, offlineAt: now() });
    } catch (e) {
      // The previous copy stays; chunks already stored are kept for the next attempt.
      await set({ offlineError: e.code ?? String(e.message ?? e) });
    }
  }

  async function complete(entry) {
    for (const h of entry.chunks) if (!(await store.has(h))) return false;
    return true;
  }

  async function dropCopy() {
    await caches.delete(CHUNK_CACHE);
    store = newStore(); // the old one holds a handle on the deleted cache
    memo = null;
    await set({ offlineError: null, offlineAt: null });
  }

  // The offline copy's manifest, verified again against the current trust state, or null.
  let memo = null;
  async function offlineManifest() {
    const entry = await copyEntry();
    if (!entry?.manifest) return null;
    const state = await trust();
    const key = `${entry.manifest.length}:${entry.manifestHash}:${state.maxRotSeq}`;
    if (memo?.key === key && memo.text === entry.manifest) return memo.manifest;
    const p = parseManifest(entry.manifest);
    if (!p.ok) return null;
    const v = await verifyManifest(p.manifest, { active: activeKeys(state), minBuild, now: now(), revoked: state.revoked });
    if (!v.ok || v.hash !== entry.manifestHash) return null;
    memo = { key, text: entry.manifest, manifest: p.manifest };
    return p.manifest;
  }

  async function dropRevokedCopy() {
    const entry = await copyEntry();
    if (!entry?.manifest) return;
    const m = JSON.parse(entry.manifest);
    if (revoked(await trust(), m)) await dropCopy();
  }

  // One verified file of the offline copy, or null. Every chunk and the whole file are hashed on the way out: Cache
  // Storage is not trusted.
  async function readFile(path) {
    const m = await offlineManifest();
    const f = m?.files.find((x) => x.path === path);
    if (!f) return null;
    const out = new Uint8Array(f.size);
    let at = 0;
    for (const h of f.chunks) {
      const b = await store.get(h, { verify: true });
      if (!b || at + b.length > f.size) return null;
      out.set(b, at);
      at += b.length;
    }
    return at === f.size && (await sha256Hex(out)) === f.sha256 ? { bytes: out, type: f.type, build: m.build } : null;
  }

  async function status() {
    const entry = await copyEntry();
    let bytes = 0;
    if (entry?.manifest) {
      const sizes = new Map();
      for (const f of JSON.parse(entry.manifest).files) {
        f.chunks.forEach((h, i) => sizes.set(h, Math.min(LIMITS.chunkSize, f.size - i * LIMITS.chunkSize)));
      }
      for (const s of sizes.values()) bytes += s;
    }
    return {
      pins: pins.map(({ keyId, role }) => ({ keyId, role })),
      minBuild,
      last: await get("last"),
      warning: await get("warning"),
      accepted: await get("accepted"),
      offline: {
        supported: offlineSupported,
        enabled: !!(await get("offlineEnabled", false)),
        build: entry?.build ?? null,
        bytes,
        capBytes,
        at: await get("offlineAt"),
        error: await get("offlineError"),
      },
    };
  }

  return {
    check: () => serial(runCheck),
    setOffline: (enabled) => serial(async () => {
      await set({ offlineEnabled: !!enabled && offlineSupported });
      if (!enabled) await dropCopy();
      else await runCheck();
    }),
    status,
    readFile,
    showBadge,
    schedule() { api.alarms.create(CHECK_ALARM, { periodInMinutes: CHECK_MINUTES, delayInMinutes: 1 }); },
  };
}
