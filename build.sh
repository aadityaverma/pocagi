#!/bin/bash
set -e

# Ensure rustup tools are preferred over Homebrew
export PATH="$HOME/.cargo/bin:$PATH"

# Configuration
EGUI_DIR="../egui"
OUT_DIR="web_demo"

mkdir -p "$OUT_DIR"

cd "$(dirname "$0")"

echo "=== Building JS Bridge & Worker ==="
npm run build:js

echo "=== Copying ONNX Runtime assets ==="
# transformers.js loads these at runtime from env.backends.onnx.wasm.wasmPaths ("./").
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
pushd "$EGUI_DIR" > /dev/null
rustup target add wasm32-unknown-unknown
popd > /dev/null

echo "=== Building WASM binary in $EGUI_DIR ==="
# getrandom 0.3 (pulled in by egui_graphs via rand 0.9) has no wasm backend unless this cfg is set;
# without it the first random number panics at runtime, not at build time.
export RUSTFLAGS="-C link-arg=--initial-memory=67108864 -C link-arg=--max-memory=2147483648 -C link-arg=--export-table --cfg getrandom_backend=\"wasm_js\""

# Build from the egui workspace
pushd "$EGUI_DIR" > /dev/null
cargo build --release --target wasm32-unknown-unknown --lib -p egui_demo_app --no-default-features --features glow
popd > /dev/null

echo "=== Copying index.html ==="
cp "$EGUI_DIR/web_demo/index.html" "$OUT_DIR/"

echo "=== Generating JS bindings ==="
wasm-bindgen "$EGUI_DIR/target/wasm32-unknown-unknown/release/egui_demo_app.wasm" \
  --out-dir "$OUT_DIR" \
  --out-name egui_demo_app \
  --target no-modules \
  --no-typescript

echo "=== Optimizing WASM binary ==="
wasm-opt "$OUT_DIR/egui_demo_app_bg.wasm" -O2 --fast-math -o "$OUT_DIR/egui_demo_app_bg.wasm"

echo "=== Build complete! Artifacts are in $OUT_DIR/ ==="
