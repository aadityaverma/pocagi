// LFM3-Omni in the browser as a harness/agent Engine (see src/ui/engine.js), over the page bridge
// (globalThis.pocagiLfm3, bridge.js). It can call tools: chat() with `tools` returns toolCalls in the
// shape the agent loop expects. No constrained decoding.

const finishOf = (stop) => (stop === "length" ? "length" : "stop");

/** @param {{bridge?: () => any, model?: string, base?: string}} [o] */
export function createLfm3Engine({ bridge = () => globalThis.pocagiLfm3, model, base } = {}) {
  const b = () => {
    const x = bridge();
    if (!x) throw new Error("The LFM3-Omni engine is not on this page.");
    return x;
  };
  return {
    name: "lfm3-webgpu",
    capabilities: { constrained: false, tools: true },

    async load(cfg = {}, onProgress) {
      const m = cfg.modelId ?? model;
      await b().load({
        ...(m ? { model: m } : {}),
        ...((cfg.baseUrl ?? base) ? { base: cfg.baseUrl ?? base } : {}),
        onProgress: (p) => onProgress?.({ text: `Downloading ${p.file}`, progress: p.total ? p.loaded / p.total : 0 }),
      });
      return m ?? "lfm3-omni";
    },

    async chat(req, onToken) {
      if (req.signal?.aborted) return { text: "", tokens: 0, finish: "abort", elapsedMs: 0 };
      const x = b();
      const onAbort = () => x.abort();
      req.signal?.addEventListener?.("abort", onAbort, { once: true });
      const startedAt = performance.now();
      try {
        const r = await x.generate(req.messages, {
          maxTokens: req.maxTokens ?? 512,
          onToken,
          ...(Array.isArray(req.tools) && req.tools.length ? { tools: req.tools } : {}),
        });
        const out = { text: r.text ?? "", tokens: r.tokens, finish: finishOf(r.stop), elapsedMs: performance.now() - startedAt };
        if (Array.isArray(r.toolCalls) && r.toolCalls.length) out.toolCalls = r.toolCalls;
        return out;
      } catch (e) {
        if (req.signal?.aborted || /aborted/i.test(String(e?.message))) {
          return { text: "", tokens: 0, finish: "abort", elapsedMs: performance.now() - startedAt };
        }
        throw e;
      } finally {
        req.signal?.removeEventListener?.("abort", onAbort);
      }
    },

    interrupt() {
      bridge()?.abort();
    },

    async unload() {
      bridge()?.unload();
    },
  };
}
