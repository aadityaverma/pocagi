#!/bin/bash
# Release-manifest hook for build.sh (specs/R0-release-v1.md 6.5). Usage: release_hook.sh <out_dir> <build_id>
#
# Opt-in: with POCAGI_RELEASE unset or not 1 this does nothing, so existing builds are unchanged.
# With POCAGI_RELEASE=1 it writes an unsigned manifest to $POCAGI_RELEASE_OUT (default release-out/), then signs it if a
# signing seed is available (macOS Keychain item, or the env var NAMED by POCAGI_RELEASE_SEED_ENV). With no seed it
# leaves the manifest unsigned and says so: building works anywhere, signing only where the key is.
# A signed build is then published into <out_dir>/release/ (manifest, latest.json, chunks, revoke and keyrot records),
# which deploy.sh syncs and refuses to deploy a pinned build without.
# Other knobs: POCAGI_RELEASE_KEYS (public keys file, default release/keys.json), POCAGI_RELEASE_PREV (previous build),
# POCAGI_RELEASE_RECORDS (directory of signed revoke-<seq>.json / keyrot-<seq>.json, default: the keys file's).
set -e
OUT_DIR="${1:?usage: release_hook.sh <out_dir> <build_id>}"
BUILD_ID="${2:?usage: release_hook.sh <out_dir> <build_id>}"

[ "${POCAGI_RELEASE:-0}" = "1" ] || exit 0

cd "$(dirname "$0")/.."
TOOL="scripts/release_manifest.mjs"
KEYS="${POCAGI_RELEASE_KEYS:-release/keys.json}"
OUT="${POCAGI_RELEASE_OUT:-release-out}"

if [ ! -f "$KEYS" ]; then
  echo "NOTE: POCAGI_RELEASE=1 but $KEYS does not exist; no release manifest written." >&2
  exit 0
fi

echo "=== Release manifest (build $BUILD_ID) ==="
PREV=()
[ -n "${POCAGI_RELEASE_PREV:-}" ] && PREV=(--prev "$POCAGI_RELEASE_PREV")
node "$TOOL" build "$OUT_DIR" --keys "$KEYS" --build "$BUILD_ID" "${PREV[@]}" --out "$OUT/manifest.unsigned.json"

SEED=()
[ -n "${POCAGI_RELEASE_SEED_ENV:-}" ] && SEED=(--seed-env "$POCAGI_RELEASE_SEED_ENV")
set +e
node "$TOOL" sign "$OUT/manifest.unsigned.json" --dir "$OUT_DIR" --keys "$KEYS" "${SEED[@]}" --out "$OUT/manifest-$BUILD_ID.json"
rc=$?
set -e
if [ "$rc" = "3" ]; then
  echo "NOTE: no signing key here, manifest left unsigned. Sign on the key holder's machine:" >&2
  echo "      node $TOOL sign $OUT/manifest.unsigned.json --dir $OUT_DIR --keys $KEYS" >&2
  echo "      node $TOOL announce $OUT/manifest-$BUILD_ID.json --keys $KEYS --out $OUT/latest.json" >&2
  echo "      node $TOOL publish $OUT_DIR --manifest $OUT/manifest-$BUILD_ID.json --latest $OUT/latest.json --keys $KEYS" >&2
  exit 0
fi
[ "$rc" = "0" ] || exit "$rc"
node "$TOOL" verify "$OUT_DIR" "$OUT/manifest-$BUILD_ID.json" --keys "$KEYS"
node "$TOOL" announce "$OUT/manifest-$BUILD_ID.json" --keys "$KEYS" "${SEED[@]}" --out "$OUT/latest.json"

# Put what the origin serves where deploy.sh picks it up: $OUT_DIR/release/.
node "$TOOL" publish "$OUT_DIR" --manifest "$OUT/manifest-$BUILD_ID.json" --latest "$OUT/latest.json" --keys "$KEYS" \
  --records "${POCAGI_RELEASE_RECORDS:-$(dirname "$KEYS")}"

# Mirror (docs/mirror-dnslink.md): with POCAGI_MIRROR=1 also pack the signed build into a UnixFS-directory CAR and write
# mirror-<build>.json (root CID, DNSLink value) next to the manifest. The manifest bytes are not changed.
if [ "${POCAGI_MIRROR:-0}" = "1" ]; then
  echo "=== Mirror CAR (build $BUILD_ID) ==="
  node scripts/release_car.mjs pack "$OUT_DIR" --manifest "$OUT/manifest-$BUILD_ID.json" --latest "$OUT/latest.json" --out-dir "$OUT"
  node scripts/release_car.mjs verify "$OUT/mirror-$BUILD_ID.car" --keys "$KEYS" --dir "$OUT_DIR"
fi
