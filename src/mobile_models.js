// M1 phone model shortlist and the per-tier defaults. Sizes are bytes as the Hugging Face API
// tree reported them on 2026-12-25 (sources in pocagi-wt/mobile-models-plan.md, "Model
// shortlist"); VRAM is WebLLM 0.2.89's prebuilt `vram_required_MB` (at its 4k context).
// The defaults are provisional: the plan picks the final ones from the device runs.

/** In preference order per tier. `ggufUrl` is resolved from repo + file. */
export const PHONE_MODELS = [
  {
    id: "lfm2.5-350m",
    label: "LFM2.5 350M",
    licence: "LFM Open License v1.0",
    mlc: { f16: "LFM2.5-350M-q4f16_1-MLC", f32: "LFM2.5-350M-q4f32_1-MLC", bytes: 204317488, vramMB: { f16: 532.3, f32: 631.59 } },
    gguf: { repo: "LiquidAI/LFM2.5-350M-GGUF", file: "LFM2.5-350M-Q4_K_M.gguf", bytes: 229312224 },
  },
  {
    id: "qwen3-0.6b",
    label: "Qwen3 0.6B",
    licence: "Apache-2.0",
    mlc: { f16: "Qwen3-0.6B-q4f16_1-MLC", f32: "Qwen3-0.6B-q4f32_1-MLC", bytes: 351517143, vramMB: { f16: 1403.34, f32: 1924.98 } },
    gguf: { repo: "unsloth/Qwen3-0.6B-GGUF", file: "Qwen3-0.6B-Q4_K_M.gguf", bytes: 396705472 },
  },
  {
    id: "smollm2-360m",
    label: "SmolLM2 360M",
    licence: "Apache-2.0",
    mlc: { f16: "SmolLM2-360M-Instruct-q4f16_1-MLC", f32: "SmolLM2-360M-Instruct-q4f32_1-MLC", bytes: 207242960, vramMB: { f16: 376.06, f32: 579.61 } },
    gguf: { repo: "bartowski/SmolLM2-360M-Instruct-GGUF", file: "SmolLM2-360M-Instruct-Q4_K_M.gguf", bytes: 270590880 },
  },
];

export const ggufUrl = (g) => `https://huggingface.co/${g.repo}/resolve/main/${g.file}`;
const MB = 1e6;

/**
 * The default model for a tier choice (from device_tier.chooseTier): the first shortlisted model
 * whose download fits the cap. T1 needs the f32 build where the GPU has no shader-f16. Returns
 * null for T3 (nothing runs on the phone) or when nothing fits.
 */
export function defaultModelFor(choice, models = PHONE_MODELS) {
  if (choice.tier === "T3") return null;
  const cap = choice.capMB == null ? Infinity : choice.capMB * MB;
  for (const m of models) {
    if (choice.tier === "T1" && m.mlc && m.mlc.bytes <= cap) {
      const variant = choice.f16 ? "f16" : "f32";
      return { model: m.id, engine: "webllm", mlcModelId: m.mlc[variant], bytes: m.mlc.bytes, vramMB: m.mlc.vramMB[variant], contextWindow: 1024 };
    }
    if (choice.tier === "T2" && m.gguf && m.gguf.bytes <= cap) {
      return { model: m.id, engine: "wllama", ggufUrl: ggufUrl(m.gguf), bytes: m.gguf.bytes, threads: choice.threads, contextWindow: 2048 };
    }
  }
  return null;
}
