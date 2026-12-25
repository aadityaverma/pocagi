// pocagi service worker: offline app shell, keyed by build stamp.
//
// build.sh bundles this file (esbuild, iife) into web_demo/sw.js and replaces
// __BUILD__ with the build's 14-digit stamp. The cache name carries the stamp, so
// each deploy gets a fresh cache and activate() deletes the old ones.
//
// Serving: sw.js must be sent with "Cache-Control: no-cache" (or max-age=0) so a
// browser never keeps an old copy; the browser's own update check then picks up
// every deploy. The VPS server is hand-edited: it must send that header.
//
// Kill switch: if this file ever has to go, copy src/pwa/sw_kill.js over
// web_demo/sw.js on the server. Every client then fetches it on its next update
// check, unregisters itself, clears pocagi-shell-* caches and reloads.
//
// Release pins (spec R0 section 6.2): the pin step of build.sh (scripts/release_manifest.mjs pins) replaces the
// placeholders below with the pinned public keys (a JSON array literal), the MIN_BUILD floor and the revoke list. An
// unstamped dev sw.js has none: staging and verification are then off and the worker behaves as it did before.
//
// Staging (R0 section 10): pages stage verified chunks and talk to this worker by postMessage; the worker
// re-verifies at stage-commit and serves only committed builds (src/pwa/staging.js). sw.js itself always comes
// from the origin and is never answered by the worker (routes.js).
//
// Updates: skipWaiting + clients.claim, no second prompt. The existing
// "A new version of pocagi is available" notice (index.html) is what asks the user.

import { decide, canCacheIndex, stagedPath, NAV_TIMEOUT_MS } from "./routes.js";
import { createStaging, verifyFailedResponse } from "./staging.js";
import { idbTrust, memoryTrust } from "./trust.js";
import { createChunkStore } from "../release/store.js";

const BUILD = "__BUILD__";
const PREFIX = "pocagi-shell-";
const CACHE = PREFIX + BUILD;
// typeof on an undeclared name is safe, so an unstamped dev file still parses and runs.
const PINNED_KEYS = typeof __PINNED_KEYS__ === "undefined" ? [] : __PINNED_KEYS__;
const MIN_BUILD_RAW = "__MIN_BUILD__";
const MIN_BUILD = /^\d{14}$/.test(MIN_BUILD_RAW) ? MIN_BUILD_RAW : null;
// Stamped by the pin step with every verified revoke record (7.2). Unlike trust kept from records, it survives a change
// of the rotation pin.
const REVOKED = typeof __REVOKED__ === "undefined" ? { builds: [], keys: [] } : __REVOKED__;
const STAGING_POSSIBLE = PINNED_KEYS.length > 0 && /^\d{14}$/.test(BUILD);

async function broadcast(msg) {
  for (const c of await self.clients.matchAll({ type: "window", includeUncontrolled: true })) c.postMessage(msg);
}

const estimate = () => (self.navigator && self.navigator.storage ? self.navigator.storage.estimate() : { usage: 0, quota: 0 });
const staging = createStaging({
  caches: self.caches,
  store: createChunkStore({ caches: self.caches, scope: self.registration.scope, estimate }),
  trust: self.indexedDB ? idbTrust(self.indexedDB) : memoryTrust(),
  pins: PINNED_KEYS,
  minBuild: MIN_BUILD,
  revoked: REVOKED,
  ownBuild: BUILD,
  scope: self.registration.scope,
  fetch: (...a) => self.fetch(...a),
  estimate,
  notify: (m) => { broadcast(m).catch(() => {}); },
});

self.addEventListener("install", (event) => {
  // D5: the worker's own manifest must verify against the pins, or the install fails (existing installs keep
  // their current worker). With no pins (dev) this resolves at once.
  event.waitUntil(staging.installOwn().then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith(PREFIX) && name !== CACHE && !/^pocagi-shell-(chunks|manifests)$/.test(name)) await caches.delete(name);
      }
      if (STAGING_POSSIBLE) await staging.onActivate();
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  const msg = event.data;
  const p = staging.handleMessage(msg, event.source).then((reply) => {
    if (reply !== null && event.ports && event.ports[0]) event.ports[0].postMessage(reply);
  }).catch(() => {});
  event.waitUntil(p);
});

function routeCtx() {
  return { origin: self.location.origin, scope: self.registration.scope, build: BUILD, ...staging.routeCtx() };
}

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const info = { url: req.url, method: req.method, mode: req.mode };
  if (STAGING_POSSIBLE && !staging.isReady()) {
    // Cold start: the routing snapshot is not loaded yet. Requests that bypass in every routing state (sw.js, the
    // __pocagi stores, cross-origin, non-GET, build_check, model files) never wait. The rest wait for the snapshot.
    const always = decide({ ...info, method: info.method === "HEAD" ? "GET" : info.method }, { ...routeCtx(), verifying: true, activeBuild: null, manifestHas: () => true });
    if (always === "bypass") return;
    event.respondWith(staging.init().then(() => {
      const kind = decide(info, routeCtx());
      return kind === "bypass" ? fetch(req) : respond(kind, req);
    }));
    return;
  }
  const kind = decide(info, routeCtx());
  if (kind === "bypass") return; // browser handles it as if no worker existed
  event.respondWith(respond(kind, req));
});

function respond(kind, req) {
  // A staged request the store cannot answer (damaged or refused build) goes to the origin through the D5 check,
  // never as a bare fetch. HEAD has no body to check.
  if (kind === "staged") return staging.serve(req).then((r) => r || ((req.method || "GET").toUpperCase() === "HEAD" ? fetch(req) : networkFirst(req)));
  return kind === "cache-first" ? cacheFirst(req) : networkFirst(req);
}

// Is D5 on? Stamped, pinned and the pins consistent. Off (dev builds, broken pins): the worker behaves as before.
async function verifying() {
  if (!STAGING_POSSIBLE) return false;
  await staging.init();
  return staging.isEnabled();
}

// Unlisted files of these kinds are never handed to a page by a verifying worker: they would run unchecked.
const CODE_RE = /\.(js|mjs|wasm|css|html)$/i;
// Only a plain same-origin 200 can be checked against a manifest: not 203/206/4xx/5xx, opaque, cors or redirected.
const isPlain200 = (res) => res.status === 200 && res.type === "basic" && !res.redirected;

// D5 (spec 10.6.1): a same-origin asset body must be the one the signed manifest lists, before it is cached or returned.
// Returns { cache } when the response may go to the page, or { fail: true }.
async function assetVerdict(req, res) {
  if (!(await verifying())) return { cache: res.ok && res.type === "basic" };
  const rel = staging.relOf(req.url);
  const stamp = new URL(req.url).searchParams.get("v");
  const bytes = isPlain200(res) ? new Uint8Array(await res.clone().arrayBuffer()) : null;
  const v = await staging.verifyAsset(rel, bytes, stamp);
  if (!v.ok || (v.listed === false && CODE_RE.test(rel))) {
    broadcast({ t: "verify-failed", path: rel }).catch(() => {});
    return { fail: true };
  }
  // Only what this worker's own manifest lists goes into its cache; a newer build's files would replace the offline copy.
  return { cache: v.listed === true && !v.newer };
}

// Cache Storage is writable by any same-origin script (on a path gateway: by every site on it), so a verifying worker
// re-hashes a cached body against its own manifest before each use. An entry that fails is skipped, not served; the
// next verified network response overwrites it.
async function cachedHit(cache, key) {
  const hit = await cache.match(key);
  if (!hit || !(await verifying())) return hit;
  const rel = staging.relOf(typeof key === "string" ? key : key.url);
  const v = await staging.verifyAsset(rel, new Uint8Array(await hit.clone().arrayBuffer()));
  return v.ok && v.listed && !v.newer ? hit : undefined;
}

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cachedHit(cache, req);
  if (hit) return hit;
  const res = await fetch(req);
  const v = await assetVerdict(req, res);
  if (v.fail) return verifyFailedResponse();
  if (v.cache) cache.put(req, res.clone());
  return res;
}

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const isNav = req.mode === "navigate";
  // Navigations share one cached entry, this build's index.html, except to a page of its own (pay.html).
  const page = isNav ? stagedPath(req, new URL(req.url), routeCtx()) : null;
  const key = isNav ? new URL(page, self.registration.scope).href : req;
  const net = fetch(req).then(async (res) => {
    if (isNav) {
      let own = false; // verified as this build's
      // D5: the page gets a signed-and-verified index.html (or page) or the cached one, never a bare network response. A
      // navigation's redirect (opaqueredirect) carries no body: the browser follows it and asks again.
      if (res.type !== "opaqueredirect" && (await verifying())) {
        let reason = "bad-response";
        if (isPlain200(res)) {
          const bytes = new Uint8Array(await res.clone().arrayBuffer());
          const v = await staging.verifyNavigation(bytes, new TextDecoder().decode(bytes), page);
          reason = v.ok ? null : v.reason;
          own = v.ok && v.stamp === BUILD;
        }
        if (reason) {
          broadcast({ t: "verify-failed", path: page, reason }).catch(() => {});
          return (await cachedHit(cache, key)) || verifyFailedResponse();
        }
      }
      // Only this build's own index.html may replace the offline shell (see canCacheIndex).
      if (page === "index.html" ? await shellCacheable(res) : own) cache.put(key, res.clone());
    } else {
      const v = await assetVerdict(req, res);
      if (v.fail) return (await cachedHit(cache, key)) || verifyFailedResponse();
      if (v.cache) cache.put(key, res.clone());
    }
    return res;
  });
  net.catch(() => {}); // rejections are handled below; avoid an unhandled-rejection warning

  if (!isNav) {
    try {
      return await net;
    } catch (err) {
      const hit = await cachedHit(cache, key);
      if (hit) return hit;
      throw err;
    }
  }

  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), NAV_TIMEOUT_MS);
  });
  try {
    const res = await Promise.race([net, timeout]);
    if (res) return res;
  } catch (_) {
    // network error: fall through to the cache
  } finally {
    clearTimeout(timer);
  }
  const hit = await cachedHit(cache, key);
  if (hit) return hit;
  return net; // nothing cached and the network is slow: wait for it
}

// Reads the navigation response through a clone, so the page still gets an unread body.
async function shellCacheable(res) {
  let body = "";
  try {
    if (res.status === 200 && res.type === "basic" && !res.redirected) body = await res.clone().text();
  } catch (_) {
    return false;
  }
  return canCacheIndex(
    { status: res.status, type: res.type, redirected: res.redirected, url: res.url, contentType: res.headers.get("content-type"), body },
    { origin: self.location.origin, build: BUILD },
  );
}
