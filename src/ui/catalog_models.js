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
  return {
    device: { ...device, recommendedEngine: gpuOk ? "webllm" : "transformers", recommendedModel: gpuOk ? DEFAULT_WEBLLM_MODEL : DEFAULT_CPU_MODEL },
    models,
  };
}

/** When a chosen WebLLM model can't start, the CPU model to fall back to. */
export function cpuEquivalent(id) {
  const m = String(id).match(/SmolLM2-(135M|360M|1\.7B)/i) || String(id).match(/Qwen2\.5-(0\.5B|1\.5B)/i);
  if (!m) return DEFAULT_CPU_MODEL;
  const hit = CPU_MODELS.find((c) => c.id.includes(m[0]));
  return hit ? hit.id : DEFAULT_CPU_MODEL;
}
