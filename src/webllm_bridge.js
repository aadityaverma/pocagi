import { buildSystemPrompt } from "./ui/prompt.js";

let worker = null;
let resolveInit = null;
let rejectInit = null;
let resolveGenerate = null;
let rejectGenerate = null;
let onProgressCallback = null;
let onTokenCallback = null;
let resolveCatalog = null;
let loadedInfo = null;
let lastContext = null;

function failPending(reason) {
  // A worker-level failure must not leave callers awaiting forever.
  const init = rejectInit;
  const gen = rejectGenerate;
  resolveInit = rejectInit = resolveGenerate = rejectGenerate = null;
  // The Rust side owns these closures and drops them once its future settles,
  // so they must not outlive the call they belong to.
  onProgressCallback = onTokenCallback = null;
  if (init) init(reason);
  if (gen) gen(reason);
}

// A callback whose Rust Closure has already been dropped throws
// "closure invoked recursively or after being dropped". That must never take
// down the message pump or spam the console.
function safeCall(fn, ...args) {
  if (!fn) {
    return;
  }
  try {
    fn(...args);
  } catch (error) {
    console.warn("webllm: dropping callback after owner released it", error);
  }
}

// The bridge is loaded as webllm_bridge.js?v=<build>; give the worker the same
// version so a deploy is never paired with a stale, browser-cached worker.
const BUILD_QUERY = (() => {
  try {
    return new URL(document.currentScript.src).search;
  } catch {
    return "";
  }
})();

function ensureWorker() {
  if (!worker) {
    worker = new Worker(`./webllm_worker.js${BUILD_QUERY}`, { type: "module" });

    // A throw at worker module scope (bad import, bad API) fires onerror and
    // leaves onmessage unregistered, so every postMessage is silently dropped.
    // Without this the UI hangs on "Initializing..." with no diagnostic.
    worker.onerror = (event) => {
      // event.message is empty for cross-origin/compile failures and has been
      // seen carrying a bare number, which alone tells you nothing. Keep the
      // location too so the failing module is identifiable.
      const parts = [];
      if (event?.message) parts.push(String(event.message));
      if (event?.filename) parts.push(`at ${event.filename}:${event.lineno ?? "?"}`);
      worker = null;
      failPending(`Worker error: ${parts.join(" ") || "worker failed to start"}`);
    };
    worker.onmessageerror = () => failPending("Worker message could not be deserialized");

    worker.onmessage = (event) => {
      const { type, data } = event.data;
      switch (type) {
        case "progress":
          safeCall(onProgressCallback, data.text, data.progress);
          break;
        case "ready": {
          const r = resolveInit;
          resolveInit = rejectInit = null;
          // Progress events can still be in flight behind "ready"; release the
          // closure now so a late one cannot reach a dropped Rust Closure.
          onProgressCallback = null;
          loadedInfo = data ?? null;
          if (r) r();
          break;
        }
        case "catalog": {
          const r = resolveCatalog;
          resolveCatalog = null;
          if (r) r(JSON.stringify(data));
          break;
        }
        case "token":
          safeCall(onTokenCallback, data);
          break;
        case "finished": {
          const r = resolveGenerate;
          resolveGenerate = rejectGenerate = null;
          onTokenCallback = null;
          lastContext = data?.context ?? null;
          // data carries { elapsedMs, tokens, context } for the tok/s figure.
          if (r) r(data ?? {});
          break;
        }
        case "error":
          failPending(data);
          break;
        case "unloaded":
          break;
      }
    };
  }
  return worker;
}

export async function webllmSupported() {
  return "gpu" in navigator;
}

// The grammar the worker compiled at init. A different profile means a different
// schema, and several distinct compiles in one WASM instance abort it (measured:
// `Aborted()` after the second), so a profile switch starts a FRESH worker.
let lastConfigJson = null;
let compiledProfile = "full";

// `?engine=transformers` in the page URL forces the CPU engine, so the fallback
// path can be checked on any machine (the worker otherwise picks by GPU limits).
function withUrlOverrides(configJson) {
  try {
    const engine = new URLSearchParams(globalThis.location?.search ?? "").get("engine");
    if (engine !== "transformers" && engine !== "webllm") return configJson;
    return JSON.stringify({ ...JSON.parse(configJson), engine });
  } catch {
    return configJson;
  }
}

export async function initModel(configJson, onProgress) {
  configJson = withUrlOverrides(configJson);
  lastConfigJson = configJson;
  try {
    compiledProfile = JSON.parse(configJson).profile || "full";
  } catch {
    compiledProfile = "full";
  }
  onProgressCallback = onProgress;
  // Switching models: start from a fresh worker. Each model compiles its own
  // output grammar, and several compiles in one WASM instance abort it.
  if (loadedInfo && worker) {
    worker.terminate();
    worker = null;
    loadedInfo = null;
  }
  const w = ensureWorker();
  return new Promise((resolve, reject) => {
    resolveInit = resolve;
    rejectInit = reject;
    w.postMessage({ type: "init", data: { config: configJson } });
  });
}

async function recycleForProfile(profile) {
  if (worker) {
    worker.terminate();
    worker = null;
  }
  const cfg = { ...JSON.parse(lastConfigJson || "{}"), profile };
  await initModel(JSON.stringify(cfg), null);
}

// optionsJson is optional. With {"ui":"json", ...} the harness in the worker
// prepends the system prompt and applies the grammar; without it this behaves
// exactly as before (plain chat / the 7-tag DSL).
export async function generate(messagesJson, onToken, optionsJson) {
  const messages = JSON.parse(messagesJson);
  const options = optionsJson ? JSON.parse(optionsJson) : {};
  if (options.ui === "json" && options.constrain !== false && options.profile && options.profile !== compiledProfile && lastConfigJson) {
    await recycleForProfile(options.profile);
  }
  onTokenCallback = onToken;
  const w = ensureWorker();
  return new Promise((resolve, reject) => {
    resolveGenerate = resolve;
    rejectGenerate = reject;
    w.postMessage({ type: "generate", data: { messages, options } });
  });
}

// The system prompt the harness uses, for read-only display in the UI.
export function uiSystemPrompt(profile) {
  return buildSystemPrompt({ profile: profile || undefined });
}

export function interruptGeneration() {
  if (worker) {
    worker.postMessage({ type: "interrupt" });
  }
}

export async function unloadModel() {
  if (worker) {
    worker.postMessage({ type: "unload" });
    worker.terminate();
    worker = null;
  }
}

// The model picker's data, as JSON: {device, models:[{id, engine, family, label,
// params, quant, sizeMB, lowResource, ctx, slow, compatible, why, uiCapable}]}.
export async function listModels() {
  const w = ensureWorker();
  return new Promise((resolve) => {
    resolveCatalog = resolve;
    w.postMessage({ type: "catalog" });
  });
}

// What actually loaded (the worker may fall back): JSON {engine, model} or "".
export function loadedModel() {
  return loadedInfo ? JSON.stringify(loadedInfo) : "";
}

// What the last request actually sent: JSON {used, budget, dropped, shortened}
// (tokens are estimates), or "" before the first request.
export function lastContextInfo() {
  return lastContext ? JSON.stringify(lastContext) : "";
}
