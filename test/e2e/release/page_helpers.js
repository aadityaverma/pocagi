// Injected into every page of the release suite (page.addInitScript). Plain browser JS, no imports.
// Gives the test a small window.__rel API over what the real update flow does (spec 10.2, 10.3): talk to the
// service worker by postMessage, write hashed chunks to the shared Cache API store, read what this device holds,
// and keep every message the worker sends to the page.
(() => {
  if (window.__rel || !("serviceWorker" in navigator)) return;
  const events = [];
  navigator.serviceWorker.addEventListener("message", (e) => events.push(e.data));

  const scope = () => `${location.origin}/`;
  const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
  const toB64 = (u8) => { let s = ""; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const sha256 = async (u8) => hex(await crypto.subtle.digest("SHA-256", u8));

  /** Send {v:1, ...msg} to the controlling worker and resolve with its reply (10.2). */
  async function sw(msg, ms = 30000) {
    await navigator.serviceWorker.ready;
    const c = navigator.serviceWorker.controller;
    if (!c) throw new Error("this page is not controlled by the service worker");
    return new Promise((resolve, reject) => {
      const ch = new MessageChannel();
      const t = setTimeout(() => reject(new Error(`no reply to ${msg.t} in ${ms} ms`)), ms);
      ch.port1.onmessage = (e) => { clearTimeout(t); resolve(e.data); };
      c.postMessage({ v: 1, ...msg }, [ch.port2]);
    });
  }

  const chunkKey = (h) => `${scope()}__pocagi/chunk/${h}`;
  const manifestKey = (h) => `${scope()}__pocagi/manifest/${h}`;

  // The page may write chunks (10.1); the worker never trusts them until stage-commit re-hashes them.
  async function putChunk(h, b64) { await (await caches.open("pocagi-shell-chunks")).put(chunkKey(h), new Response(fromB64(b64))); return true; }
  async function getChunk(h) {
    const r = await (await caches.open("pocagi-shell-chunks")).match(chunkKey(h));
    return r ? toB64(new Uint8Array(await r.arrayBuffer())) : null;
  }
  async function getManifestText(h) {
    const r = await (await caches.open("pocagi-shell-manifests")).match(manifestKey(h));
    return r ? r.text() : null;
  }

  /**
   * A seeder: fetch every file of `manifest` from the origin (through the worker, so D5 applies), cut it into chunks,
   * keep the ones that match the manifest. Returns { stored, mismatched }.
   */
  async function seedFromOrigin(manifest) {
    const cs = manifest.chunkSize;
    let stored = 0; const mismatched = [];
    for (const f of manifest.files) {
      const bytes = new Uint8Array(await (await fetch(`./${f.path}`, { cache: "no-store" })).arrayBuffer());
      for (let i = 0; i < f.chunks.length; i++) {
        const piece = bytes.subarray(i * cs, Math.min(bytes.length, (i + 1) * cs));
        if ((await sha256(piece)) !== f.chunks[i]) { mismatched.push(f.chunks[i]); continue; }
        await putChunk(f.chunks[i], toB64(piece)); stored++;
      }
    }
    return { stored, mismatched };
  }

  /** What the document says it is: the stamp of its pwa.js script tag. Works for the generated app and the real one. */
  const documentBuild = () => {
    const s = document.querySelector('script[src*="pwa.js"]');
    return s ? new URL(s.src).searchParams.get("v") : null;
  };

  window.__rel = { events, sw, putChunk, getChunk, getManifestText, seedFromOrigin, sha256, documentBuild };
})();
