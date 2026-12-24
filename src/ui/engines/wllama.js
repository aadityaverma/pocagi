// T2 engine: llama.cpp in WebAssembly through wllama (pinned in wllama_pins.js), behind the same
// Engine contract as WebLLM / LFM3 (see ../engine.js):
//   name, capabilities {constrained, tools}, load(cfg, onProgress), chat(req, onToken),
//   interrupt(), unload(), plus `loaded` and `streaming` for the UI.
//
// - Multi-thread when the page is cross-origin isolated (pocagi.com is), single-thread otherwise.
// - Constrained output: a JSON-schema response format becomes GBNF here (gbnf.js); a schema the
//   converter cannot express falls back to wllama's own json_schema response_format. An EBNF
//   grammar (catalog.replyEbnf) has its rule names rewritten for GBNF (toGbnf).
// - Tools: wllama parses tool calls with the model's chat template (llama-server's parser);
//   they come back in the agent loop's shape via the OpenAI engine's accumulator.
// - Lazy: the wllama module is imported on first load, so nothing is downloaded unless T2 is used.
//   Tests inject `Wllama`.

import { schemaToGbnf, UnsupportedSchemaError } from "./gbnf.js";
import { toGbnf, toOpenAITools, createToolCallAccumulator } from "./openai_compat.js";
import { WLLAMA_ASSET_PATHS } from "./wllama_pins.js";

const DEFAULT_CTX = 2048; // phones: a small KV cache; the context plan trims prompts to fit

/** responseFormat (harness shape) -> wllama request fields. Exported for tests. */
export function constraintFields(rf) {
  if (!rf) return {};
  if (rf.type === "grammar" && rf.grammar) return { grammar: toGbnf(rf.grammar) };
  if (rf.type === "json_object" || rf.type === "json_schema") {
    const raw = rf.schema ?? rf.json_schema?.schema;
    if (raw === undefined) return { response_format: { type: "json_object" } };
    const schema = typeof raw === "string" ? JSON.parse(raw) : raw;
    try {
      return { grammar: schemaToGbnf(schema) };
    } catch (e) {
      if (!(e instanceof UnsupportedSchemaError)) throw e;
      // llama.cpp converts the schema itself (it knows more keywords than gbnf.js).
      return { response_format: { type: "json_schema", json_schema: { name: "pocagi_reply", schema } } };
    }
  }
  return {};
}

/** Harness sampling (OpenAI names) -> llama.cpp names. */
function samplingFields(req) {
  const s = req.sampling ?? {};
  const out = {
    temperature: req.temperature ?? 0.3,
    top_p: s.top_p ?? 0.95,
    max_tokens: req.maxTokens ?? 400,
  };
  if (req.seed !== undefined) out.seed = req.seed;
  if (s.frequency_penalty !== undefined) out.penalty_freq = s.frequency_penalty;
  if (s.presence_penalty !== undefined) out.penalty_present = s.presence_penalty;
  if (s.repetition_penalty !== undefined) out.penalty_repeat = s.repetition_penalty;
  return out;
}

/**
 * @param {{Wllama?: any, importWllama?: () => Promise<any>, paths?: {default: string, compat?: string},
 *          isolated?: () => boolean, cores?: () => number, now?: () => number}} [o]
 */
export function createWllamaEngine({
  Wllama,
  // The wllama library is its own bundle (npm run build:wllama -> web_demo/wllama/wllama.js), so
  // the worker bundle does not grow and nothing is fetched unless T2 is used.
  importWllama = () => import(/* @vite-ignore */ new URL(WLLAMA_ASSET_PATHS.module, globalThis.location?.href).href),
  paths = WLLAMA_ASSET_PATHS,
  isolated = () => globalThis.crossOriginIsolated === true,
  cores = () => globalThis.navigator?.hardwareConcurrency ?? 1,
  now = () => performance.now(),
} = {}) {
  let wl = null;
  let controller = null;
  let modelName = null;
  let templateKwargs = null; // e.g. { enable_thinking: false } for Qwen3
  const eng = {
    name: "wllama",
    capabilities: { constrained: true, tools: true },
    loaded: false,
    streaming: false,
    threads: 1,

    /**
     * cfg: { ggufUrl | modelUrl, modelId?, contextWindow?, threads?, useCache?, chatTemplateKwargs? }
     * `threads` comes from device_tier.chooseTier (half the cores, capped on phones).
     */
    async load(cfg = {}, onProgress) {
      const url = cfg.ggufUrl ?? cfg.modelUrl;
      if (!url) throw new Error("The CPU engine needs a GGUF model URL (cfg.ggufUrl).");
      if (wl) await eng.unload();
      const Ctor = Wllama ?? (await importWllama()).Wllama;
      wl = new Ctor({ default: paths.default }, { suppressNativeLog: true, allowOffline: true });
      // Serve the Safari/iOS build ourselves (verified copy) instead of wllama's CDN default.
      if (paths.compat && typeof wl.setCompat === "function") wl.setCompat({ wasm: paths.compat });
      const mt = isolated();
      const threads = mt ? Math.max(1, cfg.threads ?? Math.floor((cores() || 1) / 2)) : 1;
      onProgress?.({ text: `Starting llama.cpp (${threads > 1 ? `${threads} threads` : "single thread"})`, progress: 0 });
      await wl.loadModelFromUrl(url, {
        n_ctx: cfg.contextWindow ?? DEFAULT_CTX,
        n_threads: threads,
        n_gpu_layers: 0, // T2 is the CPU tier by definition
        useCache: cfg.useCache !== false,
        progressCallback: ({ loaded, total }) =>
          onProgress?.({ text: `Downloading model${total ? ` ${Math.round((loaded / total) * 100)}%` : ""}`, progress: total ? loaded / total : 0 }),
      });
      templateKwargs = cfg.chatTemplateKwargs ?? null;
      eng.threads = typeof wl.isMultithread === "function" && wl.isMultithread() ? threads : 1;
      eng.loaded = true;
      modelName = cfg.modelId ?? url.split("/").pop();
      onProgress?.({ text: "Model ready", progress: 1 });
      return modelName;
    },

    /**
     * req: { messages, temperature?, maxTokens?, seed?, sampling?, responseFormat?, tools?, signal? }
     * -> { text, tokens, finish, elapsedMs, toolCalls? }
     */
    async chat(req, onToken) {
      if (!wl || !eng.loaded) throw new Error("Generator not initialized");
      const startedAt = now();
      if (req.signal?.aborted) return { text: "", tokens: 0, finish: "abort", elapsedMs: 0 };
      const ctl = new AbortController();
      controller = ctl;
      const onAbort = () => ctl.abort();
      req.signal?.addEventListener?.("abort", onAbort, { once: true });
      const tools = Array.isArray(req.tools) && req.tools.length ? toOpenAITools(req.tools) : null;
      let text = "";
      let chunks = 0;
      let tokens;
      let finish = null;
      const calls = createToolCallAccumulator();
      eng.streaming = true;
      try {
        const stream = await wl.createChatCompletion({
          messages: req.messages,
          stream: true,
          abortSignal: ctl.signal,
          cache_prompt: false, // each request is independent, like WebLLM's resetChat()
          ...(templateKwargs ? { chat_template_kwargs: templateKwargs } : {}),
          ...samplingFields(req),
          // A grammar and tool calls do not mix: tools win (the agent path), UI turns get the grammar.
          ...(tools ? { tools } : constraintFields(req.responseFormat)),
        });
        for await (const chunk of stream) {
          const choice = chunk.choices?.[0];
          const tc = choice?.delta?.tool_calls;
          if (Array.isArray(tc)) calls.push(tc);
          const delta = choice?.delta?.content;
          if (delta) {
            text += delta;
            chunks += 1;
            onToken?.(delta);
          }
          if (choice?.finish_reason) finish = choice.finish_reason;
          if (chunk.usage && typeof chunk.usage.completion_tokens === "number") tokens = chunk.usage.completion_tokens;
        }
      } catch (e) {
        if (!(ctl.signal.aborted || e?.name === "AbortError")) throw e;
        finish = "abort";
      } finally {
        eng.streaming = false;
        req.signal?.removeEventListener?.("abort", onAbort);
        if (controller === ctl) controller = null;
      }
      if (ctl.signal.aborted) finish = "abort";
      const out = { text, tokens: tokens ?? chunks, finish: finish === "tool_calls" ? "stop" : finish ?? "stop", elapsedMs: now() - startedAt };
      if (finish !== "abort" && calls.size) out.toolCalls = calls.finish();
      return out;
    },

    interrupt() {
      controller?.abort();
    },

    async unload() {
      controller?.abort();
      const w = wl;
      wl = null;
      eng.loaded = false;
      eng.streaming = false;
      modelName = null;
      await w?.exit?.();
    },
  };
  return eng;
}
