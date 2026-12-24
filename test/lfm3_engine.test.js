// LFM3-Omni engine core (src/lfm3/engine.js) against a fake ONNX session: input names, shapes and values per
// step, chunked prefill, cache hand-over, EOS stop, length stop, abort, and tensor disposal.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine, cacheLayout, argmaxRow, PREFILL_CHUNK } from "../src/lfm3/engine.js";
import { stripGenerationTags } from "../src/lfm3/text.js";

const CONFIG = { text_config: { layer_types: ["conv", "conv", "full_attention", "conv", "sliding_attention"], hidden_size: 8, conv_L_cache: 3, num_key_value_heads: 2, head_dim: 4, vocab_size: 10 } };

class FakeTensor {
  static live = 0;
  constructor(type, data, dims) { this.type = type; this.data = data; this.dims = dims; this.disposed = false; FakeTensor.live++; }
  dispose() { if (!this.disposed) { this.disposed = true; FakeTensor.live--; } }
}

/** A fake decoder: the next token is `script[call]`; records each call's feeds. */
function fakeSession(script, layout) {
  const calls = [];
  return {
    calls,
    async run(feeds) {
      const L = feeds.input_ids.dims[1];
      const past = feeds.attention_mask.dims[1] - L;
      calls.push({ L, past, ids: [...feeds.input_ids.data].map(Number), pos: [...feeds.position_ids.data].map(Number),
        mask: feeds.attention_mask.dims, keep: Number(feeds.logits_to_keep.data[0]),
        kvPast: feeds[`past_key_values.${layout.attn[0]}.key`].dims[2], conv: feeds[`past_conv.${layout.conv[0]}`].dims,
        feeds: Object.keys(feeds).sort(), disposedIn: Object.values(feeds).some((t) => t.disposed) });
      const next = script[calls.length - 1] ?? 0;
      const logits = new Float32Array(layout.vocab).fill(-1);
      logits[next] = 5;
      const out = { logits: new FakeTensor("float32", logits, [1, 1, layout.vocab]), hidden_states: new FakeTensor("float32", new Float32Array(8), [1, 1, 8]) };
      for (const n of layout.conv) out[`present_conv.${n}`] = new FakeTensor("float16", new Uint16Array(24), [1, 8, 3]);
      for (const n of layout.attn) {
        out[`present.${n}.key`] = new FakeTensor("float16", new Uint16Array(0), [1, 2, past + L, 4]);
        out[`present.${n}.value`] = new FakeTensor("float16", new Uint16Array(0), [1, 2, past + L, 4]);
      }
      for (const t of Object.values(feeds)) if (t instanceof FakeTensor) t.dispose(); // feeds are single-use here
      return out;
    },
  };
}

test("cacheLayout splits conv and attention layers from layer_types", () => {
  const l = cacheLayout(CONFIG);
  assert.deepEqual(l.conv, [0, 1, 3]);
  assert.deepEqual(l.attn, [2, 4]);
  assert.equal(l.vocab, 10);
  assert.throws(() => cacheLayout({}), /layer_types/);
});

test("argmaxRow picks the largest logit in the requested row", () => {
  const d = new Float32Array([0, 9, 1, 3, 0, 7]);
  assert.equal(argmaxRow(d, 3, 0), 1);
  assert.equal(argmaxRow(d, 3, 1), 2);
});

test("prefill then decode: required inputs, positions, mask and cache lengths", async () => {
  const layout = cacheLayout(CONFIG);
  const s = fakeSession([4, 5, 9], layout);
  const e = createEngine({ session: s, Tensor: FakeTensor, layout, eosIds: [9] });
  const seen = [];
  const r = await e.generate([1, 2, 3], { maxTokens: 10, onToken: (id) => seen.push(id) });
  assert.deepEqual(r.ids, [4, 5]);
  assert.deepEqual(seen, [4, 5]);
  assert.equal(r.stop, "eos");
  assert.equal(s.calls.length, 3);
  const [p, d1, d2] = s.calls;
  assert.deepEqual(p.feeds, ["attention_mask", "audio_features", "audio_out_codes", "image_features", "input_ids", "logits_to_keep",
    "past_conv.0", "past_conv.1", "past_conv.3", "past_key_values.2.key", "past_key_values.2.value", "past_key_values.4.key",
    "past_key_values.4.value", "position_ids", "video_features"]);
  assert.deepEqual(p.ids, [1, 2, 3]);
  assert.deepEqual(p.pos, [0, 1, 2]);
  assert.deepEqual(p.mask, [1, 3]);
  assert.equal(p.kvPast, 0);
  assert.deepEqual(p.conv, [1, 8, 3]);
  assert.equal(p.keep, 1);
  assert.deepEqual([d1.ids, d1.pos, d1.mask, d1.kvPast], [[4], [3], [1, 4], 3]);
  assert.deepEqual([d2.ids, d2.pos, d2.mask, d2.kvPast], [[5], [4], [1, 5], 4]);
  assert.ok(s.calls.every((c) => !c.disposedIn), "no call was fed a disposed tensor");
});

test("a long prompt is prefilled in chunks of at most 1,024 tokens", async () => {
  const layout = cacheLayout(CONFIG);
  const s = fakeSession([9, 9, 9], layout);
  const e = createEngine({ session: s, Tensor: FakeTensor, layout, eosIds: [9] });
  const prompt = Array.from({ length: PREFILL_CHUNK * 2 + 5 }, (_, i) => i % 7);
  await e.generate(prompt, { maxTokens: 4 });
  assert.deepEqual(s.calls.map((c) => c.L), [1024, 1024, 5]);
  assert.deepEqual(s.calls.map((c) => c.past), [0, 1024, 2048]);
  assert.equal(s.calls[2].pos[0], 2048);
});

test("maxTokens stops with 'length' and makes no extra decoder call", async () => {
  const layout = cacheLayout(CONFIG);
  const s = fakeSession([3, 3, 3, 3, 3], layout);
  const e = createEngine({ session: s, Tensor: FakeTensor, layout, eosIds: [9] });
  const r = await e.generate([1], { maxTokens: 2 });
  assert.deepEqual(r.ids, [3, 3]);
  assert.equal(r.stop, "length");
  assert.equal(s.calls.length, 2);
});

test("abort rejects with AbortError and frees every tensor", async () => {
  const layout = cacheLayout(CONFIG);
  const s = fakeSession([3, 3, 3, 3, 3, 3], layout);
  const e = createEngine({ session: s, Tensor: FakeTensor, layout, eosIds: [9] });
  const ac = new AbortController();
  const before = FakeTensor.live;
  await assert.rejects(e.generate([1, 2], { maxTokens: 50, signal: ac.signal, onToken: (id) => { if (s.calls.length >= 3) ac.abort(); } }), (err) => err.name === "AbortError");
  assert.equal(FakeTensor.live, before, "no tensor leaked");
});

test("a normal run frees every tensor it made", async () => {
  const layout = cacheLayout(CONFIG);
  const before = FakeTensor.live;
  const e = createEngine({ session: fakeSession([4, 9], layout), Tensor: FakeTensor, layout, eosIds: [9] });
  await e.generate([1, 2, 3]);
  assert.equal(FakeTensor.live, before);
});

test("an empty prompt is refused", async () => {
  const layout = cacheLayout(CONFIG);
  const e = createEngine({ session: fakeSession([], layout), Tensor: FakeTensor, layout, eosIds: [9] });
  await assert.rejects(e.generate([]), /Empty prompt/);
});

test("stripGenerationTags removes only the training markers", () => {
  const src = "a{%- generation -%}b{% endgeneration %}c{%- if x -%}d{%- endif -%}";
  assert.equal(stripGenerationTags(src), "abc{%- if x -%}d{%- endif -%}");
});

test("decoder.step (speech): feeds a frame's 12 codes at <|audio_out|>, returns the last hidden row, disposes", async () => {
  const layout = cacheLayout(CONFIG);
  const seen = [];
  const session = {
    async run(feeds) {
      const L = feeds.input_ids.dims[1];
      const past = feeds.attention_mask.dims[1] - L;
      seen.push({ codes: feeds.audio_out_codes.dims, data: [...feeds.audio_out_codes.data].map(Number), past, L });
      const h = new Float32Array(L * 8);
      for (let r = 0; r < L; r++) h.fill(r + 1, r * 8, (r + 1) * 8);
      const out = { logits: new FakeTensor("float32", new Float32Array(layout.vocab), [1, 1, layout.vocab]), hidden_states: new FakeTensor("float32", h, [1, L, 8]) };
      for (const n of layout.conv) out[`present_conv.${n}`] = new FakeTensor("float16", new Uint16Array(24), [1, 8, 3]);
      for (const n of layout.attn) {
        out[`present.${n}.key`] = new FakeTensor("float16", new Uint16Array(0), [1, 2, past + L, 4]);
        out[`present.${n}.value`] = new FakeTensor("float16", new Uint16Array(0), [1, 2, past + L, 4]);
      }
      for (const t of Object.values(feeds)) if (t instanceof FakeTensor && !t.type.startsWith("float16")) t.dispose();
      return out;
    },
  };
  const before = FakeTensor.live;
  const { decoder } = createEngine({ session, Tensor: FakeTensor, layout, eosIds: [9] });
  let cache = decoder.freshCache();
  let r = await decoder.step([1, 2, 3], 0, cache);
  assert.deepEqual(seen[0].codes, [0, 12]);
  assert.equal(r.hidden.length, 8);
  assert.equal(r.hidden[0], 3, "last row");
  const codes = Array.from({ length: 12 }, (_, i) => i + 100);
  r = await decoder.step([125032], 3, r.cache, { codes });
  assert.deepEqual(seen[1].codes, [1, 12]);
  assert.deepEqual(seen[1].data, codes);
  assert.equal(seen[1].past, 3);
  decoder.dispose(r.cache);
  assert.equal(FakeTensor.live, before, "no tensors left alive");
});
