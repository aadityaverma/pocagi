import {
  pipeline,
  TextStreamer,
  InterruptableStoppingCriteria,
  env,
} from "@huggingface/transformers";
import { buildPipelineOptions, buildGenerateOptions, cpuRuntimePaths } from "../../pipeline_options.js";

/**
 * ONNX/wasm engine (the previous backend). No constrained decoding: it ignores
 * responseFormat, so the prompt and the deterministic layer do all the work.
 * Kept so the harness is demonstrably engine-agnostic and as a fallback where
 * WebGPU is unavailable.
 */
export function createTransformersEngine() {
  let generator = null;
  let cfg = {};
  const stopping = new InterruptableStoppingCriteria();
  return {
    name: "transformers",
    capabilities: { constrained: false },

    async load(config, onProgress) {
      cfg = config;
      env.allowLocalModels = false;
      env.useBrowserCache = true;
      env.backends.onnx.wasm.wasmPaths = cpuRuntimePaths(self.location.href);
      let last = null;
      generator = await pipeline("text-generation", cfg.modelId, {
        ...buildPipelineOptions(cfg),
        progress_callback: (r) => {
          const text = r.status === "progress" ? `Downloading ${r.file}: ${Math.round(r.progress)}%` : r.status;
          if (text === last) return;
          last = text;
          onProgress?.({ text, progress: r.progress / 100 || 0 });
        },
      });
      return cfg.modelId;
    },

    async chat(req, onToken) {
      if (!generator) throw new Error("Generator not initialized");
      let tokens = 0;
      const streamer = new TextStreamer(generator.tokenizer, {
        skip_prompt: true,
        skip_special_tokens: true,
        callback_function: (t) => {
          tokens += 1;
          onToken?.(t);
        },
      });
      stopping.reset();
      const startedAt = performance.now();
      const out = await generator(req.messages, {
        ...buildGenerateOptions({ ...cfg, maxNewTokens: req.maxTokens ?? cfg.maxNewTokens }),
        streamer,
        stopping_criteria: stopping,
      });
      const last = out?.[0]?.generated_text;
      const text = Array.isArray(last) ? (last[last.length - 1]?.content ?? "") : String(last ?? "");
      return { text, tokens, finish: null, elapsedMs: performance.now() - startedAt };
    },

    interrupt() {
      stopping.interrupt();
    },

    async unload() {
      generator = null;
    },
  };
}
