import * as webllm from "@mlc-ai/web-llm";
import { resolveMlcModelId } from "../models.js";
import { toPlainMessages, toolReplySchema, parseToolReply } from "./json_tools.js";

/**
 * WebGPU engine with xgrammar-backed constrained decoding (JSON schema / EBNF).
 * Tool calls (M2): only when the load config sets `webllmTools` (the phone T1 plan does), through
 * constrained JSON (json_tools.js); otherwise capabilities.tools stays false, as before.
 * `lib` is injectable for tests.
 */
export function createWebLLMEngine({ lib = webllm } = {}) {
  let engine = null;
  let extraBody = null; // e.g. { enable_thinking: false } for Qwen3 (M1 phone models)
  let toolsViaJson = false;
  const capabilities = { constrained: true, tools: false };
  return {
    name: "webllm",
    capabilities,

    async load(cfg, onProgress) {
      const modelId = resolveMlcModelId(cfg);
      extraBody = cfg.extraBody ?? null;
      toolsViaJson = cfg.webllmTools === true;
      capabilities.tools = toolsViaJson;
      engine = await lib.CreateMLCEngine(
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
      const tooled = toolsViaJson && Array.isArray(req.tools) && req.tools.length > 0;
      const stream = await engine.chat.completions.create({
        messages: tooled ? toPlainMessages(req.messages, req.tools) : req.messages,
        stream: true,
        stream_options: { include_usage: true },
        temperature: req.temperature ?? 0.3,
        top_p: 0.95,
        max_tokens: req.maxTokens ?? 400,
        ...(req.seed !== undefined ? { seed: req.seed } : {}),
        ...(req.sampling ?? {}), // e.g. frequency_penalty, repetition_penalty, top_p
        ...(tooled
          ? { response_format: { type: "json_object", schema: JSON.stringify(toolReplySchema(req.tools)) } }
          : req.responseFormat
            ? { response_format: req.responseFormat }
            : {}),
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
          // A tool turn is JSON for the loop, not text for the user: streamed after parsing.
          if (!tooled) onToken?.(delta);
        }
        if (choice?.finish_reason) finish = choice.finish_reason;
        if (chunk.usage) tokens = chunk.usage.completion_tokens;
      }
      if (tooled) {
        const r = parseToolReply(text, req.tools);
        if (r.text) onToken?.(r.text);
        const out = { text: r.text, tokens, finish, elapsedMs: performance.now() - startedAt };
        if (r.toolCalls && finish !== "abort") out.toolCalls = r.toolCalls;
        return out;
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
