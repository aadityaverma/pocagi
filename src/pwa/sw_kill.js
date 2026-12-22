// Kill switch for the pocagi service worker. To remove the worker from every client,
// copy this file over web_demo/sw.js on the server (sw.js must still be served with
// Cache-Control: no-cache). Clients fetch it on their next update check, then:
// clear pocagi-shell-* caches, unregister, and reload their open windows.
self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith("pocagi-shell-")) await caches.delete(name);
      }
      await self.registration.unregister();
      for (const client of await self.clients.matchAll({ type: "window" })) {
        client.navigate(client.url);
      }
    })(),
  );
});
