# LFM3-Omni voice in the browser (L4)

LFM3-Omni-2B speaks with its own voice: the main decoder runs in a speech mode, a small depth decoder turns each
of its steps into a speech frame of 12 codes, and a codec decoder turns the frames into 24 kHz audio. This note
records how the official ONNX export does it, so `src/lfm3/speech.js` can follow it exactly.

Code: `src/lfm3/speech.js` (pure core, sessions injected), `engine.js` (`decoder.step` with frame codes),
`worker.js` (`speak` message, lazy load), `bridge.js` (`pocagiLfm3.speak`), `src/helper_bridge.js` (the helper uses
it instead of speech synthesis when the model is loaded). Tests: `test/lfm3_speech.test.js`, `test/lfm3_engine.test.js`,
`test/helper_bridge.test.js`.

## Sources

- The export, pinned: `LiquidAI/LFM3-Omni-2B-ONNX` at `74ea256a2eaee74ecb663b94370a214d15cb2a44`: README (speech
  and WebGPU sections), `config.json`, `generation_config.json`, `audio_tokenizer/config.json`, `tokenizer.json`,
  `chat_template.jinja`.
- The graphs `onnx/depth_decoder.onnx`, `onnx/codec_decoder.onnx` and `onnx/decoder_q4f16.onnx`, inspected for inputs and
  outputs (headers only, no weights).
- Liquid's reference code: `modeling_lfm3_omni.py` (generation loop, sampling, MaskGIT) and
  `modeling_liquid_codec.py` (codec, inverse STFT), plus their ONNX runtime from `Liquid4All/onnx-export`
  (`session.py`, `depth.py`, `codec.py`, `decoder.py`). Read only, never run.
- Liquid's docs: the ONNX deployment guide and the speech-generation page.

## Text to speech: the switch

There's no template flag: **the last prompt token sets the mode.**

| token | id | role |
|---|---|---|
| `<\|audio_start\|>` | 125012 | speech-only output follows |
| `<\|mixed_start\|>` | 125015 | interleaved text and speech follows (6 text tokens, then 12 frames, and so on) |
| `<\|audio_out\|>` | 125032 | placeholder: one per speech frame in `input_ids` |
| `<\|text_end\|>` | 125014 | ends the text of an interleaved answer |

There is no end-of-audio token. Speech ends when the depth decoder produces the end code **2016** in any codebook.

The TTS prompt (no newline after the last token):

```
<|startoftext|><|im_start|>system
Perform TTS in American English using a female voice.<|im_end|>
<|im_start|>user
TEXT TO SPEAK<|im_end|>
<|im_start|>assistant
<think></think><|audio_start|>
```

Languages per the docs: American or British English, Arabic, Danish, German, Greek, Finnish, French, Hebrew,
Italian, Japanese, Korean, Dutch, Polish, Portuguese, Spanish, Swedish, Turkish and Chinese. Voices: female or male.

## Per frame

1. **Hidden state.** The decoder's `hidden_states` output (final norm), last row: the position just before the frame.
   For the first frame that is `<|audio_start|>`.
2. **Depth decoder** (`depth_decoder.onnx`, fp32 only):
   - inputs: `hidden_states` f32 [1,2048], `codes` i64 [1,12], `masked` bool [1,12];
   - output: `logits` f32 [1,12,2017] (2016 codes + end).
   - MaskGIT in 3 passes of 4 codebooks (`maskgit_schedule` [4,4,4]). The order is a fresh random permutation per
     frame, not confidence-based.
   - Masked slots are fed as 0; the graph substitutes its learned mask embedding.
3. **Sampling** each code (`generation_config.json`):
   - repetition penalty 1.2, applied once per distinct value that codebook had in the last 64 frames of this
     utterance (positive logits divided, negative multiplied);
   - then temperature 0.4, softmax over all 2017, one draw (no top-k or top-p).
4. **End:** if any code is 2016, the frame is dropped and speech is over.
5. **Feed back:** `input_ids` [125032] with `audio_out_codes` i64 [1,12], one position. The graph sums the 12
   codebook embeddings at the placeholder. Text steps pass `audio_out_codes` as [0,12].

## Codec and inverse STFT

- `codec_decoder.onnx`:
  - input `audio_codes` i64 [1,12,F] (codebooks first, end frames removed);
  - output `stft_features` f32 [1,6F,1282]: 641 natural log-magnitudes, then 641 phases in radians.
- `audio_tokenizer/config.json`: 24 kHz, `frame_samples` 1920 (80 ms per frame), `stft_frame_stack` 6, n_fft and
  window 1280, hop 320, `decoder_window` 30.
  - `decoder_window` is the codec's causal attention window, in STFT frames, not a chunk size.
- Inverse STFT:
  - per STFT frame, `X = exp(logmag) * e^(i*phase)`, `irfft(X, 1280)`;
  - multiply by a periodic Hann window, overlap-add at hop 320, divide by the summed squared window;
  - trim 480 samples from each end, giving F × 1920 samples. No clipping or normalisation.

### Streaming

The ONNX codec has no cache (the exporter: "offline only"). To stream anyway, `createPcmStream` re-decodes a slice
every 10 frames:
- each slice starts 20 frames before the first unsent sample, as left context;
- the last 960 samples are held back until the next slice, because overlap-add hasn't finished them.

The 20 frames are derived, not documented: 5 causal convolutions × 6, plus 3 attention layers × 29, plus 3 for
overlap-add, is 120 STFT frames, which is 20 codec frames.
- The unit test shows the streamed output equals one offline decode for a causal, local fake codec.
- The browser check compares a streamed decode with an offline one on the real codec (results below).

## Files (pinned in `files.js` as `SPEECH`)

From the same export and commit, checked against sha256 and kept in the Cache API. **Downloaded only after the
user opts in** with `pocagiLfm3.enableVoice()`. The UI switch for it comes with L3. Without the opt-in:
- `speak()` works only if all four files are already cached;
- otherwise it rejects with code `voice-off` before any request, and the helper uses speech synthesis.

`voiceCached()` tells the page which case it is in. Checked in the browser: with one file missing and no opt-in,
there were zero requests; after `enableVoice()`, only the missing file was fetched.

| file | bytes | sha256 |
|---|---|---|
| onnx/depth_decoder.onnx | 34,498 | 58884765498d20c4493ff04df12ef1f7d79630b61fd1aceaa2e8b884a72ab8f5 |
| onnx/depth_decoder.onnx_data | 335,597,568 | 47e3eafd341b961c5bca5d3128f178acd028f0e299229e70ffcf05a474fdbf77 |
| onnx/codec_decoder.onnx | 94,000 | 5e1d03189d2169ca0e961d1b468b1625bdc57e082bdae7c332178c8aad719878 |
| onnx/codec_decoder.onnx_data | 179,046,408 | d0eda417de1c477cc627b730608daa92d43838f3b2865869e74662af7334acfe |

On WebGPU the README pairs `decoder_q4f16` with the **fp32** codec. `codec_decoder_fp16` (89.5 MB) belongs to the
CUDA bundle: fp16 sums drift on WebGPU. The codec constants are built into `speech.js`, so
`audio_tokenizer/config.json` isn't downloaded.

## Memory on an 8 GB machine

| part | weights |
|---|---|
| text decoder q4f16s (q4f16) | 1.12 GB (1.41 GB) |
| depth decoder fp32 | 0.34 GB |
| codec decoder fp32 | 0.18 GB |
| **with speech** | **1.64 GB (1.93 GB)** |

Every speech frame also adds one decoder position to the KV cache: 750 frames (60 s) is about 750 positions. Not
loaded for speech: the audio encoder (0.51 GB, speech input) and the vision encoder.

## Browser check (2026-12-24, M1 MacBook Air 8 GB, Chrome headless, WebGPU, decoder q4f16s)

| text | frames / audio | generated in | real-time factor | first audio | gaps | streamed vs offline |
|---|---|---|---|---|---|---|
| 80 characters, female | 76 / 6.1 s | 7.0 s | 1.16 | 2.2 s | 0 | max 1.5e-6 |
| 62 characters, female | 60 / 4.8 s | 5.3 s | 1.10 | 1.6 s | 0 | max 5.8e-6 |
| 250 characters, female | 206 / 16.5 s | 17.8 s | 1.08 | 4.2 s | 0 | max 1.4e-4 |
| 50 characters, male | 50 / 4.0 s | 4.5 s | 1.12 | 1.4 s | 0 | |

- **First use:** the four speech files (514,772,474 bytes) download once and are checked against sha256. After that
  they load from the Cache API.
- **Per frame:** about 39 ms for the decoder step plus 39 ms for the three depth passes, against 80 ms of audio. The
  codec and inverse STFT add 3 to 5 ms per frame.
  - Generation is therefore just slower than real time on this machine.
  - `prebufferFor` holds back enough frames (the expected shortfall plus one chunk) that the player never runs dry.
    That is why time to first audio grows with text length.
  - Passing the decoder's hidden state to the depth decoder on the GPU (no readback) made no measurable difference:
    the GPU work dominates.
- **Streamed vs offline:** the streamed audio matches one offline decode of the same frames, so the 20-frame context
  holds on the real codec.
- **Does it sound like speech?** Median pitch is 176 to 200 Hz for the female voice and 109 Hz for the male, about
  60% of frames are voiced, and the lengths fit a normal speaking rate. A person still has to listen to it.
- **Abort:** stops mid-utterance, and the next `speak()` works.
- **Console:** onnxruntime's "nodes not assigned to the preferred provider" notice per session, and the test
  page's favicon 404.

Faster ideas, not done:
- an fp16 depth decoder (the export ships only fp32);
- one depth pass instead of three (changes the model's sampling, so quality must be checked).
- Not measured: the larger q4f16 decoder.

## Privacy

The spoken text only becomes token ids for the local model. Nothing logs, stores or sends it or the audio. There is
no microphone use. Push-to-talk is unchanged.

## Not settled

- Speech-only conversational answers: no documented system prompt. Interleaved answers (`Respond with interleaved
  text and audio.` plus `<|mixed_start|>`) are documented but not implemented here; `speak()` is TTS of a given text.
- The 20-frame streaming context is derived (see Streaming), not from Liquid.
