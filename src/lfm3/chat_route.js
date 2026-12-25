// LFM3-Omni (in browser, WebGPU) as a model of the egui chat (lane L3-lfm3-in-chat).
//
// The chat talks to `globalThis.webllm` (webllm_bridge.js). This module lets that bridge hand a model
// whose engine is "lfm3" to the LFM3 page bridge (globalThis.pocagiLfm3, src/lfm3/bridge.js) instead of
// its own worker, so the app's picker, load progress, generate, stop and the Agent switch need no
// second code path:
//   catalog(json)            adds the LFM3 rows to listModels()' catalogue
//   wants(configJson)        the config asks for an LFM3 model
//   load(configJson, onProgress(text, fraction)) -> loads it; progress in the bridge's (text, fraction) form
//   active()                 pocagiLfm3.loaded(): while true, generate/interrupt/loadedModel come from here
//   generate(messagesJson, onToken, optionsJson) -> the worker's "finished" shape
//   interrupt()  release()  info() (loadedModel JSON)  context() (lastContextInfo JSON)
//   queue()                  {running, waiting, capacity, inFlight}: the bridge's queueInfo() while LFM3 answers
// Only one model holds the GPU: the bridge releases its own before an LFM3 load and LFM3 before any other.
//
// Generative UI keeps its rules: the harness builds the prompt (prepareUiRequest), and with no constrained
// decoding here the reply is free text that the app parses, as on the CPU engine. A named grammar (docs)
// is not applied either: those messages go through as plain chat.
//
// Voice (lane L4): pocagiLfm3.speak() shares the model's worker, which runs one job at a time. The helper may still
// be speaking the last reply when the next chat turn starts: generate() then stops the speech and retries
// (the user has moved on). The speech files (515 MB) download only after pocagiLfm3.enableVoice(), which the app
// calls from its "Use LFM3 voice" control; voiceAvailable() says whether this page's bridge has voice at all.
import { MODELS } from "./files.js";
import { prepareUiRequest } from "../ui/harness.js";
import { trimToBudget } from "../ui/context.js";

export const ENGINE = "lfm3";
export const DEFAULT_ID = "lfm3-omni-2b-q4f16s";
export const LARGE_ID = "lfm3-omni-2b-q4f16";

/** Prompt budget in tokens (estimated). The graphs allow far more, but the KV cache costs GPU memory. */
export const PROMPT_BUDGET = 6144;
export const PLAIN_MAX_TOKENS = 1024;
export const UI_MAX_TOKENS = 600;
export const AGENT_MAX_TOKENS = 1024;

const sizeMB = (id) => Math.round(MODELS[id].files.reduce((n, f) => n + f.size, 0) / 1e6);

/** The picker rows. Both need WebGPU with shader-f16 (fp16 weights and activations). */
export function catalogEntries(device = {}) {
  const why = !device.webgpu ? "no WebGPU in this browser" : device.f16 === false ? "GPU lacks shader-f16" : "";
  const row = (id, label, lowResource, extra) => ({
    id,
    engine: ENGINE,
    family: "LFM3-Omni",
    label,
    params: "2B",
    quant: id.endsWith("q4f16s") ? "q4f16s" : "q4f16",
    sizeMB: sizeMB(id),
    lowResource,
    ctx: PROMPT_BUDGET + PLAIN_MAX_TOKENS,
    slow: false,
    compatible: !why,
    why: why || extra,
    uiCapable: true,
    tools: true,
  });
  return [
    row(DEFAULT_ID, "LFM3-Omni (in browser, WebGPU)", true, "Tool calling, so the Agent switch works. Fits 8 GB machines."),
    row(LARGE_ID, "LFM3-Omni (in browser, WebGPU, more memory)", false, "The official q4f16 weights: slightly better, for 16 GB+ machines."),
  ];
}

/** listModels()' catalogue JSON with the LFM3 rows added (once). Unreadable input comes back unchanged. */
export function addToCatalog(json) {
  let c;
  try {
    c = JSON.parse(json);
  } catch {
    return json;
  }
  if (!c || !Array.isArray(c.models)) return json;
  const rows = catalogEntries(c.device ?? {}).filter((r) => !c.models.some((m) => m?.id === r.id));
  // Before the server rows, which the picker lists separately anyway.
  const at = c.models.findIndex((m) => m?.engine === "openai");
  if (at < 0) c.models.push(...rows);
  else c.models.splice(at, 0, ...rows);
  return JSON.stringify(c);
}

function parse(json, fallback) {
  try {
    return json ? JSON.parse(json) : fallback;
  } catch {
    return fallback;
  }
}

/** The LFM3 model a config asks for, or null. */
export function wantedModel(configJson) {
  const c = parse(configJson, null);
  if (!c || c.engine !== ENGINE) return null;
  return MODELS[c.modelId] ? c.modelId : DEFAULT_ID;
}

/** "Downloading LFM3-Omni · 340 / 1,120 MB" from the worker's {loaded, total, file}. */
export function progressText(p) {
  const mb = (n) => Math.round((n ?? 0) / 1e6).toLocaleString("en-US");
  if (p?.total && p.loaded >= p.total) return "Loading LFM3-Omni into the GPU…";
  return `Downloading LFM3-Omni · ${mb(p?.loaded)} / ${mb(p?.total)} MB`;
}

/**
 * The request LFM3 gets for one bridge generate() call: messages, maxTokens, tools, plus the context
 * report. Agent calls (tools) go as sent: the loop trims its own history.
 */
export function prepareRequest(messages, options = {}) {
  if (Array.isArray(options.tools)) {
    return { messages, tools: options.tools, maxTokens: options.maxTokens ?? AGENT_MAX_TOKENS, context: null, agent: true };
  }
  if (options.ui === "json" && !options.grammar) {
    const { request, context } = prepareUiRequest({ capabilities: { constrained: false } }, messages, {
      constraint: "none",
      temperature: options.temperature,
      maxTokens: options.maxTokens ?? UI_MAX_TOKENS,
      profile: options.profile,
      route: options.route,
      focus: options.focus,
      contextBudget: PROMPT_BUDGET,
    });
    return { messages: request.messages, maxTokens: request.maxTokens ?? UI_MAX_TOKENS, context, agent: false };
  }
  const t = trimToBudget(messages, PROMPT_BUDGET);
  return {
    messages: t.messages,
    maxTokens: options.maxTokens ?? PLAIN_MAX_TOKENS,
    context: { used: t.used, budget: t.budget, dropped: t.dropped, shortened: t.shortened },
    agent: false,
  };
}

/** How long generate() waits for a running speech job to stop, in tries of BUSY_WAIT_MS. */
export const BUSY_TRIES = 30;
export const BUSY_WAIT_MS = 100;
const isBusy = (e) => /already generating/i.test(String(e?.message ?? e));

/**
 * @param {{ lfm3?: () => any, now?: () => number, sleep?: (ms: number) => Promise<void> }} [deps]
 */
export function createLfm3Route({
  lfm3 = () => globalThis.pocagiLfm3,
  now = () => performance.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  capacity = 4,
} = {}) {
  // The same admission rule as the bridge's own queue: one running, the rest waiting, `capacity` in all.
  const ids = []; // in order; ids[0] runs
  let nextId = 1;
  let model = null; // the id loaded (or loading)
  let lastContext = null;
  let chain = Promise.resolve(); // one generation at a time, like the bridge's queue

  const bridge = () => {
    const b = lfm3();
    if (!b) throw new Error("The LFM3-Omni engine is not on this page (lfm3_bridge.js did not load).");
    return b;
  };

  const route = {
    wants: (configJson) => wantedModel(configJson) !== null,

    active() {
      try {
        return lfm3()?.loaded?.() === true;
      } catch {
        return false;
      }
    },

    async load(configJson, onProgress) {
      const id = wantedModel(configJson) ?? DEFAULT_ID;
      const b = bridge();
      if (b.loaded() && model !== id) b.unload(); // the other LFM3 size
      model = id;
      lastContext = null;
      let open = true; // no progress after the load settles: the app drops its callback then
      const report = (text, fraction) => {
        if (!open || typeof onProgress !== "function") return;
        try {
          onProgress(text, fraction);
        } catch {
          /* the app dropped its callback */
        }
      };
      report("Starting LFM3-Omni…", 0);
      try {
        await b.load({ model: id, onProgress: (p) => report(progressText(p), p?.total ? Math.min(1, p.loaded / p.total) : 0) });
      } catch (e) {
        model = null;
        throw e;
      } finally {
        open = false;
      }
    },

    generate(messagesJson, onToken, optionsJson) {
      if (ids.length >= capacity) return Promise.reject(new Error("generation queue full"));
      const id = `lfm3-${nextId++}`;
      ids.push(id);
      const run = async () => {
        const b = bridge();
        if (!b.loaded()) throw new Error("No model loaded.");
        const req = prepareRequest(parse(messagesJson, []), parse(optionsJson, {}) ?? {});
        lastContext = req.context;
        const started = now();
        let streamed = 0;
        const tok = (t) => {
          streamed += 1;
          try {
            onToken?.(t);
          } catch {
            /* the caller dropped its callback */
          }
        };
        try {
          const opts = { maxTokens: req.maxTokens, onToken: tok, ...(req.agent ? { tools: req.tools } : {}) };
          let r;
          for (let tries = 0; ; tries += 1) {
            try {
              r = await b.generate(req.messages, opts);
              break;
            } catch (e) {
              // Our own generations are chained, so a busy worker is speaking (the helper): stop it, then retry.
              if (!isBusy(e) || tries >= BUSY_TRIES) throw e;
              if (tries === 0) b.abort?.();
              await sleep(BUSY_WAIT_MS);
            }
          }
          // text always: the agent loop reads it even when it offered no tools (then this is plain chat).
          const out = { elapsedMs: now() - started, tokens: r?.tokens ?? streamed, context: req.context, text: r?.text ?? "" };
          if (req.agent) {
            out.toolCalls = Array.isArray(r?.toolCalls) ? r.toolCalls : [];
            out.finish = r?.stop === "length" ? "length" : "stop";
          }
          return out;
        } catch (e) {
          // Stop ends the reply where it is, as on the other engines.
          if (/aborted/i.test(String(e?.message ?? e))) {
            const out = { elapsedMs: now() - started, tokens: streamed, context: req.context, text: "" };
            return req.agent ? { ...out, toolCalls: [], finish: "abort" } : out;
          }
          throw e;
        }
      };
      const p = chain.then(run, run).finally(() => {
        const i = ids.indexOf(id);
        if (i >= 0) ids.splice(i, 1);
      });
      chain = p.catch(() => {});
      return p;
    },

    queue: () => ({ running: ids[0] ?? null, waiting: Math.max(0, ids.length - 1), capacity, inFlight: ids.length }),

    interrupt() {
      try {
        lfm3()?.abort?.();
      } catch {
        /* nothing running */
      }
    },

    /** Free the GPU (another model is about to load, or the app unloads). */
    release() {
      model = null;
      lastContext = null;
      try {
        const b = lfm3();
        if (b?.loaded?.()) b.unload();
      } catch {
        /* nothing loaded */
      }
    },

    /** loadedModel() JSON: {engine, model, tools}. tools: true is what turns the Agent switch on. */
    info() {
      return JSON.stringify({ engine: ENGINE, model: model ?? DEFAULT_ID, tools: true });
    },

    /** The agent bridge's `loaded()` while LFM3 holds the GPU. */
    loadedInfo: () => ({ engine: ENGINE, model: model ?? DEFAULT_ID, tools: true }),

    context: () => (lastContext ? JSON.stringify(lastContext) : ""),

    /** Voice hook for lane L4: true once the page bridge can turn on speech (enableVoice exists). */
    voiceAvailable() {
      try {
        return typeof lfm3()?.enableVoice === "function";
      } catch {
        return false;
      }
    },
  };
  return route;
}
