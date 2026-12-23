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
// Updates: skipWaiting + clients.claim, no second prompt. The existing
// "A new version of pocagi is available" notice (index.html) is what asks the user.

import { decide, canCacheIndex, NAV_TIMEOUT_MS } from "./routes.js";

const BUILD = "__BUILD__";
const PREFIX = "pocagi-shell-";
const CACHE = PREFIX + BUILD;

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith(PREFIX) && name !== CACHE) await caches.delete(name);
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  const kind = decide({ url: req.url, method: req.method, mode: req.mode }, { origin: self.location.origin, build: BUILD });
  if (kind === "bypass") return; // browser handles it as if no worker existed
  event.respondWith(kind === "cache-first" ? cacheFirst(req) : networkFirst(req));
});

async function cacheFirst(req) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && res.type === "basic") cache.put(req, res.clone());
  return res;
}

async function networkFirst(req) {
  const cache = await caches.open(CACHE);
  const isNav = req.mode === "navigate";
  // Navigations all share one cached entry: this build's index.html.
  const key = isNav ? new URL("./index.html", self.registration.scope).href : req;
  const net = fetch(req).then(async (res) => {
    if (isNav) {
      // Only this build's own index.html may replace the offline shell (see canCacheIndex).
      if (await shellCacheable(res)) cache.put(key, res.clone());
    } else if (res.ok && res.type === "basic") {
      cache.put(key, res.clone());
    }
    return res;
  });
  net.catch(() => {}); // rejections are handled below; avoid an unhandled-rejection warning

  if (!isNav) {
    try {
      return await net;
    } catch (err) {
      const hit = await cache.match(key);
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
  const hit = await cache.match(key);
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
