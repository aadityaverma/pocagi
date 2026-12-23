# pocagi companion for Android

First version (lane R6-android), following D9 in `specs/C6-distribution.md`, which is **provisional**: seeding of release files, plus a sandboxed shell. Min SDK 26, target 35. **Two APKs.**

| APK | Package | What it is |
|---|---|---|
| `app/` "pocagi companion" | `com.pocagi.companion` | Everything that decides or records: approvals, pairing and grants, audit log, kill switch, seeding |
| `shell/` "pocagi Shell" (optional) | `com.pocagi.companion.shell` | Runs `sh -c` commands the companion sends it. No screen, no permissions |

## Why two apps

A shell can read and change whatever its Android user can. Inside the companion that includes the grants, the audit log, the device key and the kill switch, which breaks the companion's folder-jail and audit rules. A second package is a second Linux user (and SELinux category), so the system itself keeps its commands out of the companion's files. The other Android option, a service with `android:isolatedProcess="true"`, cannot open files by path at all, so no useful shell runs in it.

The shell app's own files folder is the jail: the commands' `HOME` and working folder.

## What it does, and what it does not yet

| | |
|---|---|
| Release files | After an in-app opt-in, a foreground service fetches the newest signed release from `https://pocagi.com/` and keeps two builds, only on unmetered Wi-Fi |
| Serving them to peers | **Not yet on Android.** The agent's WebRTC carrier is a desktop feature, so a phone holds the files and uploads nothing |
| Shell | With the shell app installed and "Start shell" pressed: `/system/bin/sh` and toybox. Each command is shown and approved, then runs with stdin closed, 30 s and 64 KiB limits |
| Without the shell app | Built-in file commands on the companion's `files/sandbox`: `help`, `ls`, `cat`, `sha256`, `write`, `mkdir`, `rm`. No program is run. The approval dialog says which of the two it is |
| Pairing and grants | Code and URI shown on the phone; the other device's answer is **pasted in**, because no transport reaches the phone yet (lane C4). Operator or viewer, 7 days. Viewers cannot run commands |
| Kill switch | "STOP everything" in the app, or "Stop" on the notification. Ends the running command and every process of the shell app, stops fetching, drops pairing; stays stopped across restarts until "Resume" |
| Autostart | None: no boot receiver. The shell is bound only after "Start shell", while the companion's foreground service and notification are up, and is not remembered |

**No PTY, on purpose.** In an interactive session, what is typed after `sh` or `python` was never approved. Each command is one approved line with no input, so editors, `top` and prompts do not work.

## What the shell can and cannot reach

Cannot:

* The companion's files (another user), or its screens other than opening its launcher activity. It takes no instructions from the outside.
* The network through a socket: the shell app has no `INTERNET` permission.
* Shared storage, contacts, camera and the like: it has no permissions.
* Run a native binary it wrote or downloaded: Android blocks executing files in app-writable storage for targetSdk 29 and later, so only system binaries run unless the APK ships more.

Can, or may:

* Everything in its own folder, and everything any app without permissions can see (parts of `/system`, `/proc` of its own processes).
* Run interpreted code it wrote: `sh` scripts certainly; a `.dex` through `app_process` possibly. So "only system binaries" does not mean "only fixed behaviour".
* **Ways data might still leave** (test on devices): `am start` or `am broadcast` to other apps (a browser opening a URL carries data out; Android's background-start limits may or may not block it), `content` calls to exported providers, and DNS lookups, which go through a system service.
* **Attack its own app.** Commands run as the same user as the shell service, so a command can kill, freeze or tamper with it, forge its output or exit code, or keep running after STOP. The companion trusts nothing the shell says beyond showing and counting it. If a kill is not confirmed it says so and records `shell.kill_unconfirmed`; then use Settings, Apps, pocagi Shell, Force stop. A shell service a command has taken over could also fake the confirmation.

The audit log records each command before it is sent (`shell.run`) and its end (`shell.done`: exit code, output size, duration), not the output.

## Between the two apps

The service is exported, because another app must bind it. It is closed to everyone else twice: a `signature` permission (declared by both apps), and a check on every message that the sending user is `com.pocagi.companion` signed with the same certificate. The companion binds only a shell app signed like itself. **Both APKs must be signed with the same key.** When the companion unbinds or dies, the shell service kills its processes and itself.

## What protects the companion's own files

| File (in `files/agent`) | Protection |
|---|---|
| `state.json` (opt-in, kill switch, grants) | HMAC-SHA256 with a non-exportable Android Keystore key |
| `audit.jsonl` | SHA-256 hash chain; its length and last hash (`audit.jsonl.head`) MACed with the same key |
| `identity.key` | The Ed25519 seed, sealed with a non-exportable AES-GCM Keystore key |

Ed25519 keys cannot live in the Keystore on the Android versions supported here, so the seed is sealed by it and held in memory while the app runs.

If any of these files is missing, changed or does not verify (checked at start and before every command, pairing, grant change or resume), **everything is refused**, and the shell is killed, until the app's storage is cleared. The files are not rewritten, so they stay as evidence. A power cut in the middle of an audit write has the same effect.

This is tamper **evidence**, not prevention:

* Replacing all of `files/agent` with an older copy of itself is not detected.
* Deleting all of `files/agent` looks like a new install: no paired devices, but the kill switch is off and the history is gone.
* Code running as the companion (a flaw in it, or root) can use the Keystore keys and rewrite everything consistently.

Losing Wi-Fi ends a fetch before its next request, so one request already in flight (a chunk) may finish over another network. The built-in commands cannot name files with spaces.

## Layout

* `../agent/src/mobile.rs`: approvals, records, kill switch, and where a command goes. `mobile/shell.rs`: the `CommandShell` seam. `mobile/ops.rs`: the built-ins. All tested on the host.
* `rust/`: the `cdylib`: two JNI functions and the calls into `KeyGuard` and `CommandShell`.
* `shared/`: the message names both apps use.
* `app/`: Kotlin, framework views only. `ShellLink.kt` binds the shell app; `SeedGate.kt` the service and Wi-Fi rules; `KeyGuard.kt` the Keystore keys.
* `shell/`: `ShellService.kt` (binder, caller check, process sweep) and `runner/ShellRunner.kt` (timeout, output cap, process group), which has no Android classes.

## Build

Needs JDK 17, the Android SDK (platform 35, build-tools 34), NDK 26.1.10909125, the repo's Rust toolchain (`rust-toolchain.toml`), and the sibling egui checkout that `agent/Cargo.toml` names (Cargo reads it even though Android does not build that crate).

```sh
rustup target add aarch64-linux-android x86_64-linux-android   # run inside the repo
export ANDROID_HOME=$HOME/Android/Sdk                           # macOS: $HOME/Library/Android/sdk
cd android
./gradlew assembleDebug testDebugUnitTest
# app/build/outputs/apk/debug/app-debug.apk
# shell/build/outputs/apk/debug/shell-debug.apk
```

Gradle calls `build-native.sh`, which builds the library for `arm64-v8a` and `x86_64` with the NDK's clang (no cargo-ndk) and 16 KiB page alignment. The JVM tests also build it for this machine and call it through JNI; the shell tests run this machine's `/bin/sh` and need `setsid` and `/proc` (Linux). `-PskipNative` leaves out every Rust build and skips the JNI tests.

Host tests of the Rust side, from the repo root:

```sh
cargo test --manifest-path agent/Cargo.toml                        # desktop, includes mobile
cargo test --manifest-path agent/Cargo.toml --no-default-features  # as Android compiles it
```

### Release key

No key is committed (D10 is provisional). Pass the release **public** key at build time, `./gradlew assembleDebug -Ppocagi.releaseKey=<64 hex>`. Without it the app says so and fetches nothing.

## Signing (C6 9.2 and D10, provisional)

Debug builds use the SDK's debug key, so the two match. No release signing is configured here, and no keystore belongs in this repo (`.gitignore` refuses `*.jks`, `*.keystore`, `keystore.properties`).

Android needs every update signed by one app certificate, which is **not** the pocagi release key. The plan: the owner creates that keystore and keeps it offline (losing it ends updates except through Play's key upgrade), signs both APKs with it, and the release key signs an `android` artefact manifest holding each APK's `sha256` and the certificate fingerprint (`os_sig = {kind: "apk-cert", certSha256}`). A downloader checks the manifest signature, then `apksigner verify --print-certs`, then the hash. With Play App Signing, make sure both listings use the same app signing key. Nothing is uploaded to a store by a lane.

## Google Play policy notes

Check the current rules before submitting; these are the known risk areas.

* **A shell app gets close review.** Running typed commands with system binaries exists on Play (terminal apps), but downloading and running code is forbidden; this one has no network. Offering the shell as a direct download only, outside Play, is the lower-risk path.
* A companion app that needs a second app, and a service exported for it, should be described plainly in both listings.
* **No Accessibility Service** and no MediaProjection: nothing sees or drives other apps.
* **Foreground service:** type `dataSync`, which needs a Play Console declaration; holding a shell binding is not data sync, so expect to need `specialUse` with its own justification. Android 15 limits `dataSync` to about 6 hours a day in the background; the service stops itself on timeout, which also ends the shell.
* **Remote control apps** get extra review. Show what is controlled and keep consent on the phone.
* Data safety form, privacy policy, and, for new personal developer accounts, a closed test before production.

## Needs a real device

Nothing here has run on Android: no emulator or device was used. To check:

1. The library loads and the app opens (JNI names, `files` paths, which may go through the `/data/user/0` symlink).
2. The Keystore on real Android 8 to 15: key creation and use, the Rust to Kotlin calls, speed of a command (one HMAC per audit write), and that the keys survive reboot, app update and a screen lock change.
3. The two apps: binding in either install order, the freshly installed shell app that was never opened, vendor "app launch" blockers, and that another app is refused.
4. The shell: `/system/bin/setsid` exists on Android 8; group kill and the `/proc` sweep; no process left after a command, STOP, "Stop shell", swiping the companion away, or a command that kills the service; a command that freezes it (`kill -STOP`); Android 12's phantom process limit.
5. From the shell: that the companion's files, sockets and DNS are refused, and what `am` and `content` can reach.
6. The notification permission flow on Android 13+, the persistent notification and its Stop button.
7. Service start and `dataSync` type on Android 14 and 15, and the timeout.
8. Wi-Fi only: metered Wi-Fi, hotspot, VPN over mobile data, switching networks during a fetch.
9. HTTPS fetch and DNS from the companion, with a real release key and origin.
10. Pairing with a real second device, and the screens on small displays and dark theme (edge-to-edge on Android 15).
11. Doze and vendor battery killers.
