#!/bin/bash
set -e

# Ensure rustup tools are preferred over Homebrew -- but only when no working
# rustup is already on PATH (e.g. a relocated CARGO_HOME/RUSTUP_HOME setup, where
# ~/.cargo/bin/rustup may be a broken shim).
if ! rustup --version >/dev/null 2>&1 || ! command -v cargo >/dev/null 2>&1; then
  export PATH="${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"
fi

# Configuration (override from the environment)
OUT_DIR="${OUT_DIR:-web_demo}"

cd "$(dirname "$0")"

if [ -n "${EGUI_DIR:-}" ]; then
  echo "ERROR: EGUI_DIR is no longer used: the app is in this repo (app/). Unset it." >&2
  exit 1
fi

if [ -n "${BUILD_DRY_RUN:-}" ]; then
  echo "cargo:    $(command -v cargo || echo MISSING)"
  echo "rustup:   $(command -v rustup || echo MISSING)"
  echo "OUT_DIR:  $OUT_DIR"
  exit 0
fi

mkdir -p "$OUT_DIR"

# The wasm-bindgen CLI must be exactly the version Cargo.lock resolves for the crate,
# otherwise the generated JS does not match the wasm. Check before the long build.
WB_LOCK="$(grep -A1 '^name = "wasm-bindgen"$' Cargo.lock | sed -n 's/^version = "\(.*\)"$/\1/p')"
WB_CLI="$(wasm-bindgen --version 2>/dev/null | awk '{print $2}')"
if [ -z "$WB_LOCK" ] || [ "$WB_CLI" != "$WB_LOCK" ]; then
  echo "ERROR: wasm-bindgen CLI is '${WB_CLI:-missing}' but Cargo.lock has '$WB_LOCK'." >&2
  echo "       Install the match: cargo install wasm-bindgen-cli --version $WB_LOCK --locked" >&2
  exit 1
fi

echo "=== Building JS Bridge & Worker ==="
# Also bundles web_demo/signal_trystero.js (Trystero: @trystero-p2p/{nostr,torrent,mqtt}),
# so `npm install` must have run. A non-standard install location can be passed with
# NODE_PATH=<dir>/node_modules (esbuild honours it).
npm run build:js
# In-browser LFM3-Omni: lfm3_bridge.js, lfm3_worker.js and the ORT asyncify files in lfm3/ (needs ort-b4 from npm install).
npm run build:lfm3
# The package.json bundle scripts write to web_demo/ (build_docs.mjs honours OUT_DIR itself). For another OUT_DIR,
# copy the bridge bundles across, or the page loads without pocagiShare/pocagiBilling/pocagiCircles and friends.
if [ "$(cd "$OUT_DIR" && pwd -P)" != "$(cd web_demo && pwd -P)" ]; then
  for f in webllm_bridge.js webllm_worker.js signal_trystero.js privacy_meter.js share_bridge.js circles_bridge.js billing_bridge.js helia_node.js ui_eval.js ui_eval_worker.js lfm3_bridge.js lfm3_worker.js; do
    [ -f "web_demo/$f" ] && cp "web_demo/$f" "$OUT_DIR/"
  done
  mkdir -p "$OUT_DIR/lfm3" && cp web_demo/lfm3/* "$OUT_DIR/lfm3/"
fi

echo "=== Copying OCR assets (tesseract worker, core, English data -> $OUT_DIR/ocr) ==="
# Self-hosted so OCR never touches a CDN. Needs the server to serve /ocr/*.gz as plain files
# (no Content-Encoding rewrite).
node scripts/copy_ocr_assets.mjs "$OUT_DIR/ocr"

echo "=== Copying ONNX Runtime assets ==="
# transformers.js loads the plain (CPU-only) pair at runtime: cpuRuntimePaths in src/pipeline_options.js. It falls back
# to the .jsep pair only if wasmPaths is left as a folder.
# Each .wasm needs its paired .mjs glue module -- copying only the .wasm files
# yields "no available backend found. ERR: [wasm] Failed to fetch ... .jsep.mjs".
ORT_DIST="node_modules/onnxruntime-web/dist"
for f in ort-wasm-simd-threaded.mjs ort-wasm-simd-threaded.wasm \
         ort-wasm-simd-threaded.jsep.mjs ort-wasm-simd-threaded.jsep.wasm; do
  if [ ! -f "$ORT_DIST/$f" ]; then
    echo "ERROR: missing $ORT_DIST/$f -- run npm install" >&2
    exit 1
  fi
  cp "$ORT_DIST/$f" "$OUT_DIR/"
done

echo "=== Ensuring rustup target is installed ==="
rustup target add wasm32-unknown-unknown

echo "=== Building WASM binary (app/) ==="
# getrandom 0.3 (pulled in by egui_graphs via rand 0.9) has no wasm backend unless this cfg is set;
# without it the first random number panics at runtime, not at build time.
export RUSTFLAGS="-C link-arg=--initial-memory=67108864 -C link-arg=--max-memory=2147483648 -C link-arg=--export-table --cfg getrandom_backend=\"wasm_js\""
# egui's demo windows link to their own source with file!(). As a git dependency that is an absolute path in cargo's
# checkout, so the links broke and named this machine's home folder. Make those paths relative to the egui repo, and
# drop the home folder from the rest. rustc uses the last mapping that matches.
cargo fetch --locked --target wasm32-unknown-unknown
CARGO_HOME_DIR="${CARGO_HOME:-$HOME/.cargo}"
EGUI_SRC="$(cargo metadata --locked --format-version 1 --filter-platform wasm32-unknown-unknown \
  | node -e 'let s="";process.stdin.on("data",(d)=>s+=d).on("end",()=>{const p=JSON.parse(s).packages.find((p)=>p.name==="egui_demo_lib");console.log(p.manifest_path.replace(/crates\/egui_demo_lib\/Cargo\.toml$/,""))})')"
[ -f "${EGUI_SRC}crates/egui_demo_lib/Cargo.toml" ] || { echo "ERROR: egui's source folder not found ('$EGUI_SRC')" >&2; exit 1; }
RUSTFLAGS="$RUSTFLAGS --remap-path-prefix=$HOME/=/ --remap-path-prefix=$CARGO_HOME_DIR/=cargo/ --remap-path-prefix=$EGUI_SRC="

# `persistence` saves the app state (conversation, pins, chosen model) to localStorage.
# Without it nothing survives a reload -- the unit tests run with default features,
# so they cannot catch this; the browser check did.
# `swarm-leases` is the Stage 1 build: roots offer, grant leases and reassign
# expired attempts. Unit builds stay default-off so the legacy claim path can be
# compared; this is the build that ships the mesh path.
# Where cargo actually writes: CARGO_TARGET_DIR wins over the workspace's own
# target/. Packaging the default target/ while cargo built elsewhere shipped a
# stale wasm to the VPS on 2026-12-18, so resolve it and check freshness below.
TARGET_DIR="${CARGO_TARGET_DIR:-target}"
WASM_IN="$TARGET_DIR/wasm32-unknown-unknown/release/egui_demo_app.wasm"
# URL test hooks (garbage=1, tok_per_s=...) are compiled in only for the browser suites:
# POCAGI_TEST_HOOKS=1 bash build.sh, and so is the list of controls the specs click by name (app/src/test_controls.rs).
# A deploy build leaves them out.
FEATURES="glow,persistence,swarm-leases,swarm-signed,swarm-sealed,swarm-paid"
if [ "${POCAGI_MARKET_BUILD:-0}" = 1 ]; then
  [ "${POCAGI_TEST_HOOKS:-0}" != 1 ] || { echo "Market build forbids test hooks"; exit 1; }
  FEATURES="$FEATURES,market-live"
  cp server/market-bridge.js "$OUT_DIR/billing_bridge.js"
fi
[ "${POCAGI_TEST_HOOKS:-0}" = "1" ] && FEATURES="$FEATURES,test-hooks"
cargo build --release --target wasm32-unknown-unknown --lib -p egui_demo_app --no-default-features --features "$FEATURES"
# cargo leaves an up-to-date file untouched, so "older than this build" is
# fine; a file missing, or left over from another checkout, is not.
[ -f "$WASM_IN" ] || { echo "ERROR: cargo produced no $WASM_IN" >&2; exit 1; }
FP_DIR="$TARGET_DIR/wasm32-unknown-unknown/release/.fingerprint"
if ! ls -d "$FP_DIR"/egui_demo_app-* >/dev/null 2>&1; then
  echo "ERROR: $TARGET_DIR has no egui_demo_app build fingerprint; refusing to package $WASM_IN" >&2; exit 1
fi

if grep -aq 'blob/main//' "$WASM_IN"; then
  echo "ERROR: the demos' source links hold absolute paths; check --remap-path-prefix above" >&2; exit 1
fi

echo "=== Copying index.html (stamping the build version) ==="
# Cloudflare overrides our no-cache with a 4-hour browser cache on JS, so every
# script/wasm URL carries a per-build version; index.html itself is no-store.
BUILD_ID="$(date +%Y%m%d%H%M%S)"
sed "s/__BUILD__/$BUILD_ID/g" web/index.html > "$OUT_DIR/index.html"
grep -q "__BUILD__" "$OUT_DIR/index.html" && { echo "ERROR: unstamped __BUILD__ left in index.html" >&2; exit 1; }
echo "build $BUILD_ID"

echo "=== Test payment rail (specs/P1-chain-rail.md) ==="
sed "s/__BUILD__/$BUILD_ID/g" web/pay.html > "$OUT_DIR/pay.html"
if [ "$(cd "$OUT_DIR" && pwd -P)" != "$(cd web_demo && pwd -P)" ]; then
  cp web_demo/chain_pay.js web_demo/chain_bridge.js "$OUT_DIR/"
fi

if [ "${POCAGI_MARKET_BUILD:-0}" = 1 ]; then
  # The wallet page goes in the signed manifest, stamped, so the service worker opens /market.html as itself.
  # The marketplace service serves this same file (POCAGI_MARKET_HTML, server/MARKET.md).
  sed "s/__BUILD__/$BUILD_ID/g" server/market.html > "$OUT_DIR/market.html"
  grep -q "__BUILD__" "$OUT_DIR/market.html" && { echo "ERROR: unstamped __BUILD__ left in market.html" >&2; exit 1; }
fi

echo "=== Service worker + PWA files (stamped with $BUILD_ID) ==="
# src/pwa/sw.js is bundled (routes.js inlined) into the iife the browser runs as a
# classic worker; __BUILD__ becomes this build's stamp so the cache name is per build.
npx --no-install esbuild src/pwa/sw.js --bundle --format=iife --outfile="$OUT_DIR/sw.js"
sed "s/__BUILD__/$BUILD_ID/g" "$OUT_DIR/sw.js" > "$OUT_DIR/sw.js.tmp" && mv "$OUT_DIR/sw.js.tmp" "$OUT_DIR/sw.js"
grep -q "__BUILD__" "$OUT_DIR/sw.js" && { echo "ERROR: unstamped __BUILD__ left in sw.js" >&2; exit 1; }
# Pin the release public keys (release/keys.json) where sw.js carries __PINNED_KEYS__ / __MIN_BUILD__.
# No placeholder in sw.js: no-op. Placeholder but missing or fixture keys: the build fails.
node scripts/release_manifest.mjs pins --file "$OUT_DIR/sw.js"
# The page bundle carries the same placeholder (src/release/update.js): without the pins bootRelease() is inert.
node scripts/release_manifest.mjs pins --file "$OUT_DIR/webllm_bridge.js"
cp src/pwa/pwa.js src/pwa/manifest.webmanifest "$OUT_DIR/"
mkdir -p "$OUT_DIR/icons" && cp src/pwa/icons/icon-192.png src/pwa/icons/icon-512.png "$OUT_DIR/icons/"

echo "=== Copying landing sample workbooks (samples/ -> $OUT_DIR/samples) ==="
# Regenerate with `node scripts/make_samples.mjs`; the .xlsx files are committed.
mkdir -p "$OUT_DIR/samples"
cp samples/*.xlsx "$OUT_DIR/samples/"

echo "=== Generating JS bindings ==="
wasm-bindgen "$WASM_IN" \
  --out-dir "$OUT_DIR" \
  --out-name egui_demo_app \
  --target no-modules \
  --no-typescript

echo "=== Optimizing WASM binary ==="
if command -v wasm-opt >/dev/null 2>&1; then
  wasm-opt "$OUT_DIR/egui_demo_app_bg.wasm" -O2 --fast-math -o "$OUT_DIR/egui_demo_app_bg.wasm"
else
  # Binaryen is not a Rust toolchain component; skipping optimization keeps the
  # build reproducible on machines that only have cargo/rustup. The unoptimized
  # wasm is larger but functionally identical.
  echo "NOTE: wasm-opt not found; skipping WASM optimization (larger output)."
fi

# Opt-in (POCAGI_RELEASE=1): unsigned manifest, signed too where a key is available. Otherwise a no-op.
bash scripts/release_hook.sh "$OUT_DIR" "$BUILD_ID"

echo "=== Build complete! Artifacts are in $OUT_DIR/ ==="
