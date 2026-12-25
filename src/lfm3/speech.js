// LFM3-Omni speech output (text to 24 kHz PCM), as the official ONNX export does it. Spec and sources:
// docs/lfm3-voice.md. Pure: every ONNX session is injected, so the tests run it on fakes.
//
//   prompt ... <think></think><|audio_start|>      the last prompt token switches the decoder to speech
//   per frame: depth_decoder(hidden of the previous position) in 3 MaskGIT passes -> 12 codes
//              any code == 2016 ends the speech; else feed <|audio_out|> + the 12 codes back to the decoder
//   codec_decoder(codes [1,12,F]) -> [1,6F,1282] log-magnitude | phase -> inverse STFT -> F*1920 samples
//
// Privacy: nothing here logs, stores or sends the text or the audio.

export const AUDIO_START = 125012;
export const AUDIO_OUT = 125032;
export const EOS_CODE = 2016;
export const N_Q = 12;
export const CODE_VOCAB = 2017; // 2016 codec codes + EOS
export const MASKGIT_SCHEDULE = [4, 4, 4];
export const SAMPLE_RATE = 24000;
export const FRAME_SAMPLES = 1920; // 80 ms
export const N_FFT = 1280;
export const HOP = 320;
export const BINS = N_FFT / 2 + 1; // 641
export const STFT_PER_FRAME = 6;
/** Codec frames of left context when re-decoding a stream slice (5 causal convs x 6 + 3 attention x 29 + 3, in STFT frames). */
export const CONTEXT_FRAMES = 20;
/** Overlap-add tail that is not final until the next frames arrive. */
export const HOLDBACK = 960; // samples; the HF codec holds back the same (docs/lfm3-voice.md)

export const DEFAULTS = { temperature: 0.4, repetitionPenalty: 1.2, repetitionWindow: 64 };

/** The text to say: a string, or the last message's text (string content or its text parts). */
export function speechText(input) {
  if (typeof input === "string") return input;
  const last = Array.isArray(input) ? input[input.length - 1] : null;
  const c = last?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.filter((p) => p?.type === "text").map((p) => p.text).join(" ");
  return "";
}

/** About one speech frame per character of English text (measured: 27-80 characters gave 28-78 frames). */
export const FRAMES_PER_CHAR = 1;
/** Frames per streamed chunk: each chunk re-runs the codec over it plus CONTEXT_FRAMES, so smaller costs more. */
export const CHUNK_FRAMES = 6;
/**
 * Frames to buffer before the first chunk, so a generation `rtf` times slower than real time never starves the
 * player: the expected shortfall over the whole utterance, plus one chunk, because each chunk arrives in one piece
 * only after all its frames are made.
 */
export function prebufferFor(text, { rtf = 1.2, chunkFrames = CHUNK_FRAMES } = {}) {
  return Math.ceil(String(text).length * FRAMES_PER_CHAR * Math.max(0, 1 - 1 / rtf)) + chunkFrames;
}

/** The TTS prompt (no newline after <|audio_start|>). */
export function ttsPrompt(text, { language = "American English", voice = "female" } = {}) {
  return (
    "<|startoftext|><|im_start|>system\n" +
    `Perform TTS in ${language} using a ${voice} voice.<|im_end|>\n` +
    `<|im_start|>user\n${text}<|im_end|>\n` +
    "<|im_start|>assistant\n<think></think><|audio_start|>"
  );
}

/**
 * One code from a codebook's logits: repetition penalty once per distinct recent value, then temperature and a
 * draw from the softmax. `rand()` returns [0, 1).
 */
export function sampleCode(row, recent, { temperature = DEFAULTS.temperature, repetitionPenalty = DEFAULTS.repetitionPenalty } = {}, rand = Math.random) {
  const l = Float64Array.from(row);
  for (const v of recent) {
    if (v >= 0 && v < l.length) l[v] = l[v] < 0 ? l[v] * repetitionPenalty : l[v] / repetitionPenalty;
  }
  let max = -Infinity;
  for (let i = 0; i < l.length; i++) { l[i] /= temperature; if (l[i] > max) max = l[i]; }
  let sum = 0;
  for (let i = 0; i < l.length; i++) { l[i] = Math.exp(l[i] - max); sum += l[i]; }
  let r = rand() * sum;
  for (let i = 0; i < l.length; i++) { r -= l[i]; if (r < 0) return i; }
  return l.length - 1;
}

/** A random order of the 12 codebooks (Fisher-Yates). */
export function codebookOrder(rand = Math.random) {
  const o = Array.from({ length: N_Q }, (_, i) => i);
  for (let i = N_Q - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [o[i], o[j]] = [o[j], o[i]]; }
  return o;
}

/**
 * One speech frame from the decoder's hidden state. `runDepth(hidden, codes, masked)` -> Float32Array [12*2017].
 * Returns 12 codes, or null when any is the end code (the frame is dropped).
 * @param {Float32Array} hidden  [2048]
 * @param {number[][]} history  earlier non-EOS frames of this utterance
 */
export async function maskgitFrame(hidden, runDepth, history, opts = {}, rand = Math.random) {
  const window = opts.repetitionWindow ?? DEFAULTS.repetitionWindow;
  const recentFrames = history.slice(-window);
  const codes = new Array(N_Q).fill(0);
  const masked = new Array(N_Q).fill(true);
  const order = codebookOrder(rand);
  let at = 0;
  for (const n of MASKGIT_SCHEDULE) {
    const logits = await runDepth(hidden, codes, masked);
    for (const k of order.slice(at, at + n)) {
      const recent = new Set(recentFrames.map((f) => f[k]));
      codes[k] = sampleCode(logits.subarray(k * CODE_VOCAB, (k + 1) * CODE_VOCAB), recent, opts, rand);
      masked[k] = false;
    }
    at += n;
  }
  return codes.some((c) => c === EOS_CODE) ? null : codes;
}

let tables = null;
function istftTables() {
  if (tables) return tables;
  const win = new Float64Array(N_FFT);
  for (let n = 0; n < N_FFT; n++) win[n] = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / N_FFT); // periodic Hann
  tables = { win, fft: createFft(N_FFT) };
  return tables;
}

/**
 * In-place complex inverse FFT (no 1/N) of any size whose prime factors are small (1280 = 2^8 * 5), by recursive
 * mixed-radix Cooley-Tukey with precomputed twiddles e^(+2*pi*i*k/N).
 */
export function createFft(N) {
  const factors = [];
  for (let n = N, f = 2; n > 1; ) { if (n % f === 0) { factors.push(f); n /= f; } else f++; }
  const cos = new Float64Array(N);
  const sin = new Float64Array(N);
  for (let k = 0; k < N; k++) { cos[k] = Math.cos((2 * Math.PI * k) / N); sin[k] = Math.sin((2 * Math.PI * k) / N); }
  const tr = new Float64Array(N);
  const ti = new Float64Array(N);
  // out[o + k*os] for k < n  =  sum_j in[i + j*is] e^(+2 pi i jk/n); stride s = N/n into the twiddle table.
  function rec(ir, ii, i, is, or, oi, o, n, depth) {
    if (n === 1) { or[o] = ir[i]; oi[o] = ii[i]; return; }
    const p = factors[depth];
    const m = n / p;
    for (let q = 0; q < p; q++) rec(ir, ii, i + q * is, is * p, or, oi, o + q * m, m, depth + 1);
    const s = N / n;
    for (let k = 0; k < m; k++) {
      for (let q = 0; q < p; q++) { tr[q] = or[o + q * m + k]; ti[q] = oi[o + q * m + k]; }
      for (let r = 0; r < p; r++) {
        const kk = k + r * m;
        let sr = 0, si = 0;
        for (let q = 0; q < p; q++) {
          const t = ((q * kk) % n) * s; // twiddle e^(+2 pi i q kk / n)
          sr += tr[q] * cos[t] - ti[q] * sin[t];
          si += tr[q] * sin[t] + ti[q] * cos[t];
        }
        outR[r] = sr; outI[r] = si;
      }
      for (let r = 0; r < p; r++) { or[o + k + r * m] = outR[r]; oi[o + k + r * m] = outI[r]; }
    }
  }
  const outR = new Float64Array(Math.max(...factors, 1));
  const outI = new Float64Array(Math.max(...factors, 1));
  const xr = new Float64Array(N);
  const xi = new Float64Array(N);
  return function inverse(re, im, yr, yi) {
    xr.set(re); xi.set(im);
    rec(xr, xi, 0, 1, yr, yi, 0, N, 0);
  };
}

/** Inverse real DFT of 641 bins to 1280 samples (scaled 1/N), via the complex FFT with Hermitian symmetry. */
function irfft(re, im, out) {
  const { fft } = istftTables();
  const s = irfft.s ??= { fr: new Float64Array(N_FFT), fi: new Float64Array(N_FFT), yr: new Float64Array(N_FFT), yi: new Float64Array(N_FFT) };
  for (let k = 0; k < BINS; k++) { s.fr[k] = re[k]; s.fi[k] = im[k]; }
  s.fi[0] = 0; s.fi[BINS - 1] = 0; // irfft ignores the imaginary part of DC and Nyquist
  for (let k = BINS; k < N_FFT; k++) { s.fr[k] = re[N_FFT - k]; s.fi[k] = -im[N_FFT - k]; }
  fft(s.fr, s.fi, s.yr, s.yi);
  for (let n = 0; n < N_FFT; n++) out[n] = s.yr[n] / N_FFT;
}

/**
 * codec_decoder output -> PCM. `stft` is [T,1282] (641 natural log-magnitudes, then 641 phases); returns T*320
 * samples: overlap-add with a periodic Hann window, normalised by the summed squared window, 480 trimmed per end.
 */
export function istft(stft, T, from = 0, to = T * HOP) {
  const { win } = istftTables();
  const L = (T - 1) * HOP + N_FFT;
  const y = new Float64Array(L);
  const env = new Float64Array(L);
  const re = new Float64Array(BINS);
  const im = new Float64Array(BINS);
  const frame = new Float64Array(N_FFT);
  const W = 2 * BINS;
  // Output sample i (padded index i + pad) gets frames t with t*HOP <= i + pad < t*HOP + N_FFT; skip the rest.
  const pad0 = (N_FFT - HOP) / 2;
  const t0 = Math.max(0, Math.floor((from + pad0 - N_FFT) / HOP) + 1);
  const t1 = Math.min(T - 1, Math.floor((to - 1 + pad0) / HOP));
  for (let t = t0; t <= t1; t++) {
    for (let k = 0; k < BINS; k++) {
      const mag = Math.exp(stft[t * W + k]);
      const ang = stft[t * W + BINS + k];
      re[k] = mag * Math.cos(ang);
      im[k] = mag * Math.sin(ang);
    }
    irfft(re, im, frame);
    for (let n = 0; n < N_FFT; n++) {
      y[t * HOP + n] += frame[n] * win[n];
      env[t * HOP + n] += win[n] * win[n];
    }
  }
  const pad = pad0;
  const out = new Float32Array(T * HOP);
  for (let i = from; i < to; i++) {
    const e = env[pad + i];
    out[i] = e > 1e-11 ? y[pad + i] / e : 0;
  }
  return out;
}

/**
 * Turns frames into PCM as they come. The ONNX codec has no cache, so each call re-decodes a slice that starts
 * CONTEXT_FRAMES before the first sample not yet sent, and holds back the overlap-add tail until the end.
 * `runCodec(frames)` -> {stft: Float32Array [6F*1282], T}.
 */
export function createPcmStream(runCodec, { context = CONTEXT_FRAMES } = {}) {
  let sent = 0; // samples already emitted
  return async function flush(frames, final) {
    const F = frames.length;
    const end = final ? F * FRAME_SAMPLES : Math.max(0, F * FRAME_SAMPLES - HOLDBACK);
    if (!F || end <= sent) return null;
    const start = Math.max(0, Math.floor(sent / FRAME_SAMPLES) - context);
    const { stft, T } = await runCodec(frames.slice(start));
    const off = start * FRAME_SAMPLES;
    const pcm = istft(stft, T, sent - off, end - off);
    const chunk = pcm.slice(sent - off, end - off);
    sent = end;
    return chunk;
  };
}

/**
 * Speech for prompt ids (ttsPrompt). Injected:
 *   decoder.freshCache(), decoder.step(ids, past, cache, {codes?}) -> {hidden: Float32Array [2048], cache} (disposes
 *   the old cache itself), runDepth, runCodec.
 * onPcm(Float32Array) gets chunks of 24 kHz mono every `chunkFrames` frames.
 */
export function createSpeech({ decoder, runDepth, runCodec, rand = Math.random, prefillChunk = 1024, gpuHidden = false }) {
  const release = (h) => h?.dispose?.(); // a GPU hidden-state tensor (gpuHidden); a Float32Array has none
  /**
 * `prebufferFrames`: frames to hold before the first chunk. Generation runs at about real time on an M1 (decoder plus
 * depth decoder ~78 ms per 80 ms frame), so a long utterance would fall behind the player; holding a share of the
 * expected length up front keeps playback gapless (see prebufferFor).
 */
async function speak(promptIds, { maxFrames = 750, chunkFrames = CHUNK_FRAMES, prebufferFrames = 0, onPcm, signal, compareOffline = false, ...opts } = {}) {
    if (!promptIds.length || promptIds[promptIds.length - 1] !== AUDIO_START) throw new Error("The prompt must end with <|audio_start|>.");
    const aborted = () => { if (signal?.aborted) { const e = new Error("Aborted"); e.name = "AbortError"; throw e; } };
    const timing = { prefillMs: 0, decoderMs: 0, depthMs: 0, codecMs: 0 };
    const timed = (key, f) => async (...a) => { const t = performance.now(); try { return await f(...a); } finally { timing[key] += performance.now() - t; } };
    const depth = timed("depthMs", runDepth);
    const codec = timed("codecMs", runCodec);
    let cache = decoder.freshCache();
    let past = 0;
    let hidden = null;
    const frames = [];
    const flush = createPcmStream(codec);
    const t0 = performance.now();
    let firstPcmMs = null;
    let samples = 0;
    let stop = "length";
    const kept = compareOffline ? [] : null; // test only: the streamed chunks, to compare with one offline decode
    const emit = (pcm) => {
      if (!pcm?.length) return;
      kept?.push(pcm.slice());
      if (firstPcmMs === null) firstPcmMs = performance.now() - t0;
      samples += pcm.length;
      onPcm?.(pcm);
    };
    try {
      for (let i = 0; i < promptIds.length; i += prefillChunk) {
        aborted();
        const chunk = promptIds.slice(i, i + prefillChunk);
        ({ hidden, cache } = await decoder.step(chunk, past, cache));
        past += chunk.length;
      }
      timing.prefillMs = performance.now() - t0;
      while (frames.length < maxFrames) {
        aborted();
        const codes = await maskgitFrame(hidden, depth, frames, opts, rand);
        release(hidden);
        hidden = null;
        if (!codes) { stop = "eos"; break; }
        frames.push(codes);
        if (frames.length >= prebufferFrames && (frames.length % chunkFrames === 0 || frames.length === prebufferFrames)) emit(await flush(frames, false));
        if (frames.length >= maxFrames) break;
        const td = performance.now();
        ({ hidden, cache } = await decoder.step([AUDIO_OUT], past, cache, { codes, gpuHidden }));
        timing.decoderMs += performance.now() - td;
        past += 1;
      }
      aborted();
      emit(await flush(frames, true));
      const ms = performance.now() - t0;
      let offlineMaxDiff;
      if (kept && frames.length) {
        const { stft, T } = await runCodec(frames);
        const whole = istft(stft, T);
        offlineMaxDiff = 0;
        let at = 0;
        for (const c of kept) for (let i = 0; i < c.length; i++, at++) offlineMaxDiff = Math.max(offlineMaxDiff, Math.abs(c[i] - whole[at]));
      }
      for (const k in timing) timing[k] = Math.round(timing[k]);
      return { frames: frames.length, samples, stop, ms, firstPcmMs, timing, rtf: samples ? ms / 1000 / (samples / SAMPLE_RATE) : null,
        ...(offlineMaxDiff !== undefined ? { offlineMaxDiff } : {}) };
    } finally {
      release(hidden);
      decoder.dispose?.(cache);
    }
  }
  return { speak };
}
