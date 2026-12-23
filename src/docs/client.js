// `globalThis.pocagiDocs` (lane H): the thin main-thread loader egui calls (contract: api.js). It owns no parsing
// code: the docs worker (docs/worker.js, a separate bundle) starts on first use and does everything. JSON
// strings go in and out, except `add(name, bytes)`.
//
// Config (all optional): `globalThis.POCAGI_DOCS = {worker: url, embed: {host, pathTemplate, model} | false}`;
// query params `docs_embed=0` (BM25 only) and `docs_embed_host=<url>` (self-hosted model files).

// The page loads this bundle as webllm_bridge.js?v=<build>; the worker URL carries the same query so a new
// build is never served a cached old worker (Cloudflare caches JS for hours).
const BUILD_QUERY = (() => {
  try { return new URL(globalThis.document?.currentScript?.src ?? "").search; } catch { return ""; }
})();

export const ACCEPT = ".xlsx,.xlsm,.xls,.csv,.docx,.pdf,.png,.jpg,.jpeg,.txt";

/**
 * @param {{makeWorker?: () => Worker, document?: Document, config?: object}} [opts] injectable for tests
 */
export function createClient({ makeWorker, document: doc, config } = {}) {
  let worker = null;
  let seq = 0;
  const pending = new Map();

  function conf() {
    const c = { ...(config ?? globalThis.POCAGI_DOCS ?? {}) };
    const q = new URLSearchParams(globalThis.location?.search ?? "");
    if (q.get("docs_embed") === "0") c.embed = false;
    else if (q.get("docs_embed_host")) c.embed = { ...(c.embed || {}), host: q.get("docs_embed_host") };
    return c;
  }

  function start() {
    if (worker) return worker;
    const c = conf();
    worker = makeWorker
      ? makeWorker()
      : new Worker(c.worker || new URL("docs/worker.js" + BUILD_QUERY, globalThis.document?.baseURI ?? globalThis.location?.href).href, { type: "module" });
    worker.onmessage = (e) => {
      const m = e.data;
      const p = pending.get(m.id);
      if (!p) return;
      pending.delete(m.id);
      if (m.ok) p.resolve(m.result);
      else p.reject(new Error(m.error));
    };
    worker.onerror = (e) => {
      const err = new Error(`The documents worker failed: ${e?.message || "unknown error"}`);
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      try { worker.terminate?.(); } catch {}
      worker = null; // the next call starts a fresh one
    };
    call("configure", [{ embed: c.embed }]).catch(() => {});
    return worker;
  }

  function call(method, args, transfer) {
    const w = worker || start();
    return new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      w.postMessage({ id, method, args }, transfer || []);
    });
  }

  const json = (s) => (typeof s === "string" && s ? JSON.parse(s) : s || {});
  const out = async (p) => JSON.stringify(await p);

  async function add(name, bytes) {
    const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    // Copy first: the caller (wasm memory from egui) must keep its own bytes.
    const copy = u8.slice();
    return call("add", [String(name), copy], [copy.buffer]);
  }

  function pickFiles() {
    const d = doc ?? globalThis.document;
    if (!d) return Promise.reject(new Error("No page to show a file picker on."));
    return new Promise((resolve, reject) => {
      const input = d.createElement("input");
      input.type = "file";
      input.multiple = true;
      input.accept = ACCEPT;
      input.style.display = "none";
      d.body.appendChild(input);
      const done = () => input.remove();
      input.addEventListener("cancel", () => { done(); resolve("[]"); });
      input.addEventListener("change", async () => {
        try {
          const ids = [];
          for (const f of Array.from(input.files || [])) ids.push(await add(f.name, new Uint8Array(await f.arrayBuffer())));
          resolve(JSON.stringify(ids));
        } catch (e) {
          reject(e);
        } finally {
          done();
        }
      });
      input.click();
    });
  }

  return {
    ready: async () => { await call("ready", []); return "true"; },
    add,
    pickFiles,
    list: () => out(call("list", [])),
    remove: async (id) => { await call("remove", [String(id)]); return ""; },
    setFlags: (id, flags) => out(call("setFlags", [String(id), json(flags)])),
    preview: (j) => out(call("preview", [json(j)])),
    cards: (j) => out(call("cards", [json(j)])),
    search: (j) => out(call("search", [json(j)])),
    resolve: (j) => out(call("resolve", [json(j)])),
    run: (j) => out(call("run", [json(j)])),
    // The answer goes back to the asking peer: count it as bytes derived from the user's files
    // (privacy meter, src/privacy_meter.js). Refusals carry no file content and are not counted.
    answerPeer: async (j) => {
      const text = await out(call("answerPeer", [json(j)]));
      try { if (!JSON.parse(text)?.refused) globalThis.pocagiMeter?.mark?.("files", new TextEncoder().encode(text).length); } catch {}
      return text;
    },
    /** A circle question's number from this member's own workbook (src/docs/circle_local.js); only the circles bridge calls it. */
    circleValue: (j) => out(call("circleValue", [json(j)])),
    peerLog: () => out(call("peerLog", [])),
    audit: (id) => out(call("audit", [String(id)])),
    // share flow (src/share_bridge.js is the only caller)
    shareBuild: (j) => out(call("shareBuild", [json(j)])),
    appSuggest: (id) => out(call("appSuggest", [String(id)])),
    appBuild: (j) => out(call("appBuild", [json(j)])),
    shareCommit: async (token) => JSON.stringify(await call("shareCommit", [String(token)])),
    /** For tests and the panel's "reset": stop the worker; the next call starts a new one. */
    _stop() { try { worker?.terminate?.(); } catch {} worker = null; pending.clear(); },
  };
}

if (typeof globalThis.pocagiDocs === "undefined") globalThis.pocagiDocs = createClient();
