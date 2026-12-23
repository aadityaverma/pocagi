// The LFM3-Omni-2B text bundle (WebGPU): file names, sizes and sha256 values from the official export
// LiquidAI/LFM3-Omni-2B-ONNX, pinned to one commit so a changed upstream file can't slip in unnoticed.
export const REPO = "LiquidAI/LFM3-Omni-2B-ONNX";
export const COMMIT = "74ea256a2eaee74ecb663b94370a214d15cb2a44";
export const DEFAULT_BASE = `https://huggingface.co/${REPO}/resolve/${COMMIT}/`;
export const CACHE_NAME = "pocagi-lfm3-omni-v1";

export const TEXT_FILES = [
  { path: "config.json", size: 5912, sha256: "17e3792551ef56b37e85bbd1e6e968f70dc5b4b14c96f1339d0be85e0ba46875" },
  { path: "generation_config.json", size: 392, sha256: "5f069cac2df137d9ac81bdd7aee88d48052a3897f9761cc9ba2f357f93405b85" },
  { path: "tokenizer_config.json", size: 674, sha256: "ee4860abad5b84284f816d2812fc23a7477ce827ed6b4708af9a02c68ed00c7c" },
  { path: "chat_template.jinja", size: 13861, sha256: "b7d180820051154eac8587b02c4044665bf8b6acef9984a559f1139bce8605e8" },
  { path: "tokenizer.json", size: 17908634, sha256: "41927bd314d17d7d7fadb44e10cd0919f7b71528d7741596d8cbd15c6945ec44" },
  { path: "onnx/decoder_q4f16.onnx", size: 278229, sha256: "3cc0daf4b27ce50369b5f8f8622f90f911f36977d19dd25adf76720faf405550" },
  { path: "onnx/decoder_q4f16.onnx_data", size: 1413388288, sha256: "e661c08241056ca0a62e84f8437274100a54c3f864ddd8a5c5f755c1f5b8167c" },
];

export const TOTAL_BYTES = TEXT_FILES.reduce((a, f) => a + f.size, 0);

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

/** True when every text file is already in the Cache API (no download needed). */
export async function isCached({ base = DEFAULT_BASE, caches: cs = globalThis.caches } = {}) {
  if (!cs) return false;
  const cache = await cs.open(CACHE_NAME);
  for (const file of TEXT_FILES) {
    if (!(await cache.match(new URL(file.path, base).href))) return false;
  }
  return true;
}
