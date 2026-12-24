// The one wllama build pocagi runs, pinned. Bumping the version means updating every hash here;
// scripts/copy_wllama_assets.mjs refuses to copy a wasm whose sha256 does not match, and
// package-lock.json carries the npm integrity of the main package.
//
// Hashes taken 2026-12-25 from `npm pack @wllama/wllama@4.1.0` and `npm pack
// @wllama/wllama-compat@4.1.0` (the tarball integrity below matched the registry's dist.integrity).

export const WLLAMA_VERSION = "4.1.0";

export const WLLAMA_PINS = {
  version: WLLAMA_VERSION,
  // npm tarballs (dist.integrity)
  packages: {
    "@wllama/wllama": "sha512-xth8DsL5/pxqZXf48TiY7Y+kRz/mmpxe8DMwuxeid8Mbzj5NoymuLVk4NpAlHxg2R8eD3bcFJv/IIVqGlF8HxQ==",
    "@wllama/wllama-compat": "sha512-GeFY0QcMf96UJowP1vXGGT5Les1ImEKfZLTvu8lqB5BXjckXxW1F4DmuG4iV7tERR+UZ257cHqCjnt13wvGIAw==",
  },
  // Files served from web_demo/wllama/ (sha256, hex). The worker JS is embedded in the wasm.
  assets: {
    // main build: relaxed SIMD + JSPI (Chrome, Edge, current Firefox); threads when cross-origin isolated
    "wllama.wasm": {
      from: "@wllama/wllama/esm/wasm/wllama.wasm",
      bytes: 10126184,
      sha256: "4479bbad00e1d88b434c846313ceac3e47b4fb96107e691546e78ea3d99f62f5",
    },
    // compat build: Safari / iOS (no JSPI or relaxed SIMD). wllama would fetch this from
    // jsDelivr by default; pocagi serves its own verified copy instead.
    "compat/wllama.wasm": {
      from: "@wllama/wllama-compat/wasm/wllama.wasm",
      bytes: 16841276,
      sha256: "2e2607e958db4acb1938fdda61bced292eefbde8d79bb6e3293db2392be8cd3d",
    },
  },
};

/** Paths (relative to the page) the engine hands to `new Wllama(...)` and `setCompat(...)`. */
export const WLLAMA_ASSET_PATHS = { module: "./wllama/wllama.js", default: "./wllama/wllama.wasm", compat: "./wllama/compat/wllama.wasm" };
