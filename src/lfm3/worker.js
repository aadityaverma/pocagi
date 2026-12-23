// Web worker: LFM3-Omni-2B text chat on WebGPU (onnxruntime-web 1.31, decoder_q4f16).
// Messages in:  {type:"load", base?, wasmBase?}  {type:"generate", id, messages, maxTokens?}  {type:"abort"}  {type:"unload"}
// Messages out: {type:"progress", loaded, total, file}  {type:"ready", cached, loadMs}  {type:"error", id?, message}
//               {type:"token", id, text}  {type:"done", id, text, stop, promptTokens, tokens, prefillMs, decodeMs}
import * as ort from "ort-b4/webgpu";
import { createEngine, cacheLayout } from "./engine.js";
import { createText } from "./text.js";
import { MODELS, DEFAULT_MODEL, totalBytes, fetchFile, isCached } from "./files.js";

let engine = null;
let text = null;
let session = null;
let abort = null;
let busy = false;
const profile = new Map();

const post = (m) => self.postMessage(m);
const decoder = new TextDecoder();
const json = (bytes) => JSON.parse(decoder.decode(bytes));

let maxContext = 0;

async function load({ base, wasmBase, debug = false, model = DEFAULT_MODEL }) {
  const spec = MODELS[model];
  if (!spec) throw new Error(`Unknown model ${model}`);
  if (!("gpu" in navigator)) throw new Error("This browser has no WebGPU.");
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error("WebGPU is present but no GPU adapter is available.");
  const t0 = performance.now();
  const cached = await isCached({ base, files: spec.files });
  const TOTAL = totalBytes(spec.files);
  const got = new Map();
  const done = new Map();
  let loaded = 0;
  for (const file of spec.files) {
    const bytes = await fetchFile(file, {
      base,
      onBytes: (n) => {
        loaded += n - (done.get(file.path) ?? 0);
        done.set(file.path, n);
        post({ type: "progress", loaded, total: TOTAL, file: file.path });
      },
    });
    got.set(file.path, bytes);
  }
  const config = json(got.get("config.json"));
  const gen = json(got.get("generation_config.json"));
  text = createText({
    tokenizerJson: json(got.get("tokenizer.json")),
    tokenizerConfig: json(got.get("tokenizer_config.json")),
    chatTemplate: decoder.decode(got.get("chat_template.jinja")),
  });
  if (wasmBase) ort.env.wasm.wasmPaths = wasmBase;
  // Shape ops run on the CPU (ORT places them there on purpose); give them the cores.
  ort.env.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 4);
  if (debug === true) ort.env.logLevel = "verbose";
  if (debug === "profile") {
    // Per-kernel GPU timings, summed by kernel type; reported with each "done" message.
    ort.env.webgpu.profiling = { mode: "default", ondata: (d) => {
      const k = d.kernelType; const ms = Number(d.endTime - d.startTime) / 1e6;
      const e = profile.get(k) ?? { n: 0, ms: 0 }; e.n++; e.ms += ms; profile.set(k, e);
    } };
  }
  const layout = cacheLayout(config);
  const gpuOut = {};
  for (const n of layout.conv) gpuOut[`present_conv.${n}`] = "gpu-buffer";
  for (const n of layout.attn) { gpuOut[`present.${n}.key`] = "gpu-buffer"; gpuOut[`present.${n}.value`] = "gpu-buffer"; }
  gpuOut.hidden_states = "gpu-buffer";
  gpuOut.logits = "cpu";
  session = await ort.InferenceSession.create(got.get(spec.decoder), {
    executionProviders: ["webgpu"],
    externalData: [{ path: spec.data, data: got.get(`onnx/${spec.data}`) }],
    graphOptimizationLevel: "all",
    preferredOutputLocation: gpuOut,
    ...(debug ? { logSeverityLevel: 0, logVerbosityLevel: 0 } : {}),
  });
  got.clear(); // the weights now live on the GPU
  const eosIds = [].concat(gen.eos_token_id ?? []);
  engine = createEngine({ session, Tensor: ort.Tensor, layout, eosIds });
  maxContext = spec.maxContext;
  post({ type: "ready", cached, model, loadMs: Math.round(performance.now() - t0) });
}

async function generate({ id, messages, maxTokens = 512 }) {
  if (!engine) throw new Error("No model loaded.");
  if (busy) throw new Error("Already generating.");
  busy = true;
  profile.clear();
  abort = new AbortController();
  try {
    const promptIds = text.encode(text.prompt(messages));
    if (promptIds.length + maxTokens > maxContext) throw new Error(`Prompt plus reply (${promptIds.length} + ${maxTokens} tokens) is over this model's ${maxContext}-token context.`);
    const stream = text.streamer();
    let out = "";
    const r = await engine.generate(promptIds, {
      maxTokens,
      signal: abort.signal,
      onToken: (tid) => {
        const d = stream(tid);
        if (d) { out += d; post({ type: "token", id, text: d }); }
      },
    });
    const full = text.decode(r.ids);
    post({ type: "done", id, text: full, stop: r.stop, promptTokens: promptIds.length, tokens: r.ids.length,
      prefillMs: Math.round(r.prefillMs), decodeMs: Math.round(r.decodeMs),
      ...(profile.size ? { profile: [...profile].map(([k, e]) => ({ k, n: e.n, ms: +e.ms.toFixed(1) })).sort((a, b) => b.ms - a.ms).slice(0, 25) } : {}) });
  } finally {
    busy = false;
    abort = null;
  }
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "load") await load(data);
    else if (data.type === "generate") await generate(data);
    else if (data.type === "abort") abort?.abort();
    else if (data.type === "unload") { await session?.release?.(); session = engine = text = null; post({ type: "unloaded" }); }
  } catch (e) {
    post({ type: "error", id: data.id, message: e?.name === "AbortError" ? "aborted" : String(e?.message ?? e) });
  }
};
