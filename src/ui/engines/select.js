// Which engine can actually run on this device?
//
// WebLLM's compiled model library asks the GPU for a fixed set of limits when it
// creates its device. On a GPU that allows less, init fails with e.g.
//   "requested maxStorageBuffersPerShaderStage exceeds limit. requested=10, limit=9"
// (seen in a real browser; the Apple GPU used in development allows more, so it
// never showed up there). Check the adapter BEFORE downloading ~260 MB of
// weights, and fall back to the transformers.js (ONNX/WASM, CPU) engine, which
// runs anywhere -- slower, and without constrained decoding, but working.

/** Limits SmolLM2-360M's WebLLM build requires (from the failure above). */
export const WEBLLM_REQUIRED_LIMITS = { maxStorageBuffersPerShaderStage: 10 };

/**
 * @param {{requested?: string, hasWebGPU: boolean, limits?: Record<string, number>}} env
 * @returns {{engine: "webllm"|"transformers"|"openai"|"wllama", reason: string}}
 */
export function chooseEngine({ requested, hasWebGPU, limits }) {
  // A server you point at: no GPU involved, so nothing to check.
  if (requested === "openai") return { engine: "openai", reason: "requested" };
  if (requested === "transformers") return { engine: "transformers", reason: "requested" };
  // T2 (M1): llama.cpp WASM. Only when asked for; desktop never gets it by default.
  if (requested === "wllama") return { engine: "wllama", reason: "requested" };
  if (!hasWebGPU || !limits) return { engine: "transformers", reason: "no WebGPU adapter" };
  for (const [name, need] of Object.entries(WEBLLM_REQUIRED_LIMITS)) {
    const have = limits[name];
    if (typeof have === "number" && have < need) {
      return { engine: "transformers", reason: `GPU allows ${name}=${have}, WebLLM needs ${need}` };
    }
  }
  return { engine: "webllm", reason: "GPU meets WebLLM's limits" };
}

/** True for WebLLM init errors that mean "this GPU can't run it", so a CPU fallback makes sense. */
export function isGpuCapabilityError(err) {
  const msg = String(err?.message ?? err);
  return /exceeds limit|requested=\d+, limit=\d+|WebGPU|navigator\.gpu|requestAdapter|GPUAdapter|shader-f16|Cannot initialize runtime/i.test(msg);
}

/** Read the adapter limits we care about (works in a worker in Chromium). */
export async function probeWebGPU() {
  try {
    const gpu = globalThis.navigator?.gpu;
    if (!gpu) return { hasWebGPU: false };
    const adapter = await gpu.requestAdapter();
    if (!adapter) return { hasWebGPU: false };
    const limits = {};
    for (const k of Object.keys(WEBLLM_REQUIRED_LIMITS)) limits[k] = adapter.limits[k];
    return {
      hasWebGPU: true,
      limits,
      f16: adapter.features.has("shader-f16"),
      maxBufferSize: adapter.limits.maxBufferSize,
    };
  } catch {
    return { hasWebGPU: false };
  }
}
