// globalThis.pocagiHelper: the page side of the on-screen helper (B5), polled by the egui chat each frame.
//
// Voice out: speak(text) / stop() through SpeechAudioQueue (src/voice_audio.js). When the LFM3-Omni model is loaded
// (globalThis.pocagiLfm3), speak() streams its own voice as PCM; otherwise, or if that fails before any audio, it uses
// the browser's speech synthesis, preferring a voice the browser marks as local so the text stays on this device.
// Other PCM sources can still feed pcm()/endPcm() directly.
// Voice in: listen() / stopListening() with the browser's speech recognition, only after the user switched voice
// input on (setSttConsent), because Chrome sends the audio to its speech service. Push-to-talk only: nothing
// listens unless listen() was called for one utterance.
// Guidance: guide({target, op: "highlight"|"click", say}) queues a step for the helper; a click step resolves
// only when egui reports what happened (clickResult), and egui clicks nothing unless the user pressed "Click it".
// agentTools() gives the B7 agent loop its highlight/click hooks (createPocagiTools({onHighlight, onClick})).
//
// poll() -> JSON {rms, speaking, listening, events: [...]}, draining the events:
//   {t:"done"}                       an utterance finished (not after stop())
//   {t:"transcript", text}           what the user said
//   {t:"stt_error", code}            no-speech | not-allowed | no-consent | unsupported | network | ...
//   {t:"guide", id, target, op, say} a step for the helper
// Nothing here logs, stores or sends the spoken text or the transcript.
import { SpeechAudioQueue } from "./voice_audio.js";

export const STT_CONSENT_KEY = "pocagi.voiceInput.v1";
const MAX_EVENTS = 64;
const MAX_TEXT = 2000;
const OPS = new Set(["highlight", "click"]);
const TARGET_RE = /^[a-z0-9_.-]{1,64}$/;

/** The first voice the browser marks as local, preferring the page language. */
export function pickLocalVoice(voices, lang = "") {
  const local = (voices ?? []).filter((v) => v && v.localService);
  const base = String(lang).toLowerCase().split("-")[0];
  return local.find((v) => String(v.lang).toLowerCase() === String(lang).toLowerCase()) ??
    local.find((v) => base && String(v.lang).toLowerCase().startsWith(base)) ??
    local[0] ??
    null;
}

/** The LFM3-Omni voice as a TTS source, looked up when used (the model may be loaded later). */
export function lfm3Tts(g = globalThis) {
  return {
    // After a failed voice download or load, the browser's voice until the person opts in again.
    ready: () => Boolean(g.pocagiLfm3?.loaded?.()) && !g.pocagiLfm3?.voiceFailed?.(),
    speak: (text, opts) => g.pocagiLfm3.speak(text, opts),
    abort: () => g.pocagiLfm3?.abort?.(),
  };
}

export function createHelperBridge({ Queue = SpeechAudioQueue, Recognition, storage, lang = "", speech, tts = lfm3Tts() } = {}) {
  let ttsGen = 0; // bumps on every speak()/stop(), so a stale TTS stream never reaches the queue
  let ttsBusy = false;
  let rms = 0;
  let speaking = false;
  let listening = false;
  let rec = null;
  let nextId = 1;
  let targets = [];
  const events = [];
  const pending = new Map(); // click step id -> resolve

  const push = (e) => {
    if (events.length >= MAX_EVENTS) events.shift();
    events.push(e);
  };

  const q = new Queue({
      onRms: (x) => {
        rms = x;
      },
      onDone: () => {
        speaking = false;
        rms = 0;
        push({ t: "done" });
      },
    });

  const consent = () => {
    try {
      return storage?.getItem(STT_CONSENT_KEY) === "1";
    } catch {
      return false;
    }
  };

  const api = {
    speak(text) {
      const t = String(text ?? "").slice(0, MAX_TEXT).trim();
      if (!t) return false;
      speaking = true;
      const gen = ++ttsGen;
      const fallback = () => q.speakFallback(t, { voice: pickLocalVoice(speech?.getVoices?.(), lang) });
      if (!tts?.ready?.()) {
        fallback();
        return true;
      }
      if (ttsBusy) tts.abort?.();
      q.stop();
      ttsBusy = true;
      let played = false;
      tts
        .speak(t, {
          onPcm: (pcm, sampleRate) => {
            if (gen !== ttsGen) return;
            played = true;
            q.enqueuePcm(pcm, sampleRate);
          },
        })
        .then(
          () => gen === ttsGen && q.markStreamEnd(),
          () => {
            if (gen !== ttsGen) return;
            if (played) q.markStreamEnd(); // cut short: let what was queued finish
            else fallback(); // busy (the chat is generating), or the speech files failed to load
          },
        )
        .finally(() => {
          if (gen === ttsGen) ttsBusy = false;
        });
      return true;
    },
    /**
     * Create or resume the audio output. Call it from a click (the "Use LFM3 voice" press), so the browser's
     * autoplay rules allow replies to be spoken later without another click. Output only: no microphone.
     */
    unlockAudio() {
      try {
        q.unlock?.();
        return true;
      } catch {
        return false;
      }
    },
    /** A PCM chunk of the current utterance from a TTS source (B4 / LFM3-Omni). */
    pcm(chunk, sampleRate) {
      speaking = true;
      q.enqueuePcm(chunk, sampleRate);
    },
    endPcm() {
      q.markStreamEnd();
    },
    /** Barge-in or Cancel: stop talking now. Reports no "done". */
    stop() {
      speaking = false;
      rms = 0;
      ttsGen++;
      if (ttsBusy) {
        ttsBusy = false;
        tts?.abort?.();
      }
      q.stop();
    },

    sttSupported() {
      return typeof Recognition === "function";
    },
    sttConsent() {
      return consent();
    },
    setSttConsent(on) {
      try {
        if (on) storage?.setItem(STT_CONSENT_KEY, "1");
        else storage?.removeItem(STT_CONSENT_KEY);
      } catch {
        /* storage blocked: stays off */
      }
      if (!on) api.stopListening();
      return consent();
    },
    /** Listen for one utterance (push-to-talk). False, with an stt_error event, when it can't. */
    listen() {
      if (typeof Recognition !== "function") {
        push({ t: "stt_error", code: "unsupported" });
        return false;
      }
      if (!consent()) {
        push({ t: "stt_error", code: "no-consent" });
        return false;
      }
      api.stopListening();
      const r = new Recognition();
      rec = r;
      r.lang = lang || "";
      r.continuous = false;
      r.interimResults = false;
      r.maxAlternatives = 1;
      let heard = false;
      r.onresult = (e) => {
        if (rec !== r) return;
        const text = String(e?.results?.[0]?.[0]?.transcript ?? "").slice(0, MAX_TEXT);
        heard = true;
        push({ t: "transcript", text });
      };
      r.onerror = (e) => {
        if (rec !== r) return;
        heard = true;
        push({ t: "stt_error", code: String(e?.error ?? "error") });
      };
      r.onend = () => {
        if (rec !== r) return;
        rec = null;
        listening = false;
        if (!heard) push({ t: "transcript", text: "" });
      };
      try {
        r.start();
      } catch (e) {
        rec = null;
        push({ t: "stt_error", code: String(e?.name ?? "error") });
        return false;
      }
      listening = true;
      return true;
    },
    /** End the utterance now; what was heard so far still arrives as a transcript. */
    stopListening() {
      const r = rec;
      if (!r) return;
      try {
        r.stop();
      } catch {
        rec = null;
        listening = false;
      }
    },

    poll() {
      const out = JSON.stringify({ rms, speaking, listening, events: events.splice(0) });
      return out;
    },

    /** egui's registered targets, `[{id, label}]`, for prompts and tool descriptions. */
    setTargets(json) {
      try {
        const list = JSON.parse(json || "[]");
        targets = Array.isArray(list) ? list.filter((t) => t && TARGET_RE.test(String(t.id))).slice(0, 64) : [];
      } catch {
        targets = [];
      }
    },
    targets() {
      return targets.map((t) => ({ id: String(t.id), label: String(t.label ?? t.id) }));
    },

    /**
     * Queue a step. Highlight resolves "shown" once queued; a click resolves with egui's outcome:
     * "clicked" (the user pressed Click it), "cancelled", or "gone" (the target left the screen).
     */
    guide(step) {
      const target = String(step?.target ?? "");
      const op = String(step?.op ?? "highlight");
      if (!TARGET_RE.test(target) || !OPS.has(op)) return Promise.resolve("invalid");
      const say = step?.say == null ? null : String(step.say).slice(0, MAX_TEXT);
      const id = nextId++;
      push({ t: "guide", id, target, op, say });
      if (op !== "click") return Promise.resolve("shown");
      return new Promise((resolve) => pending.set(id, resolve));
    },
    clickResult(id, outcome) {
      const resolve = pending.get(Number(id));
      if (!resolve) return false;
      pending.delete(Number(id));
      resolve(["clicked", "cancelled", "gone"].includes(outcome) ? outcome : "cancelled");
      return true;
    },

    /** Hooks for the B7 agent loop's highlight and click tools. */
    agentTools() {
      return {
        onHighlight: (args) => api.guide({ target: args?.target, op: "highlight", say: args?.say }),
        onClick: async (args) => {
          const r = await api.guide({ target: args?.target, op: "click", say: args?.say });
          if (r === "clicked") return "clicked";
          if (r === "gone") return "not clicked: the element is no longer on screen";
          if (r === "invalid") return "not clicked: unknown element";
          return "not clicked: the user did not approve";
        },
      };
    },
  };
  return api;
}

if (typeof window !== "undefined" && !globalThis.pocagiHelper) {
  let storage = null;
  try {
    storage = globalThis.localStorage;
  } catch {
    storage = null;
  }
  globalThis.pocagiHelper = createHelperBridge({
    Recognition: globalThis.SpeechRecognition ?? globalThis.webkitSpeechRecognition,
    storage,
    lang: globalThis.navigator?.language ?? "",
    speech: globalThis.speechSynthesis ?? null,
  });
}
