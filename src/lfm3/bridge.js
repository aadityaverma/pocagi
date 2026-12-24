// Page side of the LFM3-Omni WebGPU engine: globalThis.pocagiLfm3.
//   load({base?, onProgress?}) -> {cached, loadMs}     generate(messages, {maxTokens?, onToken?, tools?}) -> {text, stop, toolCalls?, ...stats}
//   speak(textOrMessages, {onPcm(pcm, sampleRate), onProgress?, language?, voice?, maxFrames?}) -> {frames, samples, stop, ms, firstPcmMs, rtf}
//     LFM3-Omni's own voice, 24 kHz mono Float32 PCM in chunks. Given messages, it speaks the last one's text.
//     The speech files (515 MB) download only after enableVoice() (the user's opt-in), reported to onProgress;
//     without it, speak() works only if they are already cached, and otherwise rejects with code "voice-off".
//   enableVoice()  voiceEnabled() -> boolean  voiceCached() -> Promise<boolean>
//   abort()   unload()   loaded() -> boolean
// The worker (lfm3_worker.js) holds the model; a failed load or a crashed worker rejects every pending call.
import { speechText } from "./speech.js";

const here = new URL(document.currentScript?.src ?? location.href);
const stamp = here.searchParams.get("v");
const workerUrl = new URL(`lfm3_worker.js${stamp ? `?v=${stamp}` : ""}`, here).href;
const wasmBase = new URL("lfm3/", here).href; // ort-wasm-simd-threaded.asyncify.{mjs,wasm} (ORT 1.31)

let worker = null;
let ready = false;
let loading = null;
let seq = 0;
let voiceOptIn = false;
const pending = new Map(); // id -> {resolve, reject, onToken, onPcm, onProgress}

function failAll(message) {
  ready = false;
  for (const p of pending.values()) p.reject(new Error(message));
  pending.clear();
  if (loading) { loading.reject(new Error(message)); loading = null; }
}

function spawn() {
  worker = new Worker(workerUrl, { type: "module" });
  worker.onerror = (e) => { e.preventDefault?.(); worker?.terminate(); worker = null; failAll(`Worker error: ${e.message || "failed to start"}`); };
  worker.onmessageerror = () => failAll("Worker sent an unreadable message");
  worker.onmessage = ({ data: m }) => {
    if (m.type === "progress") loading?.onProgress?.(m);
    else if (m.type === "ready") { ready = true; loading?.resolve({ cached: m.cached, loadMs: m.loadMs }); loading = null; }
    else if (m.type === "token") pending.get(m.id)?.onToken?.(m.text);
    else if (m.type === "pcm") pending.get(m.id)?.onPcm?.(m.pcm, m.sampleRate);
    else if (m.type === "speech-progress") pending.get(m.id)?.onProgress?.(m);
    else if (m.type === "done" || m.type === "voiceCached") { const p = pending.get(m.id); pending.delete(m.id); p?.resolve(m); }
    else if (m.type === "error") {
      if (m.id != null && pending.has(m.id)) { const p = pending.get(m.id); pending.delete(m.id); p.reject(Object.assign(new Error(m.message), m.code ? { code: m.code } : {})); }
      else if (loading) { loading.reject(new Error(m.message)); loading = null; worker?.terminate(); worker = null; ready = false; }
    }
  };
}

function load({ base, onProgress, debug = false, model } = {}) {
  if (ready) return Promise.resolve({ cached: true, loadMs: 0 });
  if (loading) return loading.promise;
  if (!worker) spawn();
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  loading = { promise, resolve, reject, onProgress };
  worker.postMessage({ type: "load", base, wasmBase, debug, model });
  return promise;
}

function generate(messages, { maxTokens, onToken, tools } = {}) {
  if (!ready || !worker) return Promise.reject(new Error("No model loaded."));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onToken });
    worker.postMessage({ type: "generate", id, messages, maxTokens, ...(Array.isArray(tools) && tools.length ? { tools } : {}) });
  });
}

function speak(input, { onPcm, onProgress, language, voice, maxFrames, compareOffline } = {}) {
  if (!ready || !worker) return Promise.reject(new Error("No model loaded."));
  const text = speechText(input).trim();
  if (!text) return Promise.reject(new Error("Nothing to say."));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onPcm, onProgress });
    worker.postMessage({ type: "speak", id, text, language, voice, maxFrames, compareOffline, allowDownload: voiceOptIn });
  });
}

function voiceCached() {
  if (!ready || !worker) return Promise.resolve(false);
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve: (m) => resolve(Boolean(m.cached)), reject });
    worker.postMessage({ type: "voiceCached", id });
  });
}

function abort() { worker?.postMessage({ type: "abort" }); }

function unload() {
  worker?.terminate();
  worker = null;
  failAll("Model unloaded");
}

globalThis.pocagiLfm3 = {
  load, generate, speak, abort, unload, loaded: () => ready,
  enableVoice: () => { voiceOptIn = true; }, voiceEnabled: () => voiceOptIn, voiceCached,
};
