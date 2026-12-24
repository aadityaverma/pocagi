import * as webllm from "@mlc-ai/web-llm";
import { resolveMlcModelId } from "../models.js";

/** WebGPU engine with xgrammar-backed constrained decoding (JSON schema / EBNF). */
export function createWebLLMEngine() {
  let engine = null;
  let extraBody = null; // e.g. { enable_thinking: false } for Qwen3 (M1 phone models)
  return {
    name: "webllm",
    capabilities: { constrained: true },

    async load(cfg, onProgress) {
      const modelId = resolveMlcModelId(cfg);
      extraBody = cfg.extraBody ?? null;
      engine = await webllm.CreateMLCEngine(
        modelId,
        { initProgressCallback: (r) => onProgress?.({ text: r.text, progress: r.progress }) },
        // A smaller window means a smaller KV cache: the worker sizes it to the device.
        cfg.contextWindow ? { context_window_size: cfg.contextWindow } : undefined,
      );
      return modelId;
    },

    async chat(req, onToken) {
      if (!engine) throw new Error("Generator not initialized");
      // Each request is independent: drop any KV state from the previous one.
      await engine.resetChat();
      const startedAt = performance.now();
      const stream = await engine.chat.completions.create({
        messages: req.messages,
        stream: true,
        stream_options: { include_usage: true },
        temperature: req.temperature ?? 0.3,
        top_p: 0.95,
        max_tokens: req.maxTokens ?? 400,
        ...(req.seed !== undefined ? { seed: req.seed } : {}),
        ...(req.sampling ?? {}), // e.g. frequency_penalty, repetition_penalty, top_p
        ...(req.responseFormat ? { response_format: req.responseFormat } : {}),
        ...(extraBody ? { extra_body: extraBody } : {}),
      });
      let text = "";
      let tokens;
      let finish = null;
      for await (const chunk of stream) {
        const choice = chunk.choices?.[0];
        const delta = choice?.delta?.content;
        if (delta) {
          text += delta;
          onToken?.(delta);
        }
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (chunk.usage) tokens = chunk.usage.completion_tokens;
      }
      return { text, tokens, finish, elapsedMs: performance.now() - startedAt };
    },

    interrupt() {
      engine?.interruptGenerate();
    },

    async unload() {
      await engine?.unload();
      engine = null;
    },
  };
}
