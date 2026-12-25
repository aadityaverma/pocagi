#!/usr/bin/env bash
# Run from repository root. Deliberately separate from signed release builds.
set -euo pipefail
export POCAGI_MARKET="${POCAGI_MARKET:-simulate}"
export PORT="${PORT:-18764}" POCAGI_ALLOW_LOCALHOST=1
client_file="${XDG_CONFIG_HOME:-$HOME/.config}/pocagi/google-client-id"
if [[ -z ${POCAGI_GOOGLE_CLIENT_ID:-} && -f "$client_file" ]]; then
  POCAGI_GOOGLE_CLIENT_ID=$(<"$client_file")
  export POCAGI_GOOGLE_CLIENT_ID
fi
export POCAGI_ROOT="$PWD/web_demo"
case "$POCAGI_MARKET" in
  simulate) unset POCAGI_RAZORPAY_KEY_ID POCAGI_RAZORPAY_KEY_SECRET ;;
  razorpay-test) [[ ${POCAGI_RAZORPAY_KEY_ID:-} == rzp_test_* && -n ${POCAGI_RAZORPAY_KEY_SECRET:-} ]] || {
    echo 'Matching Razorpay test key pair required.' >&2; exit 1; } ;;
  *) echo 'Only simulate or razorpay-test is supported.' >&2; exit 1 ;;
esac
if [[ ${1:-} != --serve-only ]]; then
  (
    unset POCAGI_RAZORPAY_KEY_ID POCAGI_RAZORPAY_KEY_SECRET
    export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-3}" CARGO_PROFILE_DEV_DEBUG=0
    export RUSTFLAGS='-C link-arg=--initial-memory=67108864 -C link-arg=--max-memory=2147483648 -C link-arg=--export-table --cfg getrandom_backend="wasm_js"'
    cargo build --locked -p egui_demo_app --target wasm32-unknown-unknown --no-default-features \
      --features glow,persistence,swarm-leases,swarm-signed,swarm-sealed,market-test,test-hooks --lib
    npm run build:js
    cp web/index.html web_demo/
    wasm-bindgen "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/debug/egui_demo_app.wasm" \
      --out-dir web_demo --out-name egui_demo_app --target no-modules --no-typescript
  )
fi
echo "Local wallet: http://127.0.0.1:$PORT/market.html"
exec bun server/app.ts
