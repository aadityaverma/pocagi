// Page side of the LFM3-Omni WebGPU engine: globalThis.pocagiLfm3.
//   load({base?, onProgress?}) -> {cached, loadMs}     generate(messages, {maxTokens?, onToken?, tools?}) -> {text, stop, toolCalls?, ...stats}
//   speak(textOrMessages, {onPcm(pcm, sampleRate), onProgress?, language?, voice?, maxFrames?}) -> {frames, samples, stop, ms, firstPcmMs, rtf}
//     LFM3-Omni's own voice, 24 kHz mono Float32 PCM in chunks. Given messages, it speaks the last one's text.
//     The speech files (515 MB) download only after enableVoice() (the user's opt-in), reported to onProgress;
//     without it, speak() works only if they are already cached, and otherwise rejects with code "voice-off".
//   enableVoice()  voiceEnabled() -> boolean  voiceCached() -> Promise<boolean>
//   prepareVoice() the opt-in that also starts the download now (at once if the model is loaded, else right after it
//                  loads), so the app can show its progress; it never runs without the person's press.
//   voiceStatus() -> JSON {state: off|waiting|downloading|ready|error, loaded, total, error} (voice_status.js)
//   voiceFailed() -> boolean: the voice failed; speak() callers use the browser's voice until the next opt-in
//   disableVoice() turns the voice off and forgets the opt-in (the cached files stay until the browser drops them)
// The opt-in is remembered in localStorage (VOICE_KEY) after prepareVoice(), the person's press: after a reload the
// voice is on again and its files are fetched (normally from cache) once the model loads. Nothing else is stored,
// and nothing downloads without that press.
//   abort()   unload()   loaded() -> boolean
// The worker (lfm3_worker.js) holds the model; a failed load or a crashed worker rejects every pending call.
import { speechText } from "./speech.js";
import { createVoiceStatus } from "./voice_status.js";

const here = new URL(document.currentScript?.src ?? location.href);
const stamp = here.searchParams.get("v");
const workerUrl = new URL(`lfm3_worker.js${stamp ? `?v=${stamp}` : ""}`, here).href;
const wasmBase = new URL("lfm3/", here).href; // ort-wasm-simd-threaded.asyncify.{mjs,wasm} (ORT 1.31)

let worker = null;
let ready = false;
let loading = null;
let seq = 0;
let voiceOptIn = false;
let prepareWanted = false; // prepareVoice() before the model loaded: start once it is ready
let preparing = null; // the running prepare, once
const voice = createVoiceStatus();
export const VOICE_KEY = "pocagi.lfm3.voice";
const store = (on) => {
  try {
    if (on) globalThis.localStorage?.setItem(VOICE_KEY, "1");
    else globalThis.localStorage?.removeItem(VOICE_KEY);
  } catch {
    /* storage blocked: the opt-in lasts for this page only */
  }
};
try {
  if (globalThis.localStorage?.getItem(VOICE_KEY) === "1") {
    voiceOptIn = true;
    voice.optIn();
    prepareWanted = true; // starts once the model loads
  }
} catch {
  /* storage blocked */
}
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
    else if (m.type === "ready") { ready = true; loading?.resolve({ cached: m.cached, loadMs: m.loadMs }); loading = null; if (prepareWanted) startPrepare(); }
    else if (m.type === "token") pending.get(m.id)?.onToken?.(m.text);
    else if (m.type === "pcm") pending.get(m.id)?.onPcm?.(m.pcm, m.sampleRate);
    else if (m.type === "speech-progress") pending.get(m.id)?.onProgress?.(m);
    else if (m.type === "done" || m.type === "voiceCached" || m.type === "voicePrepared") { const p = pending.get(m.id); pending.delete(m.id); p?.resolve(m); }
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

function speak(input, { onPcm, onProgress, language, voice: voiceName, maxFrames, compareOffline } = {}) {
  if (!ready || !worker) return Promise.reject(new Error("No model loaded."));
  const text = speechText(input).trim();
  if (!text) return Promise.reject(new Error("Nothing to say."));
  const id = ++seq;
  // A download that happens here (first use without prepareVoice) shows in voiceStatus() too.
  const progress = (m) => {
    if (voiceOptIn) voice.progress(m);
    onProgress?.(m);
  };
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onPcm, onProgress: progress });
    worker.postMessage({ type: "speak", id, text, language, voice: voiceName, maxFrames, compareOffline, allowDownload: voiceOptIn });
  }).then(
    (r) => {
      if (voiceOptIn) voice.done();
      return r;
    },
    (e) => {
      voice.fail(e);
      throw e;
    },
  );
}

function startPrepare() {
  prepareWanted = false;
  if (preparing || !ready || !worker) return;
  const id = ++seq;
  voice.started();
  preparing = new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject, onProgress: (m) => voice.progress(m) });
    worker.postMessage({ type: "prepareVoice", id });
  })
    .then(() => voiceOptIn && voice.done(), (e) => voiceOptIn && voice.fail(e))
    .finally(() => {
      preparing = null;
    });
}

function prepareVoice() {
  voiceOptIn = true;
  store(true);
  voice.optIn();
  if (voice.snapshot().state === "ready") return; // already here
  if (ready && worker) startPrepare();
  else prepareWanted = true;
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
  voice.unloaded();
  if (voiceOptIn && voice.snapshot().state === "waiting") prepareWanted = true; // resumes after the next load
}

globalThis.pocagiLfm3 = {
  load, generate, speak, abort, unload, loaded: () => ready,
  enableVoice: () => { voiceOptIn = true; voice.optIn(); }, voiceEnabled: () => voiceOptIn, voiceCached,
  disableVoice: () => {
    voiceOptIn = false;
    prepareWanted = false;
    store(false);
    voice.off();
  },
  prepareVoice, voiceStatus: () => JSON.stringify(voice.snapshot()), voiceFailed: () => voice.failed(),
};
