// Worker: owns the engine. The engine is chosen by config (`engine`: "webllm"
// | "transformers"), so the model, the prompt and the deterministic layers live
// in src/ui/ and know nothing about which runtime executes them.
import { createWebLLMEngine } from "./ui/engines/webllm.js";
import { prepareUiRequest, warmUp } from "./ui/harness.js";
import { assertEngine } from "./ui/engine.js";
import { chooseEngine, isGpuCapabilityError, probeWebGPU } from "./ui/engines/select.js";
import { stepDown } from "./device_tier.js";
import { capContext } from "./mobile/load_plan.js";
import { buildCatalog, cpuEquivalent, CPU_MODELS } from "./ui/catalog_models.js";
import { contextPlan, trimToBudget } from "./ui/context.js";
import { prepareGrammarRequest, warmDocsGrammar } from "./ui/docs_grammar.js";
import { resolveMlcModelId } from "./ui/models.js";
import { prebuiltAppConfig } from "@mlc-ai/web-llm";
import { prefetchViaPeers } from "./model_share.js";

let engine = null;
let currentConfig = {};
// Context plan for the loaded model on this device (see ui/context.js).
let plan = null;
let lastProgressText = null;
let activeReq = null;
// The worker is a single thread with one engine: serialize generation handling
// even if a caller bypasses the bridge, and key every event to its request.
let pump = Promise.resolve();

// A cold load emits thousands of progress events; each one crossing the worker
// boundary invokes a wasm-bindgen closure and requests a repaint. Forward only
// when the visible text would change.
function postProgress({ text, progress, stage }) {
  if (text === lastProgressText) return;
  lastProgressText = text;
  self.postMessage({ type: "progress", data: { text, progress: progress || 0, ...(stage ? { stage } : {}) } });
}

// Who answered (server engines only): host and whether a fallback provider took over.
function postProvider() {
  if (engine?.name !== "openai") return;
  self.postMessage({ type: "provider", data: { host: engine.host ?? "", switched: (engine.index ?? 0) > 0 } });
}

async function createEngine(name, cfg = {}) {
  if (name === "openai") {
    const { createServerEngine } = await import("./ui/engines/openai_compat.js");
    // Bytes that leave/enter the browser go to the privacy meter on the main thread.
    return assertEngine(createServerEngine(cfg, { onBytes: (b) => self.postMessage({ type: "meter", data: b }) }));
  }
  if (name === "transformers") {
    const { createTransformersEngine } = await import("./ui/engines/transformers.js");
    return assertEngine(createTransformersEngine());
  }
  if (name === "wllama") {
    // M1 T2: llama.cpp WASM. Lazy: its bundle (web_demo/wllama/) is fetched only now.
    const { createWllamaEngine } = await import("./ui/engines/wllama.js");
    return assertEngine(createWllamaEngine());
  }
  return assertEngine(createWebLLMEngine());
}

// Peer model sharing: shards are requested from the main thread (which owns the
// data channels); null means "not from a peer", and WebLLM downloads it itself.
let shareSeq = 0;
const shareWaiters = new Map();
function getFromPeers(url, expected) {
  const id = ++shareSeq;
  return new Promise((resolve) => {
    shareWaiters.set(id, resolve);
    self.postMessage({ type: "share_get", data: { id, url, expected } });
  });
}

let modelShards = [];
async function sharePrefetch(cfg) {
  try {
    const id = resolveMlcModelId(cfg);
    const rec = prebuiltAppConfig.model_list.find((m) => m.model_id === id);
    if (!rec?.model) return;
    postProgress({ text: "Checking peers for model files", progress: 0 });
    const cache = await caches.open("webllm/model");
    const r = await prefetchViaPeers({ modelUrl: rec.model, fetchImpl: fetch.bind(self), cache, getFromPeers, onShards: (l) => (modelShards = l) });
    console.log(`Model share: ${r.fromPeers} shard(s) from peers, ${r.skipped} left to Hugging Face`);
  } catch (e) {
    console.warn("Model share failed; downloading normally.", e);
  }
}

console.log("Worker started.");

async function handleMessage(event) {
  // `req` travels beside `data` (webllm_bridge.js), never inside it.
  const { type, data, req = null } = event.data;
  if (type === "share_data") {
    // Resolved out of band: the init handler is awaiting this very reply, so it
    // must not wait behind the serialized pump.
    shareWaiters.get(data.id)?.(data.bytes ? new Uint8Array(data.bytes.buffer ?? data.bytes) : null);
    shareWaiters.delete(data.id);
    return;
  }

  try {
    if (type === "init") {
      // Settings arrive as JSON from the Rust side; the older shape passed a
      // bare modelId, so accept both rather than break an in-flight caller.
      const cfg = typeof data.config === "string" ? JSON.parse(data.config) : data;
      currentConfig = cfg;
      lastProgressText = null;
      if (engine) await engine.unload();
      // Pick the engine this device can actually run, before any download.
      const choice = chooseEngine({ requested: cfg.engine, ...(cfg.engine === "openai" ? {} : await probeWebGPU()) });
      console.log(`Engine: ${choice.engine} (${choice.reason})`);
      if (choice.engine === "transformers" && choice.reason !== "requested") {
        postProgress({ text: `Using the compatible CPU engine (${choice.reason})`, progress: 0 });
      }
      engine = await createEngine(choice.engine, cfg);
      if (engine.name === "transformers" && /-MLC/.test(cfg.mlcModelId ?? cfg.modelId ?? "")) {
        cfg.modelId = cpuEquivalent(cfg.mlcModelId ?? cfg.modelId);
        delete cfg.mlcModelId;
      }
      const deviceMemoryGB = typeof self.navigator?.deviceMemory === "number" ? self.navigator.deviceMemory : undefined;
      const modelCtxFor = (engName, c) => {
        if (engName === "openai") return Number(c.contextWindow) > 0 ? Number(c.contextWindow) : 8192;
        if (engName === "transformers") return CPU_MODELS.find((m) => m.id === c.modelId)?.ctx ?? 4096;
        if (engName === "wllama") return Number(c.contextWindow) > 0 ? Number(c.contextWindow) : 2048;
        const id = resolveMlcModelId(c);
        // M2: a phone T1 load caps the KV window (cfg.maxContextWindow, 1k); desktop sets none.
        return capContext(prebuiltAppConfig.model_list.find((m) => m.model_id === id)?.overrides?.context_window_size ?? 4096, c);
      };
      plan = contextPlan({ modelCtx: modelCtxFor(engine.name, cfg), engine: engine.name, deviceMemoryGB });
      if (engine.name === "webllm") cfg.contextWindow = plan.loadCtx;
      console.log(`Context plan: load ${plan.loadCtx}, budget ${plan.budget} tokens (${plan.why})`);
      // Never log, or keep around, the API key.
      console.log(`Initializing ${engine.name} engine: ${cfg.mlcModelId ?? cfg.modelId} (${cfg.dtype ?? "q4f16"})`);
      if (cfg.shareModel && engine.name === "webllm") await sharePrefetch(cfg);
      let loaded;
      try {
        loaded = await engine.load(cfg, postProgress);
        if (engine.name === "openai") {
          // The engine holds the key(s) in memory; drop them from the worker's copies.
          delete cfg.apiKey;
          delete currentConfig.apiKey;
          delete cfg.fallback;
          delete currentConfig.fallback;
        }
      } catch (e) {
        if (engine.name === "openai") {
          delete cfg.apiKey;
          delete currentConfig.apiKey;
          delete cfg.fallback;
          delete currentConfig.fallback;
        }
        // M1 step-down: a phone on T1 that runs out of memory or loses its GPU moves to T2
        // (wllama), when the page asked for it with cfg.tierFallback = { ggufUrl, ... }. Desktop
        // never sets it, so its behaviour is unchanged.
        const step = engine.name === "webllm" && cfg.tierFallback?.ggufUrl ? stepDown("T1", e) : null;
        if (step) {
          console.warn(step.message, e);
          postProgress({ text: step.message, progress: 0 });
          try {
            await engine.unload();
          } catch {
            /* engine never finished starting */
          }
          engine = await createEngine("wllama");
          const t2 = { ...cfg, ...cfg.tierFallback };
          plan = contextPlan({ modelCtx: modelCtxFor("wllama", t2), engine: "wllama", deviceMemoryGB });
          loaded = await engine.load({ ...t2, contextWindow: plan.loadCtx }, postProgress);
          self.postMessage({ type: "tier_step", data: { from: "T1", to: step.tier, kind: step.kind, message: step.message } });
        } else {
        // A limit the probe did not cover can still fail at device creation.
        if (engine.name !== "webllm" || !isGpuCapabilityError(e)) throw e;
        console.warn("WebLLM cannot run on this GPU; falling back to the CPU engine.", e);
        postProgress({ text: "This GPU can't run WebLLM; switching to the compatible CPU engine", progress: 0 });
        try {
          await engine.unload();
        } catch {
          /* engine never finished starting */
        }
        engine = await createEngine("transformers");
        const cpuCfg = { ...cfg, modelId: cpuEquivalent(cfg.mlcModelId ?? cfg.modelId) };
        plan = contextPlan({ modelCtx: modelCtxFor("transformers", cpuCfg), engine: "transformers", deviceMemoryGB });
        loaded = await engine.load(cpuCfg, postProgress);
        }
      }
      console.log(`Model initialized: ${loaded} on ${engine.name}`);
      // Compile the output grammar now so the first message is not a 10 s wait.
      // (A remote server has nothing to warm, and a warm-up would send a chat.)
      if (engine.name !== "openai") {
        // The stage lets the page put a time limit on the full grammar (ui/grammar_policy.js).
        const full = engine.capabilities?.constrained && !cfg.lightGrammar;
        postProgress({ text: "Compiling output grammar", progress: 0.99, stage: full ? "full_grammar" : undefined });
        try {
          await warmUp(engine, { profile: cfg.profile, constraint: cfg.lightGrammar ? "light" : undefined });
        } catch (e) {
          console.warn("Grammar warm-up failed; the first request will compile instead.", e);
        }
        // The documents chat's choice grammar is the worker's second (and last) one.
        try {
          await warmDocsGrammar(engine);
        } catch (e) {
          console.warn("Docs grammar warm-up failed; the first docs question will compile instead.", e);
        }
      }
      // Shards the HF tree vouches for: main thread re-verifies and offers them via Helia.
      if (cfg.shareModel && modelShards.length) self.postMessage({ type: "share_provide", data: { shards: modelShards } });
      postProvider();
      self.postMessage({ type: "ready", data: { engine: engine.name, model: loaded, plan, deviceMemoryGB: deviceMemoryGB ?? null, tools: engine.capabilities?.tools === true } });
    } else if (type === "catalog") {
      // The picker's data: every model either engine can run, judged against this device.
      const p = await probeWebGPU();
      const dm = typeof self.navigator?.deviceMemory === "number" ? self.navigator.deviceMemory : null;
      const device = { webgpu: p.hasWebGPU, f16: !!p.f16, maxBufferSize: p.maxBufferSize ?? null, deviceMemoryGB: dm, ...(p.limits ?? {}) };
      self.postMessage({ type: "catalog", data: buildCatalog(prebuiltAppConfig.model_list, device) });
    } else if (type === "generate") {
      if (!engine) throw new Error("Generator not initialized");
      const { messages, options = {} } = data;
      activeReq = req;

      let request;
      let context = null;
      // The agent loop (main thread) trims its own history and sends tool specs; the reply
      // goes back whole (text, toolCalls, finish), since the loop needs the tool calls.
      const agentMode = Array.isArray(options.tools) && engine.capabilities?.tools === true;
      if (agentMode) {
        request = {
          messages,
          tools: options.tools,
          temperature: options.temperature ?? 0.3,
          maxTokens: options.maxTokens ?? currentConfig.maxNewTokens ?? 1024,
        };
      } else if (options.grammar) {
        // A named grammar (docs_choice): messages are built by the caller.
        ({ request, context } = prepareGrammarRequest(engine, messages, options, { contextBudget: plan?.budget, trim: trimToBudget }));
      } else if (options.ui === "json") {
        // Prompt + constraint come from the harness; messages are user/assistant only.
        ({ request, context } = prepareUiRequest(engine, messages, {
          contextBudget: plan?.budget,
          constraint: options.constrain === false ? "none" : currentConfig.lightGrammar ? "light" : "schema",
          temperature: options.temperature,
          maxTokens: options.maxTokens,
          seed: options.seed,
          sampling: options.sampling, // undefined -> harness default
          profile: options.profile, // "core" | "full"; undefined -> harness default
          route: options.route, // undefined -> harness default (on)
          focus: options.focus, // undefined -> harness default (on)
        }));
      } else {
        // Plain chat and the 7-tag DSL: greedy, messages untouched.
        const trimmed = plan ? trimToBudget(messages, plan.budget) : { messages };
        context = plan ? { used: trimmed.used, budget: trimmed.budget, dropped: trimmed.dropped, shortened: trimmed.shortened } : null;
        request = {
          messages: trimmed.messages,
          temperature: options.temperature ?? 0,
          maxTokens: options.maxTokens ?? currentConfig.maxNewTokens ?? 110,
        };
      }

      let tokenCount = 0;
      const res = await engine.chat(request, (token) => {
        tokenCount += 1;
        self.postMessage({ type: "token", req, data: token });
      });
      // elapsedMs and tokens let the runtime derive a tokens/second figure.
      self.postMessage({
        type: "finished",
        req,
        data: {
          elapsedMs: res.elapsedMs,
          tokens: res.tokens ?? tokenCount,
          context,
          ...(agentMode ? { text: res.text ?? "", toolCalls: res.toolCalls ?? [], finish: res.finish ?? null } : {}),
        },
      });
      activeReq = null;
      postProvider();
    } else if (type === "interrupt") {
      // Ends the running generation, which then reports "finished" normally.
      // A stale interrupt for a previous request must not kill the new one.
      if (req == null || req === activeReq) engine?.interrupt();
    } else if (type === "unload") {
      if (engine) await engine.unload();
      engine = null;
      activeReq = null;
      self.postMessage({ type: "unloaded" });
    }
  } catch (error) {
    console.error("Worker error:", error);
    // ONNX Runtime aborts by throwing a bare number, for which `.message` is
    // undefined. Say what kind of thing was thrown and during which phase.
    let errorMsg;
    if (error instanceof Error) {
      errorMsg = `${error.name}: ${error.message}`;
    } else if (typeof error === "number") {
      errorMsg =
        `ONNX runtime aborted with code ${error} during "${type}". ` +
        `This is usually memory pressure or a second threaded ORT instance in the same browser.`;
    } else {
      errorMsg = `${typeof error}: ${String(error)}`;
    }
    self.postMessage({ type: "error", req: event.data?.req ?? null, data: errorMsg, code: error?.code, retryAfterMs: error?.retryAfterMs });
  }
}

// Serialize all work: one engine, one WASM instance, one generation at a time.
// The bridge is the normal admission point, but this pump also makes direct
// workers (tests, future callers) safe.
self.onmessage = (event) => {
  // share_data replies must bypass the pump: init is blocked awaiting them.
  if (event.data?.type === "share_data") {
    handleMessage(event);
    return;
  }
  pump = pump
    .then(() => handleMessage(event))
    .catch((error) => {
      console.error("Worker pump error:", error);
      self.postMessage({
        type: "error",
        req: event.data?.req ?? null,
        data: String(error?.message ?? error),
        code: error?.code,
        retryAfterMs: error?.retryAfterMs,
      });
    });
};
