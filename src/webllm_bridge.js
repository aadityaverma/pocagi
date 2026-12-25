import { stageProgress, switchMode } from "./ui/model_switch.js";
import { buildSystemPrompt } from "./ui/prompt.js";
import { installModelShare, SHARD_RE } from "./model_share.js";
import { ShardSource } from "./model_source.js";
import { bootRelease } from "./release/update.js"; // p2p release updates: inert unless the bundle carries release pins
import "./release/hosting_settings.js"; // publishes globalThis.pocagiHosting for the egui "Help host pocagi" menu (browser only)
import "./search_bridge.js"; // defines globalThis.pocagiSearch (web search for the egui chat)
import "./docs/client.js"; // defines globalThis.pocagiDocs (thin loader; the docs worker is a separate bundle)
import { usesLightGrammar, GRAMMAR_LIMIT_MS } from "./ui/grammar_policy.js";
import { createAgentBridge } from "./agent_bridge.js"; // globalThis.pocagiAgent (B7 agent loop for the egui chat), installed at the end
import { createSearch } from "./ui/search/index.js";
import "./helper_bridge.js"; // defines globalThis.pocagiHelper (B5: voice in/out and guide steps for the egui helper)
import { createLfm3Route, addToCatalog as addLfm3ToCatalog } from "./lfm3/chat_route.js"; // engine "lfm3": in-browser LFM3-Omni via globalThis.pocagiLfm3
import "./device_bridge.js"; // defines globalThis.pocagiDevice (M1: phone tier + default model, probed only when asked)
import { withDeviceTier, needsDeviceTier, profileFor } from "./mobile/load_plan.js";

// Opt-in peer sharing of model shards (`?share_model=1`). Installed at load so
// the egui WebRTC mesh finds `globalThis.pocagiModelShare` when it opens peer
// connections. Off by default: nothing is installed and no channel is opened.
const modelShare =
  new URLSearchParams(globalThis.location?.search ?? "").get("share_model") === "1" && globalThis.caches
    ? installModelShare()
    : null;

// In-browser Helia (IPFS): a separate, lazily imported bundle (web_demo/helia_node.js,
// `build:helia`, ~1.2 MB). Nothing is fetched or started until something asks:
// `share_model=1` (shards by CID) or a `signal=` list naming `helia` (gossipsub
// signalling). One node per page; see src/helia_node.js.
let heliaApi = null;
globalThis.pocagiHelia = {
  get() {
    heliaApi ??= import(/* @vite-ignore */ new URL("helia_node.js", globalThis.document?.baseURI ?? globalThis.location?.href).href)
      .then((m) => m.getHelia())
      .catch((e) => {
        heliaApi = null;
        throw e;
      });
    return heliaApi;
  },
  async signal(room) {
    return (await this.get()).signal(room);
  },
};

// Shard sources, in order: Helia by CID -> WebRTC peers (I2) -> (worker falls back to HF).
// Everything is verified against the HF sha256 inside ShardSource.
const shardSource = modelShare
  ? new ShardSource({ helia: () => globalThis.pocagiHelia.get(), peers: modelShare })
  : null;
globalThis.pocagiShardSource = shardSource;

// Decentralised WebRTC signalling (Trystero over Nostr / BitTorrent trackers /
// MQTT + our libp2p relay), see src/signal_trystero.js. That module and
// Trystero are a separate bundle (web_demo/signal_trystero.js, `build:signal`)
// loaded on first use, so pages that never join the swarm over transport C pay
// nothing. `start` must return a usable handle synchronously (the egui side is
// not async), so calls made before the bundle arrives are queued.
// `helia` is named in `signal=` (honoured here too, so an older egui build whose
// parser maps unknown names to `auto` still gets exactly what the URL asks for), or
// appended when share_model=1 already boots Helia.
function withHeliaBackend(opts) {
  if (!opts || !Array.isArray(opts.backends)) return opts;
  const want = (new URLSearchParams(globalThis.location?.search ?? "").get("signal") ?? "")
    .toLowerCase()
    .split(/[\s,+]+/)
    .filter(Boolean);
  const known = ["nostr", "torrent", "mqtt", "relay", "helia"];
  if (want.includes("helia")) {
    const named = want.filter((t, i) => known.includes(t) && want.indexOf(t) === i);
    return { ...opts, backends: named };
  }
  if (modelShare && !opts.backends.includes("helia")) return { ...opts, backends: [...opts.backends, "helia"] };
  return opts;
}

bootRelease();

globalThis.pocagiSignal = {
  start(opts) {
    opts = withHeliaBackend(opts);
    let real = null;
    let failure = null;
    const queued = [];
    const url = new URL("signal_trystero.js", globalThis.document?.baseURI ?? globalThis.location?.href).href;
    import(/* @vite-ignore */ url).then(
      (mod) => {
        real = mod.startSignal(opts);
        for (const fn of queued.splice(0)) fn(real);
      },
      (e) => {
        failure = String(e?.message ?? e);
      },
    );
    const defer = (fn, fallback) => (real ? fn(real) : (queued.push(fn), fallback));
    const handle = {
      send: (pid, text) => (real ? real.send(pid, text) : false),
      broadcast: (text) => (real ? real.broadcast(text) : 0),
      relayIn: (text) => defer((r) => r.relayIn(text), undefined),
      status: () =>
        real
          ? real.status()
          : { peers: 0, backends: {}, allFailed: failure !== null, error: failure, loading: failure === null },
      close: () => defer((r) => r.close(), undefined),
    };
    // Debug/test hook: the e2e specs read backend status from here.
    globalThis.pocagiSignal.last = handle;
    return handle;
  },
};

// Single admission point for every generation in this page: the chat UI, the
// swarm, and anything else share this queue. The engine (and its WASM instance)
// can run one generation at a time, so the bridge -- not each caller -- owns
// ordering and attribution. Every request carries a key; tokens, completions
// and errors echo it, so concurrent callers can never cross-wire.
const QUEUE_CAP = 4;

let worker = null;
let resolveInit = null;
let rejectInit = null;
let grammarTimer = null;
/** The current worker's load failed or was cut off: the next initModel must start a fresh one. */
let workerSpent = false;
let onProgressCallback = null;
let resolveCatalog = null;
let loadedInfo = null;
let lastContext = null;
let lastConfigJson = null;
let lastProvider = "";
let compiledProfile = "full";
/** In-browser LFM3-Omni (lfm3_bridge.js): while it holds the GPU, generate/stop/loadedModel go to it. */
const lfm3 = createLfm3Route({ capacity: QUEUE_CAP });

/** Waiting requests: {id, messages, options, onToken, resolve, reject}. */
let queue = [];
/** The request currently in the worker, or null. */
let running = null;
let nextRequestId = 1;

/** A reason (string or Error) as an Error; worker errors keep their typed `code` / `retryAfterMs`. */
function asError(reason) {
  return reason instanceof Error ? reason : new Error(String(reason));
}

/** The Error for a worker "error" message, with the engine's typed fields when it sent them. */
function workerError(msg) {
  const e = new Error(String(msg.data));
  if (msg.code) e.code = msg.code;
  if (msg.retryAfterMs != null) e.retryAfterMs = msg.retryAfterMs;
  return e;
}

function rejectJob(job, reason) {
  const i = queue.indexOf(job);
  if (i >= 0) queue.splice(i, 1);
  job.reject(asError(reason));
}

function failAll(reason) {
  const pending = queue;
  queue = [];
  const current = running;
  running = null;
  const err = asError(reason);
  for (const job of pending) job.reject(err);
  if (current) current.reject(err);
}

// A model load that will not finish (worker error, crash, superseded, unloaded) must
// reject initModel: the Rust side awaits that promise and otherwise stays on the
// last progress line ("done") with Send disabled.
function failInit(reason) {
  clearTimeout(grammarTimer);
  const r = rejectInit;
  resolveInit = rejectInit = null;
  if (!r) return false;
  onProgressCallback = null;
  workerSpent = true;
  r(asError(reason));
  return true;
}

function startNext() {
  if (running || queue.length === 0) return;
  const job = queue.shift();
  running = job;
  // ensureWorker() also installs the message pump on first use.
  ensureWorker().postMessage({
    type: "generate",
    req: job.id,
    data: { messages: job.messages, options: job.options },
  });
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
      const reason = `Worker error: ${parts.join(" ") || "worker failed to start"}`;
      worker = null;
      loadedInfo = null;
      failInit(reason);
      failAll(reason);
    };
    worker.onmessageerror = () => {
      const reason = "Worker message could not be deserialized";
      failInit(reason);
      failAll(reason);
    };

    worker.onmessage = onWorkerMessage;
  }
  return worker;
}

function onWorkerMessage(event) {
    const { type, data, req } = event.data;
    switch (type) {
      case "progress":
        safeCall(onProgressCallback, data.text, data.progress);
        if (data.stage === "full_grammar") limitGrammar();
        break;
      case "ready": {
        clearTimeout(grammarTimer);
        const r = resolveInit;
        resolveInit = rejectInit = null;
        // Progress events can still be in flight behind "ready"; release the
        // closure now so a late one cannot reach a dropped Rust Closure.
        onProgressCallback = null;
        loadedInfo = data ?? null;
        modelShare?.advertiseAll(); // we now hold the shards: tell peers
        if (r) r();
        break;
      }
      case "share_get": {
        // Worker asks for a shard from peers; answer with the bytes (transferred) or null.
        const reply = (bytes) =>
          worker?.postMessage({ type: "share_data", data: { id: data.id, bytes } }, bytes ? [bytes.buffer] : []);
        if (!shardSource) reply(null);
        else shardSource.get(data.url, data.expected).then(reply, () => reply(null));
        break;
      }
      case "share_provide": {
        // Model loaded: re-verify each cached shard against its HF hash, then offer it via Helia.
        if (shardSource) provideCached(data.shards);
        break;
      }
      case "catalog": {
        const r = resolveCatalog;
        resolveCatalog = null;
        if (r) r(JSON.stringify(data));
        break;
      }
      case "token": {
        // A late token for a retired request must not reach a new caller.
        if (running && req === running.id) safeCall(running.onToken, data);
        break;
      }
      case "finished": {
        const job = running;
        running = null;
        lastContext = data?.context ?? null;
        // data carries { elapsedMs, tokens, context } for the tok/s figure.
        if (job) job.resolve(data ?? {});
        startNext();
        break;
      }
      case "error": {
        const err = workerError(event.data);
        if (req != null && running && req === running.id) {
          const job = running;
          running = null;
          job.reject(err);
          startNext();
        } else if (req != null) {
          const job = queue.find((j) => j.id === req);
          if (job) {
            rejectJob(job, err);
            if (!running) startNext();
          }
        } else {
          // Not tied to a request: during a load, it is the load's error.
          failInit(err);
          failAll(err);
        }
        break;
      }
      case "provider":
        // {host, switched} from a server engine; never carries a key.
        lastProvider = JSON.stringify({ host: String(data?.host ?? ""), switched: !!data?.switched });
        break;
      case "meter":
        // Bring-your-own-server traffic made inside the worker (bytes only).
        try { globalThis.pocagiMeter?.record?.("other", data); } catch (_) { /* never break chat */ }
        break;
      case "unloaded":
        break;
    }
}

async function provideCached(shards) {
  try {
    const cache = await caches.open("webllm/model");
    for (const sh of shards ?? []) {
      if (!SHARD_RE.test(String(sh.url))) continue;
      const r = await cache.match(new Request(sh.url));
      if (!r) continue;
      await shardSource.provide({ sha256: sh.sha256, size: sh.size }, new Uint8Array(await r.arrayBuffer()));
    }
  } catch (e) {
    console.warn("Helia provide failed", e);
  }
}

export async function webllmSupported() {
  return "gpu" in navigator;
}

// `?engine=transformers` in the page URL forces the CPU engine, so the fallback
// path can be checked on any machine (the worker otherwise picks by GPU limits).
function withUrlOverrides(configJson) {
  try {
    const engine = new URLSearchParams(globalThis.location?.search ?? "").get("engine");
    const cfg = JSON.parse(configJson);
    if (modelShare) cfg.shareModel = true;
    if (engine === "transformers" || engine === "webllm" || engine === "wllama") cfg.engine = engine;
    if (usesLightGrammar()) cfg.lightGrammar = true;
    return JSON.stringify(cfg);
  } catch {
    return configJson;
  }
}

const withLightGrammar = (configJson) => JSON.stringify({ ...JSON.parse(configJson), lightGrammar: true });
const GRAMMAR_LIGHTER = "Preparing widget replies is slow on this device; switching to simpler rules";

/** The grammar step blocks the worker and cannot be interrupted: past the limit, replace the worker. */
function limitGrammar() {
  clearTimeout(grammarTimer);
  const stuck = worker;
  grammarTimer = setTimeout(() => {
    if (worker !== stuck || !resolveInit) return;
    stuck.onmessage = stuck.onerror = null;
    stuck.terminate();
    worker = null;
    lastConfigJson = withLightGrammar(lastConfigJson);
    safeCall(onProgressCallback, GRAMMAR_LIGHTER, 0);
    ensureWorker().postMessage({ type: "init", data: { config: lastConfigJson } });
  }, GRAMMAR_LIMIT_MS);
}

export async function initModel(configJson, onProgress) {
  if (lfm3.wants(configJson)) {
    // One model on the GPU: drop the worker's (and any load still running) before LFM3 loads.
    releaseWorkerModel();
    return lfm3.load(configJson, onProgress);
  }
  lfm3.release();
  configJson = withUrlOverrides(configJson);
  // M2: on a phone (or with ?tier=T1|T2|T3), load what the device tier allows. Desktop skips
  // this entirely (no await), so its load starts exactly as before.
  if (needsDeviceTier()) configJson = await withDeviceTier(configJson, { onNote: (t) => safeCall(onProgress, t, 0) });
  lastConfigJson = configJson;
  lastProvider = "";
  try {
    compiledProfile = JSON.parse(configJson).profile || "full";
  } catch {
    compiledProfile = "full";
  }
  onProgressCallback = onProgress;
  // Reloading the model invalidates anything in flight or queued; fail them
  // explicitly instead of leaving callers pending against a terminated worker.
  if (queue.length > 0 || running) failAll("Model reload cancels queued generations");
  // A load still running is replaced by this one: its caller gets an error, not silence.
  const superseded = failInit("Superseded by a newer model load");
  // Start from a fresh worker when one held a model (each model compiles its own
  // output grammar, and several compiles in one WASM instance abort it), or when
  // its last load failed or was cut off (its engine state is unknown).
  if (worker && (loadedInfo || workerSpent || superseded)) {
    worker.terminate();
    worker = null;
    loadedInfo = null;
  }
  workerSpent = false;
  const w = ensureWorker();
  return new Promise((resolve, reject) => {
    resolveInit = resolve;
    rejectInit = reject;
    w.postMessage({ type: "init", data: { config: configJson } });
  });
}

// ---- Switching models without losing the current one --------------------------
// The new model loads in a second ("staging") worker while the current worker
// keeps answering. Whether both engines may sit in GPU memory at once depends on
// the device (switchMode): "coexist" keeps the old one until the new one is ready;
// "swap" releases it when the download ends and the weights start loading into
// the GPU, and chat waits behind `gate` for that stretch. A failure at any point
// keeps (or reloads) the old model and rejects with the reason.
let switching = false;
let gate = null;

function whenIdle() {
  return new Promise((resolve) => {
    const tick = () => (running ? setTimeout(tick, 50) : resolve());
    tick();
  });
}

/**
 * hintsJson (optional): {"currentMB": n, "nextMB": n} model sizes for the
 * coexist-or-swap decision. onProgress(text, fraction) gets the staged text.
 */
export async function switchModel(configJson, onProgress, hintsJson) {
  if (switching) throw new Error("A model switch is already running");
  if (lfm3.wants(configJson) || lfm3.active()) return initModel(configJson, onProgress);
  if (!worker || !loadedInfo) return initModel(configJson, onProgress);
  configJson = withUrlOverrides(configJson);
  if (needsDeviceTier()) configJson = await withDeviceTier(configJson, { onNote: (t) => safeCall(onProgress, t, 0) });
  const oldConfigJson = lastConfigJson;
  const old = worker;
  const hints = hintsJson ? JSON.parse(hintsJson) : {};
  const mode = switchMode({ ...hints, deviceMemoryGB: globalThis.navigator?.deviceMemory });
  let staging = null;
  let stagingTimer = null;
  switching = true;
  let released = false;
  let finished = false;
  let openGate = null;

  // Swap mode: free the old engine once its download is done (only when idle).
  const releaseOld = () => {
    if (mode !== "swap" || released || running) return;
    released = true;
    gate = new Promise((r) => (openGate = r));
    failAll("Model switch cancels queued generations");
    old.terminate();
    worker = null;
  };

  return new Promise((resolve, reject) => {
    let stagedProvider = "";
    const fail = async (message, typed = null) => {
      if (finished) return;
      finished = true;
      clearTimeout(stagingTimer);
      staging.terminate();
      let note = "";
      if (released) {
        // The old model is gone: put it back so chat keeps working.
        try {
          worker = null;
          loadedInfo = null;
          await initModel(oldConfigJson, null);
          note = " The previous model was reloaded.";
        } catch (e) {
          note = ` The previous model could not be reloaded either (${e?.message ?? e}).`;
        }
      }
      switching = false;
      openGate?.();
      gate = null;
      const err = new Error(`${message}${note || " The previous model is still loaded."}`);
      if (typed?.code) err.code = typed.code;
      if (typed?.retryAfterMs != null) err.retryAfterMs = typed.retryAfterMs;
      reject(err);
    };
    const stage = () => {
      staging = new Worker(`./webllm_worker.js${BUILD_QUERY}`, { type: "module" });
      staging.onerror = (event) => fail(`Worker error: ${event?.message || "worker failed to start"}`);
      staging.onmessageerror = () => fail("Worker message could not be deserialized");
      staging.onmessage = async (event) => {
        const { type, data } = event.data;
        if (type === "meter") {
          try { globalThis.pocagiMeter?.record?.("other", data); } catch (_) { /* ignore */ }
        } else if (type === "progress") {
          const st = stageProgress(data, { mode, oldReleased: released });
          if (st.phase !== "download") releaseOld();
          safeCall(onProgress, st.text, st.fraction);
          if (data.stage === "full_grammar") {
            clearTimeout(stagingTimer);
            stagingTimer = setTimeout(() => {
              if (finished) return;
              staging.onmessage = staging.onerror = null;
              staging.terminate();
              configJson = withLightGrammar(configJson);
              safeCall(onProgress, GRAMMAR_LIGHTER, 0);
              stage();
            }, GRAMMAR_LIMIT_MS);
          }
        } else if (type === "share_get") {
          const reply = (bytes) => staging.postMessage({ type: "share_data", data: { id: data.id, bytes } }, bytes ? [bytes.buffer] : []);
          if (!shardSource) reply(null);
          else shardSource.get(data.url, data.expected).then(reply, () => reply(null));
        } else if (type === "share_provide") {
          if (shardSource) provideCached(data.shards);
        } else if (type === "provider") {
          stagedProvider = JSON.stringify({ host: String(data?.host ?? ""), switched: !!data?.switched });
        } else if (type === "error") {
          fail(String(data), event.data);
        } else if (type === "ready") {
          if (finished) return;
          clearTimeout(stagingTimer);
          if (!released) await whenIdle();
          finished = true;
          if (!released) old.terminate();
          worker = staging;
          staging.onmessage = onWorkerMessage;
          staging.onerror = (e) => {
            const reason = `Worker error: ${e?.message || "worker failed"}`;
            worker = null;
            loadedInfo = null;
            failInit(reason);
            failAll(reason);
          };
          staging.onmessageerror = () => {
            const reason = "Worker message could not be deserialized";
            failInit(reason);
            failAll(reason);
          };
          loadedInfo = data ?? null;
          lastConfigJson = configJson;
          lastProvider = stagedProvider;
          try {
            compiledProfile = JSON.parse(configJson).profile || "full";
          } catch {
            compiledProfile = "full";
          }
          modelShare?.advertiseAll();
          switching = false;
          openGate?.();
          gate = null;
          startNext();
          resolve();
        }
      };
      staging.postMessage({ type: "init", data: { config: configJson } });
    };
    stage();
  });
}

async function recycleForProfile(profile) {
  failAll("Profile switch cancels queued generations");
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
//
// reqId is optional: callers that need concurrency (the swarm) pass a stable
// key so the worker can echo it on every token and completion. Without it the
// bridge generates one internally, which still keeps attribution correct.
export async function generate(messagesJson, onToken, optionsJson, reqId) {
  if (lfm3.active()) return lfm3.generate(messagesJson, onToken, optionsJson);
  // While a model switch has released the old model (swap mode), wait for the new one.
  if (gate) await gate;
  const messages = JSON.parse(messagesJson);
  const options = optionsJson ? JSON.parse(optionsJson) : {};
  // M2/F2: a phone T1 load caps the profile (Core in a 1k window); map the request to it.
  if (options.profile && lastConfigJson) {
    try {
      options.profile = profileFor(options.profile, JSON.parse(lastConfigJson));
    } catch {
      /* keep the request as it is */
    }
  }
  if (options.ui === "json" && options.constrain !== false && options.profile && options.profile !== compiledProfile && lastConfigJson && !JSON.parse(lastConfigJson).lightGrammar) {
    // A different profile needs a fresh worker (grammar compile), which cannot
    // coexist with queued requests; fail them rather than silently drop.
    await recycleForProfile(options.profile);
  }
  const id = reqId ?? `r${nextRequestId++}`;
  if (queue.some((j) => j.id === id)) return Promise.reject(new Error(`duplicate request id: ${id}`));
  const inFlight = (running ? 1 : 0) + queue.length;
  if (inFlight >= QUEUE_CAP) return Promise.reject(new Error("generation queue full"));
  return new Promise((resolve, reject) => {
    queue.push({ id, messages, options, onToken, resolve, reject });
    startNext();
  });
}

// The system prompt the harness uses, for read-only display in the UI.
export function uiSystemPrompt(profile) {
  return buildSystemPrompt({ profile: profile || undefined });
}

export function interruptGeneration() {
  if (lfm3.active()) lfm3.interrupt();
  if (running && worker) worker.postMessage({ type: "interrupt", req: running.id });
}

export async function unloadModel() {
  lfm3.release();
  releaseWorkerModel();
}

function releaseWorkerModel() {
  if (queue.length > 0 || running) failAll("Model unload cancels queued generations");
  lastConfigJson = null; // it may hold an API key
  lastProvider = "";
  failInit("Model unloaded");
  workerSpent = false;
  loadedInfo = null;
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
    resolveCatalog = (json) => resolve(addLfm3ToCatalog(json));
    w.postMessage({ type: "catalog" });
  });
}

// What actually loaded (the worker may fall back): JSON {engine, model} or "".
export function loadedModel() {
  if (lfm3.active()) return lfm3.info();
  return loadedInfo ? JSON.stringify(loadedInfo) : "";
}

// What the last request actually sent: JSON {used, budget, dropped, shortened}
// (tokens are estimates), or "" before the first request.
export function lastContextInfo() {
  if (lfm3.active()) return lfm3.context();
  return lastContext ? JSON.stringify(lastContext) : "";
}

// Stage 0 observability: the queue is the single source of load for every
// caller. Expose depth and a normalized load so the swarm can gossip one
// definition instead of counting in-flight tasks per surface.
export function queueInfo() {
  if (lfm3.active()) return lfm3.queue();
  return {
    running: running ? running.id : null,
    waiting: queue.length,
    capacity: QUEUE_CAP,
    inFlight: (running ? 1 : 0) + queue.length,
  };
}

export function queueLoad() {
  if (lfm3.active()) {
    const q = lfm3.queue();
    return Math.min(q.inFlight / q.capacity, 1);
  }
  return Math.min(((running ? 1 : 0) + queue.length) / QUEUE_CAP, 1);
}


import { docsMessages } from "./ui/prompt.js";

// Documents chat: the chat messages for one docs prompt, as JSON. `kind` is
// "choice" | "answer" | "narrate"; `inputJson` is the kind's input object (see
// ui/prompt.js). The prompts live in JS so there is one place that fences
// document text. Run the "choice" prompt with generate options
// {"grammar":"docs_choice"}.
export function docsPrompt(kind, inputJson) {
  return JSON.stringify(docsMessages(kind, JSON.parse(inputJson)));
}

// Who answered the last server request: '{"host": "...", "switched": bool}', or "" when the
// loaded engine is not a server engine (or nothing is loaded). Never contains a key.
export function lastProviderInfo() {
  return lastProvider;
}

// The agent loop for the egui chat: runs here, its model calls go to this worker.
if (!globalThis.pocagiAgent) {
  globalThis.pocagiAgent = createAgentBridge({
    generate: (messagesJson, onToken, optionsJson) => generate(messagesJson, onToken, optionsJson),
    interrupt: () => interruptGeneration(),
    // LFM3-Omni calls tools too: with it loaded, available() is true and generate() above routes to it.
    loaded: () => (lfm3.active() ? lfm3.loadedInfo() : loadedInfo),
    createSearch: ({ settings }) =>
      createSearch({
        settings,
        onBytes: (b) => {
          try {
            globalThis.pocagiMeter?.record?.("other", b);
          } catch (_) {
            /* never break a search */
          }
        },
      }),
  });
}
