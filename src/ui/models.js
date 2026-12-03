// Maps the model id the Rust side already sends (a Hugging Face ONNX id plus a
// dtype) onto the id an engine needs. Kept apart so adding a model is one line
// and the mapping is testable without a browser.

const MLC_BASE = {
  "HuggingFaceTB/SmolLM2-135M-Instruct": "SmolLM2-135M-Instruct",
  "HuggingFaceTB/SmolLM2-360M-Instruct": "SmolLM2-360M-Instruct",
  "HuggingFaceTB/SmolLM2-1.7B-Instruct": "SmolLM2-1.7B-Instruct",
};

const MLC_QUANT = { q4f16: "q4f16_1", q4: "q4f32_1", fp16: "q0f16", fp32: "q0f32" };

export const DEFAULT_MLC_MODEL = "SmolLM2-360M-Instruct-q4f16_1-MLC";

export function resolveMlcModelId(cfg = {}) {
  if (cfg.mlcModelId) return cfg.mlcModelId;
  if (typeof cfg.modelId === "string" && cfg.modelId.endsWith("-MLC")) return cfg.modelId;
  const base = MLC_BASE[cfg.modelId];
  const quant = MLC_QUANT[cfg.dtype ?? "q4f16"];
  return base && quant ? `${base}-${quant}-MLC` : DEFAULT_MLC_MODEL;
}
