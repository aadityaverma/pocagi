// SpeechAudioQueue with a fake AudioContext, rAF and speechSynthesis (no audio, no browser).
import test from "node:test";
import assert from "node:assert/strict";
import { SpeechAudioQueue } from "../src/voice_audio.js";

function fakes() {
  const sources = [];
  class Ctx {
    constructor({ sampleRate }) { this.sampleRate = sampleRate; this.currentTime = 0; this.state = "running"; this.destination = {}; }
    createAnalyser() { return { fftSize: 0, connect() {}, getFloatTimeDomainData(buf) { buf.fill(this.level ?? 0.2); }, level: 0.2 }; }
    createBuffer(_ch, len, rate) { const data = new Float32Array(len); return { duration: len / rate, getChannelData: () => data }; }
    createBufferSource() {
      const s = { started: null, stopped: false, onended: null, connect() {}, start(t) { this.started = t; }, stop() { this.stopped = true; } };
      sources.push(s);
      return s;
    }
  }
  let frames = [];
  const raf = (cb) => { frames.push(cb); return frames.length; };
  const caf = () => {};
  const runFrames = (n = 1) => { for (let i = 0; i < n; i++) { const f = frames; frames = []; f.forEach((cb) => cb(i * 16)); } };
  const spoken = [];
  const speech = { cancelled: 0, speak(u) { spoken.push(u); }, cancel() { this.cancelled += 1; } };
  class Utterance { constructor(text) { this.text = text; } }
  return { Ctx, raf, caf, runFrames, sources, speech, spoken, Utterance };
}

function queue(f, extra = {}) {
  const rms = [];
  let done = 0;
  const q = new SpeechAudioQueue({ onRms: (x) => rms.push(x), onDone: () => (done += 1), AudioContextImpl: f.Ctx, raf: f.raf, caf: f.caf, speech: f.speech, Utterance: f.Utterance, ...extra });
  return { q, rms, done: () => done };
}

test("chunks play back to back and onDone fires once after the stream ends", () => {
  const f = fakes();
  const { q, done } = queue(f);
  q.enqueuePcm(new Float32Array(2400));
  q.enqueuePcm(new Float32Array(2400));
  assert.ok(Math.abs(f.sources[1].started - (f.sources[0].started + 0.1)) < 1e-9, "gapless");
  q.markStreamEnd();
  assert.equal(done(), 0, "still playing");
  f.sources[0].onended();
  f.sources[1].onended();
  assert.equal(done(), 1);
  q.markStreamEnd();
  assert.equal(done(), 1, "never twice");
});

test("barge-in stops playback and late onended never reports done", () => {
  const f = fakes();
  const { q, rms, done } = queue(f);
  q.enqueuePcm(new Float32Array(2400));
  q.markStreamEnd();
  q.stop();
  assert.ok(f.sources[0].stopped);
  assert.equal(rms.at(-1), 0);
  f.sources[0].onended(); // browsers fire onended after stop()
  assert.equal(done(), 0, "a stopped utterance is not a finished one");
  assert.ok(f.speech.cancelled >= 1);
});

test("a new utterance after one finished gets its own onDone", () => {
  const f = fakes();
  const { q, done } = queue(f);
  q.enqueuePcm(new Float32Array(240));
  q.markStreamEnd();
  f.sources[0].onended();
  q.enqueuePcm(new Float32Array(240));
  q.markStreamEnd();
  f.sources[1].onended();
  assert.equal(done(), 2);
});

test("the meter sends smoothed rms in 0..1 and stops at the end", () => {
  const f = fakes();
  const { q, rms } = queue(f);
  q.enqueuePcm(new Float32Array(240));
  f.runFrames(5);
  assert.ok(rms.length >= 5 && rms.every((x) => Number.isFinite(x) && x >= 0 && x <= 1));
  assert.ok(rms.at(-1) > 0);
  q.markStreamEnd();
  f.sources[0].onended();
  assert.equal(rms.at(-1), 0);
});

test("speechSynthesis fallback: envelope while talking, done once, a cancelled one never reports done", () => {
  const f = fakes();
  const { q, rms, done } = queue(f);
  q.speakFallback("first");
  const first = f.spoken[0];
  first.onstart();
  f.runFrames(3);
  assert.ok(rms.some((x) => x > 0.2));
  q.speakFallback("second"); // cancels the first
  first.onend(); // the browser fires onend for the cancelled one
  assert.equal(done(), 0);
  f.spoken[1].onend();
  assert.equal(done(), 1);
});

test("no speechSynthesis: the fallback finishes at once", () => {
  const f = fakes();
  const { q, done } = queue(f, { speech: null });
  q.speakFallback("hi");
  assert.equal(done(), 1);
});
