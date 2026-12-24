// Page side of the LFM3-Omni WebGPU engine: globalThis.pocagiLfm3.
//   load({base?, onProgress?}) -> {cached, loadMs}     generate(messages, {maxTokens?, onToken?, tools?}) -> {text, stop, toolCalls?, ...stats}
//   abort()   unload()   loaded() -> boolean
// The worker (lfm3_worker.js) holds the model; a failed load or a crashed worker rejects every pending call.
const here = new URL(document.currentScript?.src ?? location.href);
const stamp = here.searchParams.get("v");
const workerUrl = new URL(`lfm3_worker.js${stamp ? `?v=${stamp}` : ""}`, here).href;
const wasmBase = new URL("lfm3/", here).href; // ort-wasm-simd-threaded.asyncify.{mjs,wasm} (ORT 1.31)

let worker = null;
let ready = false;
let loading = null;
let seq = 0;
const pending = new Map(); // id -> {resolve, reject, onToken}

function failAll(message) {
  ready = false;
  for (const p of pending.values()) p.reject(new Error(message));
  pending.clear();
  if (loading) { loading.reject(new Error(message)); loading = null; }
}

function spawn() {
  worker = new Worker(workerUrl, { type: "module" });
  worker.onerror = (e) => { e.preventDefault?.(); worker?.terminate(); worker = null; failAll(`Worker error: ${e.message || "failed to start"}`); };
  worker.onmessageerror = () => failAll("Worker sent an unreadable message");
  worker.onmessage = ({ data: m }) => {
    if (m.type === "progress") loading?.onProgress?.(m);
    else if (m.type === "ready") { ready = true; loading?.resolve({ cached: m.cached, loadMs: m.loadMs }); loading = null; }
    else if (m.type === "token") pending.get(m.id)?.onToken?.(m.text);
    else if (m.type === "done") { const p = pending.get(m.id); pending.delete(m.id); p?.resolve(m); }
    else if (m.type === "error") {
      if (m.id != null && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p.reject(new Error(m.message)); }
      else if (loading) { loading.reject(new Error(m.message)); loading = null; worker?.terminate(); worker = null; ready = false; }
    }
  };
}

function load({ base, onProgress, debug = false, model } = {}) {
  if (ready) return Promise.resolve({ cached: true, loadMs: 0 });
  if (loading) return loading.promise;
  if (!worker) spawn();
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  loading = { promise, resolve, reject, onProgress };
  worker.postMessage({ type: "load", base, wasmBase, debug, model });
  return promise;
}

function generate(messages, { maxTokens, onToken, tools } = {}) {
  if (!ready || !worker) return Promise.reject(new Error("No model loaded."));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onToken });
    worker.postMessage({ type: "generate", id, messages, maxTokens, ...(Array.isArray(tools) && tools.length ? { tools } : {}) });
  });
}

function abort() { worker?.postMessage({ type: "abort" }); }

function unload() {
  worker?.terminate();
  worker = null;
  failAll("Model unloaded");
}

globalThis.pocagiLfm3 = { load, generate, abort, unload, loaded: () => ready };
