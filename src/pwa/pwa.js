// Registers the service worker. Loaded from index.html as
//   <script src="./pwa.js?v=__BUILD__"></script>
// The build stamp is read from this script's own URL, so pwa.js itself needs no
// substitution. A local (unstamped) build registers nothing.
(function () {
  if (!("serviceWorker" in navigator)) return;
  const src = document.currentScript && document.currentScript.src;
  const v = src ? new URL(src).searchParams.get("v") || "" : "";
  if (!/^\d{14}$/.test(v)) return;
  navigator.serviceWorker.register(`./sw.js?v=${v}`, { scope: "./" }).catch(() => {});
})();
