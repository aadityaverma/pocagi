# pocagi companion for Android

First version (lane R6-android), following D9 in `specs/C6-distribution.md`, which is **provisional**: seeding of release files, plus a sandbox. Min SDK 26, target 35.

## What it does, and what it does not yet

| | |
|---|---|
| Release files | After an in-app opt-in, a foreground service fetches the newest signed release from `https://pocagi.com/` and keeps two builds, only on unmetered Wi-Fi |
| Serving them to peers | **Not yet.** The agent has no WebRTC carrier (`agent/src/seed/channel.rs`), so a phone holds the files and uploads nothing |
| "Shell" | **There is none.** Fixed file commands on `files/sandbox`: `help`, `ls`, `cat`, `sha256`, `write`, `mkdir`, `rm`. Each is shown and approved before it runs. 30 s and 64 KiB limits |
| Pairing and grants | Code and URI shown on the phone; the other device's answer is **pasted in**, because no transport reaches the phone yet (lane C4). Operator or viewer, sandbox only, 7 days |
| Kill switch | "STOP everything" in the app, or "Stop" on the notification. Ends a running command, stops fetching, drops pairing; stays stopped across restarts until "Resume" |
| Autostart | None: no boot receiver, and the service is not restarted by the system |

### Why there is no shell

D9 says "sandboxed shell". A shell running as the app can read and change the app's own grants, audit log and device key, which breaks the companion's folder-jail and audit rules. The Android-native way to separate it is a service with `android:isolatedProcess="true"`, but such a process has no access to the app's files by path (at most to descriptors already opened for it), so a shell there could not list or open anything in the jail. So no program is run at all: each command is Rust code in `agent/src/mobile/ops.rs` that resolves its path through the jail, refuses `..`, anything outside and every symlink, and checks the kill switch between steps. With no code but the app's own running as the app, an isolated process would add nothing.

A real shell would need a new decision: an isolated process given its own throwaway files, not the jail.

### What protects the app's own files

| File (in `files/agent`) | Protection |
|---|---|
| `state.json` (opt-in, kill switch, grants) | HMAC-SHA256 with a non-exportable Android Keystore key |
| `audit.jsonl` | SHA-256 hash chain; its length and last hash (`audit.jsonl.head`) MACed with the same key |
| `identity.key` | The Ed25519 seed, sealed with a non-exportable AES-GCM Keystore key |

Ed25519 keys cannot live in the Keystore on the Android versions supported here, so the seed is sealed by it and held in memory while the app runs.

If any of these files is missing, changed or does not verify (checked at start and before every command, pairing, grant change or resume), **everything is refused** until the app's storage is cleared. The files are not rewritten, so they stay as evidence. A power cut in the middle of an audit write has the same effect.

This is tamper **evidence**, not prevention, and it has limits:

* Replacing all of `files/agent` with an older copy of itself is not detected.
* Deleting all of `files/agent` looks like a new install: no paired devices, but the kill switch is off and the history is gone.
* Code running as this app (a flaw in the app, or root) can use the Keystore keys and rewrite everything consistently.

### Other limits

Losing Wi-Fi ends a fetch before its next request, so one request already in flight (a chunk) may finish over another network. File names with spaces cannot be typed in a command.

## Layout

* `../agent/src/mobile.rs` and `mobile/ops.rs`: all the logic, JSON in and out, tested on the host.
* `../agent/src/keyguard.rs`: what the Keystore provides to Rust.
* `rust/`: the `cdylib`: two JNI functions and the calls into `KeyGuard`.
* `app/`: Kotlin, framework views only. `SeedGate.kt` is the Wi-Fi and opt-in rule; `KeyGuard.kt` the Keystore keys; `CompanionService.kt` the foreground service; `MainActivity`, `ApprovalActivity`, `ShellActivity` the screens.

## Build

Needs JDK 17, the Android SDK (platform 35, build-tools 34), NDK 26.1.10909125, the repo's Rust toolchain (`rust-toolchain.toml`), and the sibling egui checkout that `agent/Cargo.toml` names (Cargo reads it even though Android does not build that crate).

```sh
rustup target add aarch64-linux-android x86_64-linux-android   # run inside the repo
export ANDROID_HOME=$HOME/Android/Sdk                           # macOS: $HOME/Library/Android/sdk
cd android
./gradlew assembleDebug testDebugUnitTest
# app/build/outputs/apk/debug/app-debug.apk
```

Gradle calls `build-native.sh`, which builds the library for `arm64-v8a` and `x86_64` with the NDK's clang (no cargo-ndk) and 16 KiB page alignment. The JVM tests also build it for this machine and call it through JNI. To build only the Android libraries: `./build-native.sh /some/out/dir`. `-PskipNative` leaves out every Rust build and skips the JNI test.

Host tests of the Rust side, from the repo root:

```sh
cargo test --manifest-path agent/Cargo.toml                        # desktop, includes mobile
cargo test --manifest-path agent/Cargo.toml --no-default-features  # as Android compiles it
```

### Release key

No key is committed (D10 is provisional). Pass the release **public** key at build time, `./gradlew assembleDebug -Ppocagi.releaseKey=<64 hex>`. Without it the app says so and fetches nothing.

## Signing (C6 9.2 and D10, provisional)

Debug builds use the SDK's debug key. No release signing is configured here, and no keystore belongs in this repo (`.gitignore` refuses `*.jks`, `*.keystore`, `keystore.properties`).

Android needs every update signed by one app certificate, which is **not** the pocagi release key. The plan: the owner creates that keystore and keeps it offline (losing it ends updates except through Play's key upgrade), signs the APK, and the release key signs an `android` artefact manifest holding the APK's `sha256` and the certificate fingerprint (`os_sig = {kind: "apk-cert", certSha256}`). A downloader checks the manifest signature, then `apksigner verify --print-certs`, then the hash. Nothing is uploaded to a store by a lane.

## Google Play policy notes

Check the current rules before submitting; these are the known risk areas.

* **No Accessibility Service** and no MediaProjection: the app does not see or drive other apps. D9 does not include that, and Play restricts it heavily.
* **No program execution:** the app runs no shell or binary, and uses downloaded release files only as data.
* **Foreground service:** type `dataSync`, which needs a Play Console declaration. Android 15 limits it to about 6 hours a day in the background; the service stops itself on timeout. Play may question `dataSync` for long-lived peer serving; `specialUse` is the other option and needs its own justification.
* **Remote control apps** get extra review. Show what is controlled and keep consent on the phone.
* Data safety form, privacy policy, and, for new personal developer accounts, a closed test before production.

## Needs a real device

Nothing here has run on Android: no emulator or device was used. To check:

1. The library loads and the app opens (JNI names, `files` paths, which may go through the `/data/user/0` symlink).
2. The Keystore on real Android 8 to 15: HMAC and AES-GCM key creation and use, the Rust to Kotlin calls, speed of a command (one HMAC per audit write), and that the keys survive reboot, app update and a screen lock change. Vendor Keystores that lose keys would make the app refuse everything.
3. The notification permission flow on Android 13+, the persistent notification and its Stop button.
4. Service start and `dataSync` type on Android 14 and 15, and the timeout.
5. Wi-Fi only: metered Wi-Fi, hotspot, VPN over mobile data, switching networks during a fetch.
6. HTTPS fetch and DNS from the app, with a real release key and origin.
7. STOP while a long command runs (`sha256` of a large file).
8. Pairing with a real second device, and the screens on small displays and dark theme (edge-to-edge on Android 15).
9. Doze and vendor battery killers.

`isolatedProcess` needs no test: it is not used.
