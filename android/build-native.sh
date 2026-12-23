#!/usr/bin/env bash
# Cross-build libpocagi_android.so for the APK with the NDK's clang.
#
#   android/build-native.sh [OUT_DIR]     # default: android/app/build/jniLibs
#
# Needs: the NDK (ANDROID_NDK_HOME, or ANDROID_HOME/ndk/$NDK_VERSION) and
#   rustup target add aarch64-linux-android x86_64-linux-android
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
out="${1:-$here/app/build/jniLibs}"
api=26
sdk="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Android/Sdk}}"
[ -d "$sdk" ] || sdk="$HOME/Library/Android/sdk"
ndk="${ANDROID_NDK_HOME:-$sdk/ndk/${NDK_VERSION:-26.1.10909125}}"
host="linux-x86_64"
[ "$(uname -s)" = Darwin ] && host="darwin-x86_64"
bin="$ndk/toolchains/llvm/prebuilt/$host/bin"
[ -x "$bin/llvm-ar" ] || { echo "no NDK at $ndk" >&2; exit 1; }

# Gradle's daemon may not have ~/.cargo/bin on PATH.
export PATH="$PATH:$HOME/.cargo/bin"
target_dir="${CARGO_TARGET_DIR:-$here/rust/target}"
# 16 KiB pages: required by Play for Android 15 devices.
export RUSTFLAGS="${RUSTFLAGS:-} -C link-arg=-Wl,-z,max-page-size=16384"

# The pinned toolchain comes from rust-toolchain.toml at the repo root.
cd "$here/rust"
for pair in aarch64-linux-android:arm64-v8a x86_64-linux-android:x86_64; do
  triple="${pair%:*}"
  abi="${pair#*:}"
  clang="$bin/${triple}${api}-clang"
  under="${triple//-/_}"
  upper="$(printf '%s' "$under" | tr '[:lower:]' '[:upper:]')"
  env "CARGO_TARGET_${upper}_LINKER=$clang" "CC_${under}=$clang" "AR_${under}=$bin/llvm-ar" \
    cargo build --release --locked --lib --target "$triple" --target-dir "$target_dir"
  mkdir -p "$out/$abi"
  cp "$target_dir/$triple/release/libpocagi_android.so" "$out/$abi/"
done
