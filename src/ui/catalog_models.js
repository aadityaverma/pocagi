// Model catalogue for the picker: every chat model either engine can run, with a
// per-device verdict. Pure functions; the worker supplies WebLLM's prebuilt list
// and the probed device, so this runs under `node --test`.

import { WEBLLM_REQUIRED_LIMITS } from "./engines/select.js";

/** Generative UI needs room for the system prompt (up to ~2.4k tokens) plus a reply. */
export const MIN_UI_CONTEXT = 2048;

/** transformers.js (ONNX, CPU) models that exist with q4f16 weights (sizes from the hub). */
export const CPU_MODELS = [
  { id: "HuggingFaceTB/SmolLM2-135M-Instruct", family: "SmolLM", params: "135M", sizeMB: 117, ctx: 8192 },
  { id: "HuggingFaceTB/SmolLM2-360M-Instruct", family: "SmolLM", params: "360M", sizeMB: 272, ctx: 8192 },
  { id: "onnx-community/Qwen2.5-0.5B-Instruct", family: "Qwen", params: "0.5B", sizeMB: 483, ctx: 32768 },
  { id: "HuggingFaceTB/SmolLM2-1.7B-Instruct", family: "SmolLM", params: "1.7B", sizeMB: 1108, ctx: 8192, slow: true },
  { id: "onnx-community/Qwen2.5-1.5B-Instruct", family: "Qwen", params: "1.5B", sizeMB: 1221, ctx: 32768, slow: true },
];

/**
 * The bring-your-own-server entry. Not a download: the user supplies a base URL,
 * model id and (optionally) an API key (see engines/openai_compat.js). Chats leave
 * the browser, so it is always flagged `offDevice` and the UI must label it and
 * keep it opt-in (never recommended, never in a tier).
 */
export const BYO_ENTRY = {
  id: "openai-compat",
  engine: "openai",
  family: "Your server",
  label: "Your own server (OpenAI-compatible)",
  params: "",
  quant: "",
  sizeMB: 0,
  lowResource: true,
  ctx: 8192,
  slow: false,
  compatible: true,
  why: "",
  uiCapable: true,
  offDevice: true,
  byo: true,
  settings: ["baseUrl", "modelId", "apiKey", "provider", "contextWindow", "allowCloud"],
};

/**
 * Preset: LFM3-Omni (2B, LiquidAI) served by llama.cpp's llama-server on the user's own
 * computer. Still `offDevice` (chats leave the browser) but never leave the machine, so no
 * cloud opt-in. `config` is what the worker's `load` receives; the model name is the server's
 * own (`/v1/models`), `autoModel` picks it if the alias differs. Start it with
 * `llama-server -m LFM3-Omni-2B-Q4_K_M.gguf --alias lfm3-omni -c 16384 --jinja --port 8091`.
 */
export const LFM3_LOCAL_ENTRY = {
  id: "lfm3-omni-local",
  engine: "openai",
  family: "LFM3-Omni",
  label: "LFM3-Omni (this computer)",
  params: "2B",
  quant: "Q4_K_M",
  sizeMB: 0,
  lowResource: false,
  ctx: 16384,
  slow: false,
  compatible: true,
  why: "Runs in llama.cpp on your own machine; chats leave the browser but stay on this computer.",
  uiCapable: true,
  offDevice: true,
  byo: true,
  preset: true,
  localOnly: true,
  config: {
    engine: "openai",
    baseUrl: "http://127.0.0.1:8091",
    modelId: "lfm3-omni",
    autoModel: true,
    provider: "llamacpp",
    contextWindow: 16384,
    allowCloud: false,
  },
  settings: ["baseUrl", "modelId", "contextWindow"],
};

export const DEFAULT_WEBLLM_MODEL = "SmolLM2-360M-Instruct-q4f16_1-MLC";
export const DEFAULT_CPU_MODEL = "HuggingFaceTB/SmolLM2-360M-Instruct";

const FAMILIES = [
  [/^llama|^Llama|Hermes|^Meta/i, "Llama"], [/^Qwen|^qwen/i, "Qwen"], [/^Phi|^phi/i, "Phi"],
  [/^gemma/i, "Gemma"], [/^SmolLM/i, "SmolLM"], [/^Mistral|^Ministral/i, "Mistral"],
  [/^DeepSeek/i, "DeepSeek"], [/^TinyLlama/i, "TinyLlama"], [/^RedPajama/i, "RedPajama"],
  [/^stablelm/i, "StableLM"], [/^WizardMath|^OpenHermes|^NeuralHermes/i, "Hermes"],
];

export function familyOf(id) {
  for (const [re, name] of FAMILIES) if (re.test(id)) return name;
  return id.split(/[-_]/)[0];
}

export function paramsOf(id) {
  const m = id.match(/(?:^|[-_])(\d+(?:\.\d+)?)([BM])(?=[-_]|$)/i);
  return m ? `${m[1]}${m[2].toUpperCase()}` : "";
}

/** Normalise WebLLM's prebuilt list: chat models only (no embedding / vision). */
export function webllmEntries(modelList) {
  return modelList
    .filter((m) => m.model_type === undefined || m.model_type === null || m.model_type === 0 || m.model_type === "llm")
    .map((m) => ({
      id: m.model_id,
      engine: "webllm",
      family: familyOf(m.model_id),
      params: paramsOf(m.model_id),
      quant: (m.model_id.match(/-(q\d+f\d+(?:_\d)?)-/) || [])[1] ?? "",
      sizeMB: Math.round(m.vram_required_MB ?? 0),
      lowResource: !!m.low_resource_required,
      needsF16: (m.required_features ?? []).includes("shader-f16"),
      bufferBytes: m.buffer_size_required_bytes ?? 0,
      ctx: m.overrides?.context_window_size ?? 4096,
    }));
}

/** Does `entry` run on `device`, and is it usable for generative UI? */
export function verdict(entry, device) {
  const why = [];
  if (entry.engine === "webllm") {
    if (!device.webgpu) why.push("no WebGPU in this browser");
    else {
      if (entry.needsF16 && !device.f16) why.push("GPU lacks shader-f16");
      for (const [k, need] of Object.entries(WEBLLM_REQUIRED_LIMITS)) {
        if (typeof device[k] === "number" && device[k] < need) why.push(`GPU allows ${k}=${device[k]}, needs ${need}`);
      }
      if (entry.bufferBytes && typeof device.maxBufferSize === "number" && entry.bufferBytes > device.maxBufferSize) {
        why.push("model buffers exceed this GPU's max buffer size");
      }
    }
  }
  return { compatible: why.length === 0, why: why.join("; "), uiCapable: entry.ctx >= MIN_UI_CONTEXT };
}

/** The full catalogue the picker renders: WebLLM + CPU models, each with a verdict. */
export function buildCatalog(modelList, device) {
  const entries = [
    ...webllmEntries(modelList),
    ...CPU_MODELS.map((m) => ({ ...m, engine: "transformers", quant: "q4f16", lowResource: true, needsF16: false, bufferBytes: 0 })),
  ];
  const models = entries.map((e) => {
    const v = verdict(e, device);
    const label = `${e.id.replace(/^.*\//, "").replace(/-MLC$/, "")}${e.engine === "transformers" ? " (CPU)" : ""}`;
    return { id: e.id, engine: e.engine, family: e.family, label, params: e.params, quant: e.quant, sizeMB: e.sizeMB, lowResource: e.lowResource, ctx: e.ctx, slow: !!e.slow, ...v };
  });
  const gpuOk = models.some((m) => m.engine === "webllm" && m.compatible);
  const catalog = {
    device: { ...device, recommendedEngine: gpuOk ? "webllm" : "transformers", recommendedModel: gpuOk ? DEFAULT_WEBLLM_MODEL : DEFAULT_CPU_MODEL },
    models: [...models, { ...LFM3_LOCAL_ENTRY, config: { ...LFM3_LOCAL_ENTRY.config } }, { ...BYO_ENTRY }],
  };
  return { ...catalog, tiers: tiers(catalog, device) };
}

/**
 * Memory (MB) a model may use on this device, from what the browser reports:
 * half of `deviceMemoryGB` (Chrome caps it at 8), and 80% of the largest GPU
 * buffer. WebGPU exposes no VRAM total, so this is a conservative estimate; with
 * neither figure we assume 2 GB.
 */
export function vramBudgetMB(device) {
  const caps = [];
  if (typeof device.deviceMemoryGB === "number" && device.deviceMemoryGB > 0) caps.push(device.deviceMemoryGB * 500);
  if (typeof device.maxBufferSize === "number" && device.maxBufferSize > 0) caps.push(Math.min(4000, (device.maxBufferSize / 1e6) * 0.8));
  return caps.length ? Math.round(Math.min(...caps)) : 2000;
}

const NOT_GENERAL = /Coder|Math|Base|Reasoning|RedPajama|Hermes|Embed/i;

function pickTier(models, device, [lo, hi], label) {
  const inRange = models.filter((m) => {
    if (m.engine !== "webllm" || NOT_GENERAL.test(m.id)) return false;
    const b = /^(\d+(?:\.\d+)?)B$/.exec(m.params);
    return b && +b[1] >= lo && +b[1] <= hi;
  });
  const compatible = inRange.filter((m) => m.compatible);
  if (!inRange.length) return { id: null, reason: `no ${label} model in this catalogue` };
  if (!compatible.length) return { id: null, reason: inRange[0].why || "not supported on this device" };
  const budget = vramBudgetMB(device);
  const fits = compatible.filter((m) => !m.sizeMB || m.sizeMB <= budget);
  if (!fits.length) {
    const least = Math.min(...compatible.map((m) => m.sizeMB));
    return { id: null, reason: `needs about ${least} MB of GPU memory; this device has about ${budget} MB to spare` };
  }
  // Instruction-tuned, q4f16 (smaller and faster), enough context for generative UI, then smallest.
  const rank = (m) => (m.ctx >= MIN_UI_CONTEXT ? 0 : 8) + (/Instruct/i.test(m.id) ? 0 : 4) + (/q4f16/.test(m.id) ? 0 : 2);
  const best = [...fits].sort((a, b) => rank(a) - rank(b) || a.sizeMB - b.sizeMB)[0];
  return { id: best.id, engine: "webllm", label: best.label, sizeMB: best.sizeMB, why: "" };
}

/**
 * Three presets the picker leads with. Each is {id, engine, label, sizeMB, why}
 * or, when it can't be offered here, {id: null, reason}. `catalog` is the
 * buildCatalog output (models already carry verdicts); `device` the probe.
 */
export function tiers(catalog, device = catalog.device ?? {}) {
  const models = catalog.models;
  const smol = models.find((m) => m.id === DEFAULT_WEBLLM_MODEL);
  let instant;
  if (smol?.compatible) instant = { id: smol.id, engine: "webllm", label: smol.label, sizeMB: smol.sizeMB, why: "" };
  else {
    const cpu = models.find((m) => m.id === DEFAULT_CPU_MODEL);
    instant = cpu ? { id: cpu.id, engine: "transformers", label: cpu.label, sizeMB: cpu.sizeMB, why: "" } : { id: null, reason: smol?.why || "unavailable" };
  }
  const balanced = pickTier(models, device, [1.5, 1.7], "1.5B");
  const smart = pickTier(models, device, [3, 4], "3-4B");
  const wrap = (t, blurb) => (t.id ? { ...t, why: blurb } : t);
  return {
    instant: instant.id ? { ...instant, why: "Loads in seconds; good for short answers and simple UI." } : instant,
    balanced: wrap(balanced, "Noticeably better answers and UI; a larger one-time download."),
    smart: wrap(smart, "Best quality this device can run; large download, slower first load."),
  };
}

/** When a chosen WebLLM model can't start, the CPU model to fall back to. */
export function cpuEquivalent(id) {
  const m = String(id).match(/SmolLM2-(135M|360M|1\.7B)/i) || String(id).match(/Qwen2\.5-(0\.5B|1\.5B)/i);
  if (!m) return DEFAULT_CPU_MODEL;
  const hit = CPU_MODELS.find((c) => c.id.includes(m[0]));
  return hit ? hit.id : DEFAULT_CPU_MODEL;
}
