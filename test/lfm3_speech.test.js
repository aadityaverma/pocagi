// LFM3-Omni speech core (src/lfm3/speech.js) on fake sessions.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ttsPrompt, sampleCode, codebookOrder, maskgitFrame, istft, createPcmStream, createSpeech,
  AUDIO_START, AUDIO_OUT, EOS_CODE, N_Q, CODE_VOCAB, N_FFT, HOP, BINS, FRAME_SAMPLES, STFT_PER_FRAME,
} from "../src/lfm3/speech.js";

// Deterministic [0,1) stream.
function lcg(seed = 1) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

test("the TTS prompt ends with <|think|> then <|audio_start|> and no newline", () => {
  const p = ttsPrompt("Hello there.");
  assert.ok(p.startsWith("<|startoftext|><|im_start|>system\nPerform TTS in American English using a female voice.<|im_end|>\n"));
  assert.ok(p.includes("<|im_start|>user\nHello there.<|im_end|>\n"));
  assert.ok(p.endsWith("<|im_start|>assistant\n<think></think><|audio_start|>"));
  assert.match(ttsPrompt("x", { language: "British English", voice: "male" }), /Perform TTS in British English using a male voice\./);
});

test("sampleCode: a peaked row gives its argmax; the penalty is applied once per distinct value", () => {
  const row = new Float32Array(CODE_VOCAB).fill(-10);
  row[7] = 10;
  assert.equal(sampleCode(row, new Set(), {}, lcg(3)), 7);
  // Two candidates; penalising one (positive logit divided by 1.2) moves the draw to the other at low temperature.
  const two = new Float32Array(CODE_VOCAB).fill(-50);
  two[1] = 5; two[2] = 4.9;
  assert.equal(sampleCode(two, new Set(), { temperature: 0.05 }, () => 0.5), 1);
  assert.equal(sampleCode(two, new Set([1]), { temperature: 0.05 }, () => 0.5), 2);
  // A negative logit is multiplied, making it less likely too.
  const neg = new Float32Array(CODE_VOCAB).fill(-50);
  neg[3] = -1; neg[4] = -1.1;
  assert.equal(sampleCode(neg, new Set([3]), { temperature: 0.05 }, () => 0.5), 4);
});

test("codebookOrder is a permutation of the 12 codebooks", () => {
  const o = codebookOrder(lcg(9));
  assert.deepEqual([...o].sort((a, b) => a - b), [...Array(N_Q).keys()]);
});

test("maskgitFrame: 3 passes, 4 codebooks unmasked per pass, masked ones fed as 0, EOS drops the frame", async () => {
  const seen = [];
  const runDepth = async (hidden, codes, masked) => {
    seen.push({ codes: [...codes], masked: [...masked] });
    const l = new Float32Array(N_Q * CODE_VOCAB).fill(-30);
    for (let k = 0; k < N_Q; k++) l[k * CODE_VOCAB + 100 + k] = 30; // codebook k -> 100 + k
    return l;
  };
  const codes = await maskgitFrame(new Float32Array(2048), runDepth, [], {}, lcg(5));
  assert.deepEqual(codes, Array.from({ length: N_Q }, (_, k) => 100 + k));
  assert.equal(seen.length, 3);
  assert.deepEqual(seen.map((s) => s.masked.filter(Boolean).length), [12, 8, 4]);
  for (const s of seen) s.masked.forEach((m, k) => m && assert.equal(s.codes[k], 0));

  const eos = async () => { const l = new Float32Array(N_Q * CODE_VOCAB).fill(-30); for (let k = 0; k < N_Q; k++) l[k * CODE_VOCAB + (k === 5 ? EOS_CODE : 1)] = 30; return l; };
  assert.equal(await maskgitFrame(new Float32Array(2048), eos, [], {}, lcg(5)), null);
});

test("maskgitFrame penalises only values from the last 64 frames of the same codebook", async () => {
  // Codebook 0 prefers 10 slightly over 11; once 10 is recent it should switch to 11 (at a low temperature).
  const runDepth = async () => {
    const l = new Float32Array(N_Q * CODE_VOCAB).fill(-50);
    for (let k = 0; k < N_Q; k++) { l[k * CODE_VOCAB + 10] = 5; l[k * CODE_VOCAB + 11] = 4.9; }
    return l;
  };
  const o = { temperature: 0.05 };
  const fresh = await maskgitFrame(new Float32Array(2048), runDepth, [], o, () => 0.5);
  assert.equal(fresh[0], 10);
  const recent = [Array(N_Q).fill(10)];
  assert.equal((await maskgitFrame(new Float32Array(2048), runDepth, recent, o, () => 0.5))[0], 11);
  const old = [Array(N_Q).fill(10), ...Array.from({ length: 64 }, () => Array(N_Q).fill(500))];
  assert.equal((await maskgitFrame(new Float32Array(2048), runDepth, old, o, () => 0.5))[0], 10, "outside the window");
});

// Forward STFT with the codec's settings (periodic Hann, same padding), as log-magnitude | phase.
function stftOf(x) {
  const pad = (N_FFT - HOP) / 2;
  const T = x.length / HOP;
  const padded = new Float64Array(x.length + 2 * pad);
  padded.set(x, pad);
  const out = new Float32Array(T * 2 * BINS);
  for (let t = 0; t < T; t++) {
    for (let k = 0; k < BINS; k++) {
      let re = 0, im = 0;
      for (let n = 0; n < N_FFT; n++) {
        const v = (padded[t * HOP + n] ?? 0) * (0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT));
        re += v * Math.cos((2 * Math.PI * k * n) / N_FFT);
        im -= v * Math.sin((2 * Math.PI * k * n) / N_FFT);
      }
      out[t * 2 * BINS + k] = Math.log(Math.hypot(re, im) + 1e-12);
      out[t * 2 * BINS + BINS + k] = Math.atan2(im, re);
    }
  }
  return { stft: out, T };
}

test("istft inverts the codec's STFT away from the edges, giving T*320 samples", () => {
  const N = HOP * 24;
  const x = Float64Array.from({ length: N }, (_, i) => 0.5 * Math.sin((2 * Math.PI * 440 * i) / 24000) + 0.2 * Math.sin((2 * Math.PI * 1234 * i) / 24000));
  const { stft, T } = stftOf(x);
  const y = istft(stft, T);
  assert.equal(y.length, T * HOP);
  let err = 0;
  for (let i = N_FFT; i < N - N_FFT; i++) err = Math.max(err, Math.abs(y[i] - x[i]));
  assert.ok(err < 1e-4, `max error ${err}`);
});

test("streamed PCM equals one offline decode when the codec is causal and local", async () => {
  // Fake codec: STFT frame j of codec frame f is a tone set by that frame's first code (so it is causal and local).
  const runCodec = async (frames) => {
    const T = frames.length * STFT_PER_FRAME;
    const stft = new Float32Array(T * 2 * BINS).fill(-30);
    frames.forEach((f, i) => {
      for (let j = 0; j < STFT_PER_FRAME; j++) {
        const t = i * STFT_PER_FRAME + j;
        stft[t * 2 * BINS + (5 + (f[0] % 50))] = 4; // magnitude e^4 at one bin, phase 0
      }
    });
    return { stft, T };
  };
  const frames = Array.from({ length: 37 }, (_, i) => Array(N_Q).fill(i * 7));
  const offline = istft((await runCodec(frames)).stft, frames.length * STFT_PER_FRAME);

  const flush = createPcmStream(runCodec, { context: 20 });
  const parts = [];
  for (let n = 10; n <= frames.length; n += 10) parts.push(await flush(frames.slice(0, n), false));
  parts.push(await flush(frames, true));
  const streamed = new Float32Array(parts.reduce((a, p) => a + (p?.length ?? 0), 0));
  let at = 0;
  for (const p of parts) if (p) { streamed.set(p, at); at += p.length; }
  assert.equal(streamed.length, frames.length * FRAME_SAMPLES);
  let err = 0;
  for (let i = 0; i < streamed.length; i++) err = Math.max(err, Math.abs(streamed[i] - offline[i]));
  assert.ok(err < 1e-5, `max difference ${err}`);
});

test("speak: prefill, frames fed back as <|audio_out|> with their codes, EOS stops, PCM streams in chunks", async () => {
  const steps = [];
  let disposed = 0;
  const decoder = {
    freshCache: () => ({ n: 0 }),
    step: async (ids, past, cache, { codes } = {}) => {
      steps.push({ ids: [...ids], past, codes: codes ? [...codes] : null });
      return { hidden: new Float32Array(2048).fill(steps.length), cache: { n: cache.n + 1 } };
    },
    dispose: () => { disposed++; },
  };
  const runDepth = async (hidden) => {
    const l = new Float32Array(N_Q * CODE_VOCAB).fill(-30);
    const value = hidden[0] >= 14 ? EOS_CODE : 200 + hidden[0]; // frames from hidden 2..13 (12), then the end code
    for (let k = 0; k < N_Q; k++) l[k * CODE_VOCAB + value] = 30;
    return l;
  };
  const runCodec = async (frames) => ({ stft: new Float32Array(frames.length * STFT_PER_FRAME * 2 * BINS).fill(-30), T: frames.length * STFT_PER_FRAME });
  const chunks = [];
  const { speak } = createSpeech({ decoder, runDepth, runCodec, rand: lcg(2), prefillChunk: 4 });
  const prompt = [1, 2, 3, 4, 5, 6, AUDIO_START];
  const r = await speak(prompt, { chunkFrames: 5, onPcm: (p) => chunks.push(p.length) });
  assert.equal(r.stop, "eos");
  assert.equal(r.frames, 12);
  assert.deepEqual(steps.slice(0, 2).map((s) => [s.ids.length, s.past]), [[4, 0], [3, 4]], "prefill in chunks");
  const fed = steps.slice(2);
  assert.equal(fed.length, 12, "each frame is fed back before the next depth pass (the end code comes after the 12th)");
  assert.ok(fed.every((s, i) => s.ids.length === 1 && s.ids[0] === AUDIO_OUT && s.past === 7 + i));
  assert.deepEqual(fed[0].codes, Array(N_Q).fill(202));
  assert.equal(chunks.reduce((a, b) => a + b, 0), 12 * FRAME_SAMPLES);
  assert.ok(chunks.length >= 2, "streamed in more than one chunk");
  assert.equal(disposed, 1);

  await assert.rejects(speak([1, 2, 3]), /must end with <\|audio_start\|>/);
  const ac = new AbortController(); ac.abort();
  await assert.rejects(speak(prompt, { signal: ac.signal }), { name: "AbortError" });
});

test("speechText takes a string, or the last message's text", async () => {
  const { speechText } = await import("../src/lfm3/speech.js");
  assert.equal(speechText("hi"), "hi");
  assert.equal(speechText([{ role: "user", content: "q" }, { role: "assistant", content: "answer" }]), "answer");
  assert.equal(speechText([{ role: "assistant", content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] }]), "a b");
  assert.equal(speechText(null), "");
});

test("createFft matches a direct inverse DFT for 1280 points", async () => {
  const { createFft } = await import("../src/lfm3/speech.js");
  const N = 1280, r = lcg(7);
  const re = Float64Array.from({ length: N }, () => r() - 0.5), im = Float64Array.from({ length: N }, () => r() - 0.5);
  const yr = new Float64Array(N), yi = new Float64Array(N);
  createFft(N)(re, im, yr, yi);
  let err = 0;
  for (const n of [0, 1, 7, 333, 640, 1279]) {
    let sr = 0, si = 0;
    for (let k = 0; k < N; k++) { const a = (2 * Math.PI * k * n) / N; sr += re[k] * Math.cos(a) - im[k] * Math.sin(a); si += re[k] * Math.sin(a) + im[k] * Math.cos(a); }
    err = Math.max(err, Math.abs(sr - yr[n]), Math.abs(si - yi[n]));
  }
  assert.ok(err < 1e-9, `max error ${err}`);
});

test("istft over a sub-range equals the same range of the full output", () => {
  const T = 40;
  const r = lcg(11);
  const stft = Float32Array.from({ length: T * 2 * BINS }, (_, i) => (i % (2 * BINS) < BINS ? r() * 2 - 4 : (r() - 0.5) * 6));
  const full = istft(stft, T);
  const part = istft(stft, T, 3000, 9000);
  let err = 0;
  for (let i = 3000; i < 9000; i++) err = Math.max(err, Math.abs(full[i] - part[i]));
  assert.ok(err < 1e-6, `max difference ${err}`);
});

test("speak with gpuHidden passes the step's hidden tensor to the depth decoder and disposes each one", async () => {
  let live = 0;
  const mkHidden = (v) => { live++; return { v, dispose() { live--; } }; };
  const decoder = {
    freshCache: () => ({}),
    step: async (ids, past, cache, o = {}) => ({ hidden: o.gpuHidden ? mkHidden(past) : new Float32Array(2048), cache }),
  };
  const seen = [];
  const runDepth = async (hidden) => {
    seen.push(hidden instanceof Float32Array ? "cpu" : "gpu");
    const l = new Float32Array(N_Q * CODE_VOCAB).fill(-30);
    const stop = !(hidden instanceof Float32Array) && hidden.v >= 6;
    for (let k = 0; k < N_Q; k++) l[k * CODE_VOCAB + (stop ? EOS_CODE : 3)] = 30;
    return l;
  };
  const runCodec = async (frames) => ({ stft: new Float32Array(frames.length * STFT_PER_FRAME * 2 * BINS).fill(-30), T: frames.length * STFT_PER_FRAME });
  const { speak } = createSpeech({ decoder, runDepth, runCodec, rand: lcg(4), gpuHidden: true });
  const r = await speak([1, 2, 3, AUDIO_START]);
  assert.equal(r.stop, "eos");
  assert.equal(seen.slice(0, 3).join(), "cpu,cpu,cpu", "the prefill's hidden state comes back on the CPU");
  assert.ok(seen.slice(3).every((x) => x === "gpu"));
  assert.equal(live, 0, "every GPU hidden state disposed");
});

test("prebufferFrames holds the first chunk, then chunks follow every chunkFrames", async () => {
  const { prebufferFor } = await import("../src/lfm3/speech.js");
  assert.equal(prebufferFor("x".repeat(100), { rtf: 1.15, chunkFrames: 6 }), 14 + 6);
  assert.equal(prebufferFor("hi", { rtf: 1, chunkFrames: 0 }), 0);
  let n = 0;
  const decoder = { freshCache: () => ({}), step: async () => ({ hidden: new Float32Array(2048).fill(++n), cache: {} }) };
  const runDepth = async (h) => { const l = new Float32Array(N_Q * CODE_VOCAB).fill(-30); for (let k = 0; k < N_Q; k++) l[k * CODE_VOCAB + (h[0] > 40 ? EOS_CODE : 1)] = 30; return l; };
  const runCodec = async (frames) => ({ stft: new Float32Array(frames.length * STFT_PER_FRAME * 2 * BINS).fill(-30), T: frames.length * STFT_PER_FRAME });
  const at = [];
  let frames = 0;
  const { speak } = createSpeech({ decoder: { ...decoder, step: async (...a) => { frames++; return decoder.step(...a); } }, runDepth, runCodec, rand: lcg(1) });
  await speak([1, AUDIO_START], { chunkFrames: 10, prebufferFrames: 14, onPcm: () => at.push(frames) }); // steps so far = 1 prefill + (k - 1) feed-backs = k frames
  assert.equal(at[0], 14, "first chunk only after 14 frames");
  assert.deepEqual(at.slice(1, 3), [20, 30]);
});

// The voice download gate (files.js fetchSpeechFiles): no opt-in and nothing cached means no request at all.
function fakeCaches(entries = new Map()) {
  return { open: async () => ({ match: async (url) => (entries.has(url) ? new Response(entries.get(url)) : undefined), put: async () => {}, delete: async () => {} }) };
}

test("speech files: with nothing cached and no opt-in, nothing is fetched and the error says voice-off", async () => {
  const { fetchSpeechFiles } = await import("../src/lfm3/files.js");
  let fetches = 0;
  const fetch = async () => { fetches++; throw new Error("must not fetch"); };
  await assert.rejects(fetchSpeechFiles({ caches: fakeCaches(), fetch }), { code: "voice-off" });
  await assert.rejects(fetchSpeechFiles({ caches: undefined, fetch }), { code: "voice-off" }, "no Cache API: still nothing");
  assert.equal(fetches, 0);
});

test("speech files: after the opt-in they are fetched; once all are cached no opt-in is needed", async () => {
  const { fetchSpeechFiles, SPEECH } = await import("../src/lfm3/files.js");
  // Small stand-ins with matching sizes and hashes, so the real checks run.
  const { createHash } = await import("node:crypto");
  const files = SPEECH.files.map((f, i) => ({ ...f, bytes: new Uint8Array(8).fill(i + 1) }));
  const saved = SPEECH.files.map((f) => ({ ...f }));
  files.forEach((f, i) => Object.assign(SPEECH.files[i], { size: 8, sha256: createHash("sha256").update(f.bytes).digest("hex") }));
  try {
    const urls = files.map((f) => new URL(f.path, SPEECH.base).href);
    let fetched = [];
    const fetch = async (url) => { fetched.push(url); return new Response(files[urls.indexOf(url)].bytes); };
    const got = await fetchSpeechFiles({ allowDownload: true, caches: fakeCaches(), fetch, onProgress: () => {} });
    assert.equal(got.size, 4);
    assert.deepEqual(fetched, urls);

    fetched = [];
    const cached = new Map(files.map((f, i) => [urls[i], f.bytes]));
    const again = await fetchSpeechFiles({ caches: fakeCaches(cached), fetch });
    assert.equal(again.size, 4);
    assert.equal(fetched.length, 0, "served from the cache, no opt-in needed");

    const partial = new Map([[urls[0], files[0].bytes]]);
    await assert.rejects(fetchSpeechFiles({ caches: fakeCaches(partial), fetch }), { code: "voice-off" }, "partly cached still needs the opt-in");
    assert.equal(fetched.length, 0);
  } finally {
    saved.forEach((f, i) => Object.assign(SPEECH.files[i], f));
  }
});
