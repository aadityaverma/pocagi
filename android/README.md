# pocagi companion for Android

First version (lane R6-android), following D9 in `specs/C6-distribution.md`, which is **provisional**: seeding of release files, plus a sandboxed shell. Min SDK 26, target 35.

## What it does, and what it does not yet

| | |
|---|---|
| Release files | After an in-app opt-in, a foreground service fetches the newest signed release from `https://pocagi.com/` and keeps two builds, only on unmetered Wi-Fi |
| Serving them to peers | **Not yet.** The agent has no WebRTC carrier (`agent/src/seed/channel.rs`), so a phone holds the files and uploads nothing |
| Shell | One command at a time (`sh -c`), as the app's own user, starting in `files/sandbox`, after you approve its exact text. 30 s and 64 KiB limits. No root, no PTY |
| Pairing and grants | Code and URI shown on the phone; the other device's answer is **pasted in**, because no transport reaches the phone yet (lane C4). Operator or viewer, sandbox only, 7 days |
| Kill switch | "STOP everything" in the app, or "Stop" on the notification. Kills commands, stops fetching, drops pairing; stays stopped across restarts until "Resume" |
| Autostart | None: no boot receiver, and the service is not restarted by the system |

### Limits of the sandbox

The folder jail only picks where a command starts. An approved command can read and change anything this app's Android user can, including the app's own grants, audit log and device key under `files/agent`, and it can use the network (on any connection, not only Wi-Fi). What protects the rest of the phone is Android's per-app user. Read a command before you run it.

Losing Wi-Fi ends a fetch before its next request, so one request already in flight (a chunk) may finish over another network.

## Layout

* `../agent/src/mobile.rs`: all the logic, JSON in and out, tested on the host.
* `rust/`: the `cdylib` with two JNI functions.
* `app/`: Kotlin, framework views only. `SeedGate.kt` is the Wi-Fi and opt-in rule; `CompanionService.kt` the foreground service; `MainActivity`, `ApprovalActivity`, `ShellActivity` the screens.

## Build

Needs JDK 17, the Android SDK (platform 35, build-tools 34), NDK 26.1.10909125, the repo's Rust toolchain (`rust-toolchain.toml`), and the sibling egui checkout that `agent/Cargo.toml` names (Cargo reads it even though Android does not build that crate).

```sh
rustup target add aarch64-linux-android x86_64-linux-android   # run inside the repo
export ANDROID_HOME=$HOME/Android/Sdk                           # macOS: $HOME/Library/Android/sdk
cd android
./gradlew assembleDebug testDebugUnitTest
# app/build/outputs/apk/debug/app-debug.apk
```

Gradle calls `build-native.sh`, which builds the library for `arm64-v8a` and `x86_64` with the NDK's clang (no cargo-ndk) and 16 KiB page alignment. To build only the library: `./build-native.sh /some/out/dir`. To run only the JVM tests: `./gradlew testDebugUnitTest -PskipNative`.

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
* **Running commands:** only the system `sh` and binaries in the system image or the APK. Android 10+ blocks executing files from app-writable storage, and Play forbids downloading executable code; the app downloads release files only as data and never runs them.
* **Foreground service:** type `dataSync`, which needs a Play Console declaration. Android 15 limits it to about 6 hours a day in the background; the service stops itself on timeout. Play may question `dataSync` for long-lived peer serving; `specialUse` is the other option and needs its own justification.
* **Remote control and shell apps** get extra review. Show what is controlled and keep consent on the phone.
* Data safety form, privacy policy, and, for new personal developer accounts, a closed test before production.

## Needs a real device

Nothing here has run on Android: no emulator or device was used. To check:

1. The library loads and the app opens (JNI names, `files` paths).
2. The notification permission flow on Android 13+, the persistent notification and its Stop button.
3. Service start and `dataSync` type on Android 14 and 15, and the timeout.
4. Wi-Fi only: metered Wi-Fi, hotspot, VPN over mobile data, switching networks during a fetch.
5. HTTPS fetch and DNS from the app, with a real release key and origin.
6. `sh` commands: output, timeout, STOP while one runs (the `/proc` process-tree kill).
7. Pairing with a real second device, and the screens on small displays and dark theme (edge-to-edge on Android 15).
8. Doze and vendor battery killers.
