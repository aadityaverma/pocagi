// Worker: owns the engine. The engine is chosen by config (`engine`: "webllm"
// | "transformers"), so the model, the prompt and the deterministic layers live
// in src/ui/ and know nothing about which runtime executes them.
import { createWebLLMEngine } from "./ui/engines/webllm.js";
import { prepareUiRequest, warmUp } from "./ui/harness.js";
import { assertEngine } from "./ui/engine.js";
import { chooseEngine, isGpuCapabilityError, probeWebGPU } from "./ui/engines/select.js";

let engine = null;
let currentConfig = {};
let lastProgressText = null;

// A cold load emits thousands of progress events; each one crossing the worker
// boundary invokes a wasm-bindgen closure and requests a repaint. Forward only
// when the visible text would change.
function postProgress({ text, progress }) {
  if (text === lastProgressText) return;
  lastProgressText = text;
  self.postMessage({ type: "progress", data: { text, progress: progress || 0 } });
}

async function createEngine(name) {
  if (name === "transformers") {
    const { createTransformersEngine } = await import("./ui/engines/transformers.js");
    return assertEngine(createTransformersEngine());
  }
  return assertEngine(createWebLLMEngine());
}

console.log("Worker started.");

self.onmessage = async (event) => {
  const { type, data } = event.data;

  try {
    if (type === "init") {
      // Settings arrive as JSON from the Rust side; the older shape passed a
      // bare modelId, so accept both rather than break an in-flight caller.
      const cfg = typeof data.config === "string" ? JSON.parse(data.config) : data;
      currentConfig = cfg;
      lastProgressText = null;
      if (engine) await engine.unload();
      // Pick the engine this device can actually run, before any download.
      const choice = chooseEngine({ requested: cfg.engine, ...(await probeWebGPU()) });
      console.log(`Engine: ${choice.engine} (${choice.reason})`);
      if (choice.engine === "transformers" && choice.reason !== "requested") {
        postProgress({ text: `Using the compatible CPU engine (${choice.reason})`, progress: 0 });
      }
      engine = await createEngine(choice.engine);
      console.log(`Initializing ${engine.name} engine: ${cfg.modelId} (${cfg.dtype ?? "q4f16"})`);
      let loaded;
      try {
        loaded = await engine.load(cfg, postProgress);
      } catch (e) {
        // A limit the probe did not cover can still fail at device creation.
        if (engine.name !== "webllm" || !isGpuCapabilityError(e)) throw e;
        console.warn("WebLLM cannot run on this GPU; falling back to the CPU engine.", e);
        postProgress({ text: "This GPU can't run WebLLM; switching to the compatible CPU engine", progress: 0 });
        try {
          await engine.unload();
        } catch {
          /* engine never finished starting */
        }
        engine = await createEngine("transformers");
        loaded = await engine.load(cfg, postProgress);
      }
      console.log(`Model initialized: ${loaded} on ${engine.name}`);
      // Compile the output grammar now so the first message is not a 10 s wait.
      postProgress({ text: "Compiling output grammar", progress: 0.99 });
      try {
        await warmUp(engine, { profile: cfg.profile });
      } catch (e) {
        console.warn("Grammar warm-up failed; the first request will compile instead.", e);
      }
      self.postMessage({ type: "ready" });
    } else if (type === "generate") {
      if (!engine) throw new Error("Generator not initialized");
      const { messages, options = {} } = data;

      let request;
      if (options.ui === "json") {
        // Prompt + constraint come from the harness; messages are user/assistant only.
        ({ request } = prepareUiRequest(engine, messages, {
          constraint: options.constrain === false ? "none" : "schema",
          temperature: options.temperature,
          maxTokens: options.maxTokens,
          seed: options.seed,
          sampling: options.sampling, // undefined -> harness default
          profile: options.profile, // "core" | "full"; undefined -> harness default
          route: options.route, // undefined -> harness default (on)
          focus: options.focus, // undefined -> harness default (on)
        }));
      } else {
        // Plain chat and the 7-tag DSL: greedy, messages untouched.
        request = {
          messages,
          temperature: options.temperature ?? 0,
          maxTokens: options.maxTokens ?? currentConfig.maxNewTokens ?? 110,
        };
      }

      let tokenCount = 0;
      const res = await engine.chat(request, (token) => {
        tokenCount += 1;
        self.postMessage({ type: "token", data: token });
      });
      // elapsedMs and tokens let the runtime derive a tokens/second figure.
      self.postMessage({
        type: "finished",
        data: { elapsedMs: res.elapsedMs, tokens: res.tokens ?? tokenCount },
      });
    } else if (type === "interrupt") {
      // Ends the running generation, which then reports "finished" normally.
      engine?.interrupt();
    } else if (type === "unload") {
      if (engine) await engine.unload();
      engine = null;
      self.postMessage({ type: "unloaded" });
    }
  } catch (error) {
    console.error("Worker error:", error);
    // ONNX Runtime aborts by throwing a bare number, for which `.message` is
    // undefined. Say what kind of thing was thrown and during which phase.
    let errorMsg;
    if (error instanceof Error) {
      errorMsg = `${error.name}: ${error.message}`;
    } else if (typeof error === "number") {
      errorMsg =
        `ONNX runtime aborted with code ${error} during "${type}". ` +
        `This is usually memory pressure or a second threaded ORT instance in the same browser.`;
    } else {
      errorMsg = `${typeof error}: ${String(error)}`;
    }
    self.postMessage({ type: "error", data: errorMsg });
  }
};
