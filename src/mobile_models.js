// M1 phone models: the shortlist, and where each one runs on this device.
//
// Sizes are bytes as the Hugging Face API tree reported them on 2026-12-25; VRAM is WebLLM
// 0.2.89's prebuilt `vram_required_MB` (at its 4k context). Sources are in
// pocagi-wt/mobile-models-plan.md, "Model shortlist".
//
// Two first-class models (Aditya, 2026-12-25: "both should work"):
//  - LFM2.5-350M, the default: fits T1 and T2 on every device class.
//  - Qwen3-0.6B, Apache-2.0: T2 everywhere; T1 only where the GPU budget covers its ~1.4 GB VRAM
//    (so not iPhones). Thinking mode is always off.
// The defaults are provisional: the device runs decide whether they stay.

export const LICENCES = {
  "lfm-open-1.0": {
    id: "lfm-open-1.0",
    name: "LFM Open License v1.0",
    note: "Not Apache: commercial use is limited for companies above US$10M annual revenue (see the licence).",
    url: "https://huggingface.co/LiquidAI/LFM2.5-350M/blob/main/LICENSE",
  },
  "apache-2.0": { id: "apache-2.0", name: "Apache-2.0", note: "Permissive, commercial use allowed.", url: "https://www.apache.org/licenses/LICENSE-2.0" },
};

export const DEFAULT_MODEL_ID = "lfm2.5-350m";

/** In preference order. `noThinking`: the model has a thinking mode, and pocagi turns it off. */
export const PHONE_MODELS = [
  {
    id: "lfm2.5-350m",
    label: "LFM2.5 350M",
    licence: "lfm-open-1.0",
    card: "https://huggingface.co/LiquidAI/LFM2.5-350M",
    mlc: { f16: "LFM2.5-350M-q4f16_1-MLC", f32: "LFM2.5-350M-q4f32_1-MLC", bytes: 204317488, vramMB: { f16: 532.3, f32: 631.59 } },
    gguf: { repo: "LiquidAI/LFM2.5-350M-GGUF", file: "LFM2.5-350M-Q4_K_M.gguf", bytes: 229312224 },
  },
  {
    id: "qwen3-0.6b",
    label: "Qwen3 0.6B",
    licence: "apache-2.0",
    card: "https://huggingface.co/Qwen/Qwen3-0.6B",
    noThinking: true,
    mlc: { f16: "Qwen3-0.6B-q4f16_1-MLC", f32: "Qwen3-0.6B-q4f32_1-MLC", bytes: 351517143, vramMB: { f16: 1403.34, f32: 1924.98 } },
    gguf: { repo: "unsloth/Qwen3-0.6B-GGUF", file: "Qwen3-0.6B-Q4_K_M.gguf", bytes: 396705472 },
  },
  {
    id: "smollm2-360m",
    label: "SmolLM2 360M",
    licence: "apache-2.0",
    card: "https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct",
    mlc: { f16: "SmolLM2-360M-Instruct-q4f16_1-MLC", f32: "SmolLM2-360M-Instruct-q4f32_1-MLC", bytes: 207242960, vramMB: { f16: 376.06, f32: 579.61 } },
    gguf: { repo: "bartowski/SmolLM2-360M-Instruct-GGUF", file: "SmolLM2-360M-Instruct-Q4_K_M.gguf", bytes: 270590880 },
  },
];

export const ggufUrl = (g) => `https://huggingface.co/${g.repo}/resolve/main/${g.file}`;
const MB = 1e6;
const mbText = (bytes) => `${Math.round(bytes / MB)} MB`;
export const modelById = (id, models = PHONE_MODELS) => models.find((m) => m.id === id) ?? null;

/** Load config for the T2 (wllama) build of a model. */
function t2Build(m, choice) {
  return {
    engine: "wllama",
    ggufUrl: ggufUrl(m.gguf),
    bytes: m.gguf.bytes,
    threads: choice.threads,
    contextWindow: 2048,
    ...(m.noThinking ? { chatTemplateKwargs: { enable_thinking: false } } : {}),
  };
}

/** Why the T1 build does not fit, or null when it does. */
function t1Miss(m, choice, variant) {
  if (!m.mlc) return "has no WebGPU (MLC) build";
  const capBytes = choice.capMB == null ? Infinity : choice.capMB * MB;
  if (m.mlc.bytes > capBytes) return `its GPU download (${mbText(m.mlc.bytes)}) is over this device's ${choice.capMB} MB cap`;
  const vram = m.mlc.vramMB[variant];
  if (choice.gpuBudgetMB != null && vram > choice.gpuBudgetMB) {
    return `it needs ~${Math.round(vram)} MB of GPU memory and this device's budget is ~${Math.round(choice.gpuBudgetMB)} MB`;
  }
  return null;
}

/**
 * Where one model runs on this device (from device_tier.chooseTier), and why.
 * @returns {{id, label, licence, fits: boolean, tier: "T1"|"T2"|null, reason: string, build?: object}}
 */
export function fitModel(m, choice) {
  const head = { id: m.id, label: m.label, licence: LICENCES[m.licence], noThinking: m.noThinking === true };
  if (choice.tier === "T3") return { ...head, fits: false, tier: null, reason: `this device uses a nearby device (T3): ${choice.reason}` };
  const capBytes = choice.capMB == null ? Infinity : choice.capMB * MB;
  const t2 = m.gguf && m.gguf.bytes <= capBytes ? t2Build(m, choice) : null;
  if (choice.tier === "T1") {
    const variant = choice.f16 ? "f16" : "f32";
    const miss = t1Miss(m, choice, variant);
    if (!miss) {
      const build = {
        engine: "webllm",
        mlcModelId: m.mlc[variant],
        bytes: m.mlc.bytes,
        vramMB: m.mlc.vramMB[variant],
        contextWindow: 1024,
        ...(m.noThinking ? { extraBody: { enable_thinking: false } } : {}),
        // If the GPU load runs out of memory or loses the device, the worker steps down to this.
        ...(t2 ? { tierFallback: t2 } : {}),
      };
      const why = choice.gpuBudgetMB == null ? "runs on the GPU" : `runs on the GPU (needs ~${Math.round(build.vramMB)} MB of a ~${Math.round(choice.gpuBudgetMB)} MB budget)`;
      return { ...head, fits: true, tier: "T1", reason: why, build };
    }
    if (t2) return { ...head, fits: true, tier: "T2", reason: `runs on the CPU (T2): ${miss}`, build: t2 };
    return { ...head, fits: false, tier: null, reason: `does not fit: ${miss}, and its CPU download is over the cap` };
  }
  // The device is on T2.
  if (t2) return { ...head, fits: true, tier: "T2", reason: `runs on the CPU (T2): ${choice.reason}`, build: t2 };
  return { ...head, fits: false, tier: null, reason: m.gguf ? `its download (${mbText(m.gguf.bytes)}) is over this device's ${choice.capMB} MB cap` : "has no GGUF build" };
}

/** Picker data: every shortlisted model with where it runs here, why, and its licence. */
export function modelOptions(choice, models = PHONE_MODELS) {
  return models.map((m) => fitModel(m, choice));
}

/**
 * The model to load: the user's pick when it fits this device, else the default, else the first
 * that fits. Returns null on T3 or when nothing fits.
 * @param {{preferred?: string|null}} [o]
 */
export function defaultModelFor(choice, { preferred = null, models = PHONE_MODELS } = {}) {
  const order = [preferred, DEFAULT_MODEL_ID, ...models.map((m) => m.id)].filter(Boolean);
  for (const id of order) {
    const m = modelById(id, models);
    if (!m) continue;
    const fit = fitModel(m, choice);
    if (fit.fits) return { ...fit, chosenBy: id === preferred ? "you" : id === DEFAULT_MODEL_ID ? "default" : "fallback" };
  }
  return null;
}
