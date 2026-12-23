// Kill switch for the pocagi service worker. To remove the worker from every client,
// copy this file over web_demo/sw.js on the server (sw.js must still be served with
// Cache-Control: no-cache). Clients fetch it on their next update check, then:
//   - delete every pocagi-shell-* cache (shell, chunks, manifests, commit records, chunk-store index),
//   - delete the IndexedDB trust state "pocagi-trust" (spec 10.8: a surviving trust store could pin a client to a
//     retired key set after the worker is re-enabled),
//   - delete the chunk store's OPFS directory "pocagi-chunks" (its index lives there when OPFS backs the store),
//   - unregister, and reload the open windows.
// Each clean-up step is best effort and independent: one failing never stops the unregister.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      try {
        for (const name of await caches.keys()) {
          if (name.startsWith("pocagi-shell-")) await caches.delete(name);
        }
      } catch (_) { /* carry on */ }
      try {
        if (self.indexedDB) {
          await new Promise((resolve) => {
            const r = self.indexedDB.deleteDatabase("pocagi-trust");
            r.onsuccess = r.onerror = r.onblocked = () => resolve(); // blocked: the delete finishes when the old worker lets go
          });
        }
      } catch (_) { /* carry on */ }
      try {
        const root = self.navigator && self.navigator.storage && self.navigator.storage.getDirectory ? await self.navigator.storage.getDirectory() : null;
        if (root) await root.removeEntry("pocagi-chunks", { recursive: true });
      } catch (_) { /* no OPFS directory: nothing to remove */ }
      await self.registration.unregister();
      for (const client of await self.clients.matchAll({ type: "window" })) {
        client.navigate(client.url);
      }
    })(),
  );
});
