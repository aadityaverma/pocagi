// Web worker: LFM3-Omni-2B text chat on WebGPU (onnxruntime-web 1.31, decoder_q4f16).
// Messages in:  {type:"load", base?, wasmBase?}  {type:"generate", id, messages, maxTokens?, tools?}  {type:"abort"}  {type:"unload"}
//               {type:"speak", id, text, language?, voice?, maxFrames?, allowDownload?}  {type:"voiceCached", id}
//               {type:"prepareVoice", id} (the opt-in: download the speech files now) -> speech-progress..., {type:"voicePrepared", id}
//               (without allowDownload, speak works only if the speech files are already cached: error code "voice-off")
// Messages out: {type:"progress", loaded, total, file}  {type:"ready", cached, loadMs}  {type:"error", id?, message}
//               {type:"token", id, text}  {type:"done", id, text, stop, promptTokens, tokens, prefillMs, decodeMs, toolCalls?}
//               speak: {type:"speech-progress", id, loaded, total, file} (first use only: the speech files download)
//                      {type:"pcm", id, pcm: Float32Array, sampleRate}  {type:"done", id, frames, samples, stop, ms, firstPcmMs, rtf}
// Spoken text is never logged, stored or sent anywhere: it only becomes token ids for the local model.
// With `tools`, call text is not streamed and "done" carries toolCalls (see tools.js); text is the part before the first call.
import * as ort from "ort-b4/webgpu";
import { createEngine, cacheLayout } from "./engine.js";
import { createText } from "./text.js";
import { MODELS, DEFAULT_MODEL, SPEECH, totalBytes, fetchFile, fetchSpeechFiles, isCached } from "./files.js";
import { createSpeech, ttsPrompt, prebufferFor, N_Q, SAMPLE_RATE, STFT_PER_FRAME, BINS } from "./speech.js";
import { createStreamFilter, parseToolCalls } from "./tools.js";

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
let speech = null; // {speak} once the speech sessions are loaded
let speechLoading = null;
let depthSession = null;
let codecSession = null;
let prepareRun = null; // a running prepareVoice download

async function load({ base, wasmBase, debug = false, model = DEFAULT_MODEL }) {
  const spec = MODELS[model];
  if (!spec) throw new Error(`Unknown model ${model}`);
  if (!("gpu" in navigator)) throw new Error("This browser has no WebGPU.");
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error("WebGPU is present but no GPU adapter is available.");
  base = base ?? spec.base; // a page-supplied base wins (local testing), else where this model is published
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

/** Reads the speech files (downloading them only with allowDownload) and starts the two decoders, once. */
function loadSpeech(id, allowDownload) {
  speechLoading ??= (async () => {
    const got = await fetchSpeechFiles({ allowDownload, onProgress: (m) => post({ type: "speech-progress", id, ...m }) });
    const opts = (data, path) => ({ executionProviders: ["webgpu"], graphOptimizationLevel: "all", externalData: [{ path, data }] });
    depthSession = await ort.InferenceSession.create(got.get(SPEECH.depth), opts(got.get(`onnx/${SPEECH.depthData}`), SPEECH.depthData));
    codecSession = await ort.InferenceSession.create(got.get(SPEECH.codec), opts(got.get(`onnx/${SPEECH.codecData}`), SPEECH.codecData));
    got.clear();
    const T = ort.Tensor;
    const runDepth = async (hidden, codes, masked) => {
      const h = hidden instanceof Float32Array
        ? new T("float32", hidden, [1, hidden.length])
        : T.fromGpuBuffer(hidden.gpuBuffer, { dataType: "float32", dims: [1, hidden.dims[2]] }); // same buffer, no copy
      const out = await depthSession.run({
        hidden_states: h,
        codes: new T("int64", BigInt64Array.from(codes, (c) => BigInt(c)), [1, N_Q]),
        masked: new T("bool", Uint8Array.from(masked, (m) => (m ? 1 : 0)), [1, N_Q]),
      });
      const l = out.logits.data;
      out.logits.dispose?.();
      return l;
    };
    const runCodec = async (frames) => {
      const F = frames.length;
      const codes = new BigInt64Array(N_Q * F);
      for (let f = 0; f < F; f++) for (let k = 0; k < N_Q; k++) codes[k * F + f] = BigInt(frames[f][k]); // [1,12,F]
      const out = await codecSession.run({ audio_codes: new T("int64", codes, [1, N_Q, F]) });
      const st = out.stft_features;
      const stft = st.data;
      const Tn = st.dims[1];
      if (Tn !== F * STFT_PER_FRAME || st.dims[2] !== 2 * BINS) throw new Error(`codec_decoder returned [${st.dims}]`);
      st.dispose?.();
      return { stft, T: Tn };
    };
    speech = createSpeech({ decoder: engine.decoder, runDepth, runCodec, gpuHidden: true });
  })().catch((e) => { speechLoading = null; throw e; });
  return speechLoading;
}

async function speak({ id, text: said, language, voice, maxFrames = 750, compareOffline = false, allowDownload = false }) {
  if (!engine) throw new Error("No model loaded.");
  if (busy) throw new Error("Already generating.");
  if (typeof said !== "string" || !said.trim()) throw new Error("Nothing to say.");
  busy = true;
  abort = new AbortController();
  try {
    await loadSpeech(id, allowDownload);
    if (abort.signal.aborted) throw Object.assign(new Error("Aborted"), { name: "AbortError" });
    const promptIds = text.encode(ttsPrompt(said, { language, voice }));
    if (promptIds.length + maxFrames > maxContext) throw new Error(`Text too long to speak (${promptIds.length} tokens).`);
    const r = await speech.speak(promptIds, {
      maxFrames,
      prebufferFrames: prebufferFor(said),
      compareOffline,
      signal: abort.signal,
      onPcm: (pcm) => self.postMessage({ type: "pcm", id, pcm, sampleRate: SAMPLE_RATE }, [pcm.buffer]),
    });
    post({ type: "done", id, frames: r.frames, samples: r.samples, stop: r.stop, ms: Math.round(r.ms), timing: r.timing,
      firstPcmMs: r.firstPcmMs == null ? null : Math.round(r.firstPcmMs), rtf: r.rtf == null ? null : +r.rtf.toFixed(3),
      ...(r.offlineMaxDiff !== undefined ? { offlineMaxDiff: r.offlineMaxDiff } : {}) });
  } finally {
    busy = false;
    abort = null;
  }
}

async function generate({ id, messages, maxTokens = 512, tools }) {
  if (!engine) throw new Error("No model loaded.");
  if (busy) throw new Error("Already generating.");
  busy = true;
  profile.clear();
  abort = new AbortController();
  try {
    const tooled = Array.isArray(tools) && tools.length > 0;
    const promptIds = text.encode(text.prompt(messages, tooled ? { tools } : {}));
    if (promptIds.length + maxTokens > maxContext) throw new Error(`Prompt plus reply (${promptIds.length} + ${maxTokens} tokens) is over this model's ${maxContext}-token context.`);
    const stream = text.streamer();
    const filter = tooled ? createStreamFilter() : null;
    let out = "";
    const r = await engine.generate(promptIds, {
      maxTokens,
      signal: abort.signal,
      onToken: (tid) => {
        let d = stream(tid);
        if (filter) d = filter.push(d);
        if (d) { out += d; post({ type: "token", id, text: d }); }
      },
    });
    let full = text.decode(r.ids);
    let toolCalls;
    if (tooled) {
      const tail = filter.flush();
      if (tail) post({ type: "token", id, text: tail });
      ({ text: full, toolCalls } = parseToolCalls(full, tools));
    }
    post({ type: "done", id, text: full, stop: r.stop, ...(toolCalls ? { toolCalls } : {}), promptTokens: promptIds.length, tokens: r.ids.length,
      prefillMs: Math.round(r.prefillMs), decodeMs: Math.round(r.decodeMs),
      ...(profile.size ? { profile: [...profile].map(([k, e]) => ({ k, n: e.n, ms: +e.ms.toFixed(1) })).sort((a, b) => b.ms - a.ms).slice(0, 25) } : {}) });
  } finally {
    busy = false;
    abort = null;
  }
}

/**
 * The person's opt-in, pressed in the app: fetch the speech files into the Cache API now, with progress. Only the
 * download: not under `busy`, so chat keeps working meanwhile; the GPU sessions load on the first speak (from cache).
 */
async function prepareVoice({ id }) {
  if (!speech) {
    prepareRun ??= fetchSpeechFiles({ allowDownload: true, onProgress: (m) => post({ type: "speech-progress", id, ...m }) })
      .finally(() => { prepareRun = null; });
    await prepareRun;
  }
  post({ type: "voicePrepared", id });
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === "load") await load(data);
    else if (data.type === "generate") await generate(data);
    else if (data.type === "speak") await speak(data);
    else if (data.type === "prepareVoice") await prepareVoice(data);
    else if (data.type === "voiceCached") post({ type: "voiceCached", id: data.id, cached: await isCached({ base: SPEECH.base, files: SPEECH.files }) });
    else if (data.type === "abort") abort?.abort();
    else if (data.type === "unload") {
      await session?.release?.(); await depthSession?.release?.(); await codecSession?.release?.();
      session = engine = text = speech = speechLoading = depthSession = codecSession = null;
      post({ type: "unloaded" });
    }
  } catch (e) {
    post({ type: "error", id: data.id, message: e?.name === "AbortError" ? "aborted" : String(e?.message ?? e), ...(e?.code ? { code: e.code } : {}) });
  }
};
