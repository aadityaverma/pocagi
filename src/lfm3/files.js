// The LFM3-Omni-2B text bundle (WebGPU): file names, sizes and sha256 values from the official export
// LiquidAI/LFM3-Omni-2B-ONNX, pinned to one commit so a changed upstream file can't slip in unnoticed.
export const REPO = "LiquidAI/LFM3-Omni-2B-ONNX";
export const COMMIT = "74ea256a2eaee74ecb663b94370a214d15cb2a44";
export const DEFAULT_BASE = `https://huggingface.co/${REPO}/resolve/${COMMIT}/`;
export const CACHE_NAME = "pocagi-lfm3-omni-v1";
// Our shrunken q4f16s decoder, published with the same shared files (same sha256 values as below).
export const Q4F16S_REPO = "aadityaverma/LFM3-Omni-2B-q4f16s-ONNX";
export const Q4F16S_COMMIT = "c1694d690a8e5803d7cffe6082ee25fb87499f03";
export const Q4F16S_BASE = `https://huggingface.co/${Q4F16S_REPO}/resolve/${Q4F16S_COMMIT}/`;

const SHARED = [
  { path: "config.json", size: 5912, sha256: "17e3792551ef56b37e85bbd1e6e968f70dc5b4b14c96f1339d0be85e0ba46875" },
  { path: "generation_config.json", size: 392, sha256: "5f069cac2df137d9ac81bdd7aee88d48052a3897f9761cc9ba2f357f93405b85" },
  { path: "tokenizer_config.json", size: 674, sha256: "ee4860abad5b84284f816d2812fc23a7477ce827ed6b4708af9a02c68ed00c7c" },
  { path: "chat_template.jinja", size: 13861, sha256: "b7d180820051154eac8587b02c4044665bf8b6acef9984a559f1139bce8605e8" },
  { path: "tokenizer.json", size: 17908634, sha256: "41927bd314d17d7d7fadb44e10cd0919f7b71528d7741596d8cbd15c6945ec44" },
];

/**
 * Text bundles. `decoder` and `data` are the graph and its external-data file (the name the graph refers to);
 * `maxContext` is the longest prompt + reply the graph supports (the shrunken one has 32,768 rotary rows).
 * q4f16s: our shrink of the official q4f16 (every 8-bit weight to 4-bit, rotary tables cut), 1.12 GB instead of
 * 1.41 GB, for 8 GB machines. Published at Q4F16S_BASE (`base` below); a page may still pass its own base.
 */
export const MODELS = {
  "lfm3-omni-2b-q4f16": {
    decoder: "onnx/decoder_q4f16.onnx", data: "decoder_q4f16.onnx_data", maxContext: 128000,
    files: [...SHARED,
      { path: "onnx/decoder_q4f16.onnx", size: 278229, sha256: "3cc0daf4b27ce50369b5f8f8622f90f911f36977d19dd25adf76720faf405550" },
      { path: "onnx/decoder_q4f16.onnx_data", size: 1413388288, sha256: "e661c08241056ca0a62e84f8437274100a54c3f864ddd8a5c5f755c1f5b8167c" }],
  },
  "lfm3-omni-2b-q4f16s": {
    decoder: "onnx/decoder_q4f16s.onnx", data: "decoder_q4f16s.onnx_data", maxContext: 32768, base: Q4F16S_BASE,
    files: [...SHARED,
      { path: "onnx/decoder_q4f16s.onnx", size: 278601, sha256: "bed8a965c8742d1d40bd8fe2df382f789fc3cd41019a47da72f1cb66c35bb9c1" },
      { path: "onnx/decoder_q4f16s.onnx_data", size: 1115920384, sha256: "23dee0250faac1365c227633e5e04a82192d797297f1bc407b9c3b3e0da74f9f" }],
  },
};
/**
 * Speech output (docs/lfm3-voice.md), fetched from the official export only on the first speak(): the float32
 * depth decoder (12 codes per frame) and the float32 codec decoder (codes to STFT features). The README pairs the
 * fp32 codec with decoder_q4f16 on WebGPU; the fp16 one is for CUDA. 515 MB in all.
 */
export const SPEECH = {
  base: DEFAULT_BASE,
  depth: "onnx/depth_decoder.onnx", depthData: "depth_decoder.onnx_data",
  codec: "onnx/codec_decoder.onnx", codecData: "codec_decoder.onnx_data",
  files: [
    { path: "onnx/depth_decoder.onnx", size: 34498, sha256: "58884765498d20c4493ff04df12ef1f7d79630b61fd1aceaa2e8b884a72ab8f5" },
    { path: "onnx/depth_decoder.onnx_data", size: 335597568, sha256: "47e3eafd341b961c5bca5d3128f178acd028f0e299229e70ffcf05a474fdbf77" },
    { path: "onnx/codec_decoder.onnx", size: 94000, sha256: "5e1d03189d2169ca0e961d1b468b1625bdc57e082bdae7c332178c8aad719878" },
    { path: "onnx/codec_decoder.onnx_data", size: 179046408, sha256: "d0eda417de1c477cc627b730608daa92d43838f3b2865869e74662af7334acfe" },
  ],
};
export const DEFAULT_MODEL = "lfm3-omni-2b-q4f16";
export const TEXT_FILES = MODELS[DEFAULT_MODEL].files;

export const totalBytes = (files) => files.reduce((a, f) => a + f.size, 0);
export const TOTAL_BYTES = totalBytes(TEXT_FILES);

const hex = (buf) => Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Fetches one file into memory, from the Cache API when present, else from `base`, checking its size and
 * sha256 before caching it. Reports progress as (bytesThisFile).
 * @returns {Promise<Uint8Array>}
 */
export async function fetchFile(file, { base = DEFAULT_BASE, onBytes, signal, caches: cs = globalThis.caches, fetch: f = globalThis.fetch } = {}) {
  const url = new URL(file.path, base).href;
  const cache = cs ? await cs.open(CACHE_NAME) : null;
  const hit = cache ? await cache.match(url) : null;
  if (hit) {
    const bytes = new Uint8Array(await hit.arrayBuffer());
    if (bytes.length === file.size) { onBytes?.(bytes.length); return bytes; }
    await cache.delete(url); // truncated entry: fetch it again
  }
  const res = await f(url, { signal });
  if (!res.ok) throw new Error(`Could not download ${file.path}: HTTP ${res.status}`);
  const bytes = new Uint8Array(file.size);
  let at = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (at + value.length > file.size) throw new Error(`${file.path} is larger than expected (${file.size} bytes)`);
    bytes.set(value, at);
    at += value.length;
    onBytes?.(at);
  }
  if (at !== file.size) throw new Error(`${file.path} is incomplete: ${at} of ${file.size} bytes`);
  const digest = hex(await crypto.subtle.digest("SHA-256", bytes));
  if (digest !== file.sha256) throw new Error(`${file.path} failed its checksum (got ${digest.slice(0, 12)}…)`);
  if (cache) {
    try {
      await cache.put(url, new Response(bytes, { headers: { "Content-Type": "application/octet-stream", "Content-Length": String(file.size) } }));
    } catch {
      // Quota exceeded: still usable this session, just not cached.
    }
  }
  return bytes;
}

/**
 * The speech files for speak(). Without `allowDownload` (the user's opt-in) it fetches nothing unless all of them are
 * already cached, and throws a "voice-off" error instead, so a page never starts a 515 MB download on its own.
 * @returns {Promise<Map<string, Uint8Array>>}
 */
export async function fetchSpeechFiles({ allowDownload = false, onProgress, caches: cs = globalThis.caches, fetch: f = globalThis.fetch } = {}) {
  if (!allowDownload && !(await isCached({ base: SPEECH.base, caches: cs, files: SPEECH.files }))) {
    throw Object.assign(new Error("The LFM3 voice is not switched on, and its files are not downloaded."), { code: "voice-off" });
  }
  const total = totalBytes(SPEECH.files);
  const done = new Map();
  let loaded = 0;
  const got = new Map();
  for (const file of SPEECH.files) {
    got.set(file.path, await fetchFile(file, {
      base: SPEECH.base, caches: cs, fetch: f,
      onBytes: (n) => {
        loaded += n - (done.get(file.path) ?? 0);
        done.set(file.path, n);
        onProgress?.({ loaded, total, file: file.path });
      },
    }));
  }
  return got;
}

/** True when every text file is already in the Cache API (no download needed). */
export async function isCached({ base = DEFAULT_BASE, caches: cs = globalThis.caches, files = TEXT_FILES } = {}) {
  if (!cs) return false;
  const cache = await cs.open(CACHE_NAME);
  for (const file of files) {
    if (!(await cache.match(new URL(file.path, base).href))) return false;
  }
  return true;
}
