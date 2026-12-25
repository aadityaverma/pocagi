// Gapless speech audio queue with a live RMS meter for the helper's lip-sync (B5).
// Plays streaming Float32Array PCM chunks (from a TTS source: B4 or the LFM3-Omni server),
// with a fallback to window.speechSynthesis and a synthetic envelope for its lip-sync.
//
// Fixes over the pasted original:
// - barge-in (stop) and a new utterance start a new generation, so sources that end after
//   being stopped, and a cancelled speechSynthesis utterance, never report onDone;
// - onDone fires exactly once per utterance;
// - rms sent to onRms is always a finite number in 0..1.
// Nothing here logs, stores or sends the spoken text.

const clamp01 = (x) => (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0);

export class SpeechAudioQueue {
  /**
   * @param {{ onRms?: (rms: number) => void, onDone?: () => void, sampleRate?: number,
   *           AudioContextImpl?: typeof AudioContext, raf?: (cb: FrameRequestCallback) => number,
   *           caf?: (id: number) => void, speech?: SpeechSynthesis | null,
   *           Utterance?: typeof SpeechSynthesisUtterance }} opts
   */
  constructor({ onRms = () => {}, onDone = () => {}, sampleRate = 24000, AudioContextImpl, raf, caf, speech, Utterance } = {}) {
    this.onRmsCb = onRms;
    this.onDoneCb = onDone;
    this.sampleRate = sampleRate;
    this.AudioContextImpl = AudioContextImpl ?? globalThis.AudioContext;
    this.raf = raf ?? ((cb) => globalThis.requestAnimationFrame(cb));
    this.caf = caf ?? ((id) => globalThis.cancelAnimationFrame(id));
    this.speech = speech === undefined ? globalThis.speechSynthesis ?? null : speech;
    this.Utterance = Utterance ?? globalThis.SpeechSynthesisUtterance;
    this.ctx = null;
    this.analyser = null;
    this.timeBuf = null;
    this.nextTime = 0;
    this.activeSources = new Set();
    this.rafId = null;
    this.smoothedRms = 0;
    this.streamEnded = false;
    this.gen = 0; // bumped by stop(): callbacks from an older generation are ignored
    this.doneFor = -1; // the generation whose onDone already fired
  }

  onRms(x) {
    this.onRmsCb(clamp01(x));
  }

  _done(gen) {
    if (gen !== this.gen || this.doneFor === gen) return;
    this.doneFor = gen;
    this._stopMeter();
    this.onRms(0);
    this.onDoneCb();
  }

  _ensureContext() {
    if (!this.ctx) {
      this.ctx = new this.AudioContextImpl({ sampleRate: this.sampleRate });
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.connect(this.ctx.destination);
      this.timeBuf = new Float32Array(this.analyser.fftSize);
    }
    if (this.ctx.state === "suspended") this.ctx.resume?.();
  }

  /** Create or resume the AudioContext now: call it inside a user gesture so later playback may start on its own. */
  unlock() {
    this._ensureContext();
  }

  /** Enqueue a Float32Array PCM chunk of the current utterance. */
  enqueuePcm(pcm, sampleRate = this.sampleRate) {
    if (!pcm || pcm.length === 0) return;
    this._ensureContext();
    if (this.doneFor === this.gen) this.gen += 1; // a new utterance after the last one finished
    this.streamEnded = false;
    const gen = this.gen;

    const buf = this.ctx.createBuffer(1, pcm.length, sampleRate);
    buf.getChannelData(0).set(pcm);
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.analyser);

    const startAt = Math.max(this.ctx.currentTime + 0.02, this.nextTime);
    src.start(startAt);
    this.nextTime = startAt + buf.duration;

    this.activeSources.add(src);
    src.onended = () => {
      if (gen !== this.gen) return; // stopped (barge-in): not a finished utterance
      this.activeSources.delete(src);
      if (this.activeSources.size === 0 && this.streamEnded) this._done(gen);
    };
    this._startMeter();
  }

  /** The TTS source finished generating the current utterance. */
  markStreamEnd() {
    this.streamEnded = true;
    if (this.activeSources.size === 0) this._done(this.gen);
  }

  /** Instant barge-in (push-to-talk or Cancel). Does not call onDone. */
  stop() {
    this.gen += 1;
    this.doneFor = this.gen; // nothing pending in the new generation until something is queued
    this.streamEnded = true;
    for (const src of this.activeSources) {
      try {
        src.stop();
      } catch {
        /* already stopped */
      }
    }
    this.activeSources.clear();
    this.nextTime = 0;
    this._stopMeter();
    this.smoothedRms = 0;
    this.onRms(0);
    this.speech?.cancel?.();
  }

  /** Zero-download fallback: browser speech synthesis with a synthetic lip-sync envelope. */
  speakFallback(text, { voice = null } = {}) {
    this.stop();
    this.gen += 1;
    const gen = this.gen;
    if (!this.speech || !this.Utterance) {
      this._done(gen);
      return;
    }
    const utt = new this.Utterance(String(text ?? ""));
    if (voice) utt.voice = voice; // a local voice keeps the text on this device
    const pulse = (t) => {
      if (gen !== this.gen) return;
      // A gentle syllable-like envelope, since the browser doesn't expose the PCM.
      this.onRms(0.25 + 0.35 * Math.abs(Math.sin(t * 0.018)));
      this.rafId = this.raf(pulse);
    };
    utt.onstart = () => {
      if (gen === this.gen) this.rafId = this.raf(pulse);
    };
    utt.onend = utt.onerror = () => this._done(gen);
    this.speech.speak(utt);
  }

  _startMeter() {
    if (this.rafId !== null) return;
    const tick = () => {
      this.analyser.getFloatTimeDomainData(this.timeBuf);
      let sum = 0;
      for (let i = 0; i < this.timeBuf.length; i++) sum += this.timeBuf[i] * this.timeBuf[i];
      // Scale into 0..1 with a fast attack and a smooth release, for natural mouth motion.
      const raw = Math.min(1, Math.sqrt(sum / this.timeBuf.length) * 3.5);
      const k = raw > this.smoothedRms ? 0.45 : 0.18;
      this.smoothedRms = clamp01(this.smoothedRms + (raw - this.smoothedRms) * k);
      this.onRms(this.smoothedRms);
      this.rafId = this.raf(tick);
    };
    this.rafId = this.raf(tick);
  }

  _stopMeter() {
    if (this.rafId !== null) {
      this.caf(this.rafId);
      this.rafId = null;
    }
  }
}
