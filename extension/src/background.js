// Entry of the background script: a service worker in Chrome, Edge and Safari, an event page in Firefox. build.mjs bundles it
// and stamps the pins with the same step the web build uses (substitutePins). Unstamped it verifies nothing.
import { createCore, CHECK_ALARM, RECHECK_ALARM } from "./core.js";
import { APP_DIR, serveApp } from "./serve.js";

const PINS = typeof __PINNED_KEYS__ === "undefined" ? [] : __PINNED_KEYS__;
const MIN_BUILD_RAW = "__MIN_BUILD__";
const RECORDS = typeof __BUILTIN_RECORDS__ === "undefined" ? [] : __BUILTIN_RECORDS__;

const api = globalThis.browser ?? globalThis.chrome;
const isWorker = typeof ServiceWorkerGlobalScope !== "undefined" && self instanceof ServiceWorkerGlobalScope;

const core = createCore({
  api,
  fetch: (...a) => fetch(...a),
  caches: globalThis.caches,
  estimate: () => navigator.storage.estimate(),
  pins: PINS,
  minBuild: /^\d{14}$/.test(MIN_BUILD_RAW) ? MIN_BUILD_RAW : null,
  builtinRecords: RECORDS,
  // build.mjs turns the offline copy off where it is untested (Firefox has no worker anyway; Safari).
  offlineSupported: isWorker && (typeof __OFFLINE_COPY__ === "undefined" || __OFFLINE_COPY__),
});

const start = () => { core.schedule(); core.check().catch(() => {}); };
api.runtime.onInstalled.addListener(start);
api.runtime.onStartup.addListener(start);
api.alarms.onAlarm.addListener((a) => {
  if (a.name === CHECK_ALARM || a.name === RECHECK_ALARM) return core.check().catch(() => {});
});

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Only this extension's own pages, and not the offline app running under app/.
  if (sender.id !== api.runtime.id || sender.url?.startsWith(api.runtime.getURL(APP_DIR))) return false;
  (async () => {
    if (msg?.t === "check") await core.check();
    else if (msg?.t === "offline") await core.setOffline(!!msg.enabled);
    else if (msg?.t !== "status") return null;
    return core.status();
  })().then(sendResponse, () => sendResponse(null));
  return true; // reply later (both browsers)
});

if (isWorker) {
  const base = new URL(api.runtime.getURL(APP_DIR));
  self.addEventListener("fetch", (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) return;
    event.respondWith(serveApp(url.pathname.slice(base.pathname.length), core.readFile));
  });
}
core.showBadge().catch(() => {});
