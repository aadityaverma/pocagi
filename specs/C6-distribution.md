# C6: distribution of the pocagi companion (native agent, browser extension, mobile)

Status: **draft spec, 2026-12-23.** Lane C6-dist-spec (Wave 2b). Built since (lane R5-sign, 2026-12-24): the artefact record of 2.1, its tooling and the download data. It rests on **D10, which is provisional until the owner confirms it**. Nothing else here is built.
Sources: `PLAN-companion-agent.md` (the agent, its safety rules, lanes S0–S11), `PLAN-p2p-hosting-2026-12-23.md` section 9.1 and "Wave 2b", and `specs/R0-release-v1.md` (the release key, manifest, rotation and revoke rules this spec reuses).

## 0. Contents

1. Scope, and the status of D7–D10
2. One trust root: how every artefact is signed
3. `cargo-dist` targets and the build and sign pipeline for `pocagi-agent`
4. OS-level signing: macOS notarization, Windows code signing, Linux
5. The `pocagi.com/download` page
6. Install one-liners that verify before running
7. Update flow for the native agent, and the R0 no-rollback rule
8. Browser extension (MV3 Chrome, Edge, Firefox; Safari wrapper)
9. Mobile: Android companion, iOS controller
10. Threat model for distribution
11. What each later lane must build
12. Items that need Aditya
13. Open questions

## 1. Scope, and the status of D7–D10

In scope: how the companion's installable things reach a user and stay trustworthy: the native `pocagi-agent` binary (the crate C1 and C2 are writing in `agent/`), the browser extension, the Android app and the iOS app.

Out of scope: what the agent does once installed (the companion plan), the swarm transport (C4), seeding (R5-seed), the release manifest of the web shell (R0).

Status of the plan's decisions, copied as the plan marks them. This spec decides none of them.

| # | Decision | Status in the plan | How this spec treats it |
|---|---|---|---|
| D7 | Companion starts now, in parallel with Wave 2 | **Decided 2026-12-23** | This lane exists because of it |
| D8 | Native companion first, extension follows | **Proposed** (a recommendation; Aditya has not confirmed it) | Section 8 is written so the extension can follow; section 11 orders lanes native-first. If D8 flips, only the lane order changes |
| D9 | Android: companion (seeding plus sandboxed shell). iOS: controller and approver only | **Proposed** | Section 9 follows it and gives the platform limits behind it. Android desktop-use (Accessibility Service) is **not** in D9 and is left open (13.12) |
| D10 | One trust root: the release key signs companion and extension builds too, replacing the separate minisign key | **Proposed; provisional until the owner confirms** | Section 2 and the R5-sign tooling are written on D10. Section 2.6 says what changes if it is rejected |

Also noted, not decided here: the plan's section 9.1 says S6, Wave 5 and Wave 6 "start only with Aditya's go". This spec can be reviewed now; building from it needs that go. The companion plan's last "Needs you" line (whether public visitors are offered the download at all, or only after sign-in) is still open (13.1) and changes section 5.

## 2. One trust root: how every artefact is signed

**D10 is provisional: the owner has not confirmed it. Do not publish a signed artefact before that.** The release key of R0 (Ed25519, offline, Mac only: R0 D1 and 6.5) signs the artefacts. The rotation key signs rotation and revoke records, never artefacts. There is no second signing key (D10, proposed).

### 2.1 The artefact manifest `pocagi.artifacts/v1`

R0's `pocagi.release/v1` lists the web shell files. Native and store artefacts need their own signed list, because they are separate products with separate version numbers and different release timing. One manifest per **product**:

```json
{
  "schema": "pocagi.artifacts/v1",
  "product": "agent",
  "version": "0.1.0",
  "build": "20270105090000",
  "prev": "20261230100000",
  "createdAt": "2027-01-05T09:00:00Z",
  "webBuild": "20261223120000",
  "minProto": 1,
  "keyId": "3f9a1c0b7d2e44a8",
  "artifacts": [
    {
      "name": "pocagi-agent-aarch64-apple-darwin.tar.xz",
      "platform": "macos-arm64",
      "version": "0.1.0",
      "size": 4200000,
      "sha256": "<64 hex>",
      "os_sig": { "kind": "apple-notarized", "teamId": "<10 chars>" }
    }
  ],
  "sig": "<128 hex>"
}
```

Rules (same style as R0 4.1: the verifier rejects the whole manifest on any violation and never repairs it):

| Field | Rule |
|---|---|
| `schema` | Exactly `"pocagi.artifacts/v1"`. Newer or unknown values are refused, with the same `newer-schema` / `bad-schema` reasons as R0 |
| `product` | One of `agent`, `extension`, `android`, `ios`. Each product has its own floors and its own installed-build record |
| `version` | Semver string, informational and for display. **Never used for ordering** |
| `build` | 14-digit stamp, same format and same clock-bound rule as R0 7.3 (not later than local clock plus 24 h). Ordering is by `build`, as an integer, **per product** |
| `prev` | 14 digits or `null`; informational, as in R0 |
| `webBuild` | Optional. The R0 web build this product was tested against. Informational |
| `minProto` | Optional integer. The lowest web-app protocol the artefact speaks; lets the page say "update your agent" |
| `keyId` | 16 hex, must be in the active key set with role `release` (R0 6.3) |
| `artifacts[]` | 1 to 64 entries; unique `name`; sorted by `name` |
| `artifacts[].name` | The file name: `[A-Za-z0-9._+-]`, no path separators, no leading dot |
| `artifacts[].platform` | `macos-arm64`, `macos-x64`, `windows-x64`, `linux-x64`, `linux-arm64`, `android`, `chrome`, `edge`, `firefox`, `safari` or another `[a-z0-9-]` word. Taken from the target triple or extension name, or given in `--meta` |
| `artifacts[].version`, `size`, `sha256` | Semver; size in bytes (above 0); hash of the exact file served, **after** OS-level signing (section 4.1) |
| `artifacts[].os_sig` | The OS-level signature the installer must also check (section 4). `kind` is one of `apple-notarized`, `authenticode`, `apk-cert`, `store`, `none`. The build step writes `none` unless `--meta` says otherwise, so the key holder must set it for signed macOS and Windows files. The record verifier does not interpret it |
| unknown fields | Allowed and covered by the signature; verifiers ignore them (same rule as R0) |

Signed bytes: `"pocagi.artifacts.v1\0" || canon(m without "sig")`. `canon` is `src/share/canon.js`, as in R0 4.2, and the Rust verifier in the agent must be byte-identical to it (R0 open question 12). Another domain prefix keeps it from ever validating as a release, announcement, rotation or revoke record. Ed25519 uses strict verification, as in R0.

The page reads `download/artifacts.json` (`{"schema":"pocagi.download/v1","manifests":[...]}`, the signed records unchanged, one per product) with `download/SHA256SUMS` beside it (docs/release-publish.md). Only the records inside are signed: the wrapper is not, so a hostile host can leave a product out or serve an older signed record, which `installed` and `min-build` checks catch in an updater but a first-time download cannot. The record is also mirrored with the artefacts (section 3.5).

### 2.2 What reuses R0, unchanged

- **Pinned keys.** Each product compiles in `release/keys.json` (public keys only) at build time, the same file `sw.js` reads (R0 6.2). `keyId` must equal the first 8 bytes of `sha256(pk)`; a product with an inconsistent pin list refuses to verify anything (fail closed). `build.sh`-style guard: the build fails if a pinned `keyId` is in the fixture-key list (R0 6.5.1).
- **Active key set, rotation records.** Computed exactly as R0 6.3 and 6.4. Each product keeps its own `maxRotSeq`. Rotation records are fetched from `/release/keyrot-<seq>.json`.
- **Revoke records.** Verified exactly as R0 7.2 (rotation key only). See 2.4 for the one field that is missing.
- **No rollback**, the equivocation rule (same `build`, different manifest hash: refuse, keep the first, report), the floor (`MIN_BUILD`, baked into each product and raised at each release) and the clock bound: R0 7.1 and 7.3, applied per product.

### 2.3 minisign signatures and published checksums

**Not built yet:** no `.minisig` or `SHA256SUMS.minisig` is written; `SHA256SUMS` is unsigned. The one-liners of section 6 depend on this.

Companion plan rule 7 asks for minisign signatures and published checksums. Under D10 (proposed) there is no separate minisign key: the **release key is the minisign key**.

- A minisign key is an Ed25519 key. The release tooling writes a standard minisign public-key file for the release public key and a standard `.minisig` for every artefact, with the 8-byte minisign key id set to the first 8 bytes of `sha256(pk)` (our `keyId`), so the two can be matched by eye. The `.minisig` uses minisign's prehashed mode (BLAKE2b-512 over the file) and a trusted comment of `pocagi <product> <version> build <build>`.
- Purpose: anyone can check a download with the stock `minisign -Vm <file> -P <public key>` and no pocagi software. This is how the one-liners (section 6) verify.
- The **authoritative** signature is the manifest signature of 2.1. The agent's updater and the extension verify the manifest, not the `.minisig`. The `.minisig` is a second rendition by the same key for people and stock tools. Both are produced in one signing step so they cannot disagree.
- Cross-protocol note: one seed signs two formats. They are domain-separated (the manifest signs `"pocagi.artifacts.v1\0"` plus canonical JSON; minisign signs a BLAKE2b-512 digest plus its own framing), so a signature of one is not valid as the other. Whether this is acceptable to Aditya is 13.4.
- **Checksums** are published as `SHA256SUMS` (one line per artefact, the `sha256sum` format) next to the artefacts and on the download page, and `SHA256SUMS.minisig` signs it. Checksums alone are a transport check, not a trust anchor (an attacker who replaces a file replaces the checksum beside it); they are never presented as verification on their own.

### 2.4 Revocation: one gap in R0 to close

R0's revoke record names `builds` (web build stamps) and `keys`. Artefact builds are per product, so a web build stamp and an agent build stamp could collide, and "revoke build N" would be ambiguous. Proposed (needs the R0 owner's agreement, 13.7): an **optional** field in the signed revoke record:

```json
"artifacts": [{ "product": "agent", "builds": ["20270105090000"], "fallback": "20261230100000" }]
```

R0 verifiers ignore unknown fields but they stay inside the signature (R0 4.1), so the web client is unaffected. The key-revoke part (`keys`, `validUntilBuild`) already applies to every product, since it names a key and not a build.

### 2.5 What the signature does and does not give

A valid manifest and matching `sha256` give: these bytes are what the key holder released, and it is newer than what is installed. It does **not** give: the binary is free of bugs, the build machine was clean (R0 12.7 puts build-input supply chain out of scope, and this spec inherits that; section 3.4 lists what reduces it), or the OS will let it run (section 4).

### 2.6 If D10 is rejected

Then a separate minisign key exists (companion plan rule 7 as originally written). Consequences: a new role (`artifact`) in R0's key table (R0 6.1 allows only `release` and `rotation`), a second offline key and custody story, a second pin list in each product, and the extension no longer shares a root with `sw.js`. The artefact manifest, download page and update flow stay the same except for the role check. This is a spec change to R0, so it is an R0 amendment and not a C6 one.

## 3. `cargo-dist` targets and the build and sign pipeline for `pocagi-agent`

### 3.1 Targets

| Platform | Rust target triple | Archive |
|---|---|---|
| macOS Apple Silicon | `aarch64-apple-darwin` | `.tar.xz` |
| macOS Intel | `x86_64-apple-darwin` | `.tar.xz` |
| Windows x64 | `x86_64-pc-windows-msvc` | `.zip` |
| Linux x64 | `x86_64-unknown-linux-gnu` | `.tar.xz` |
| Linux arm64 | `aarch64-unknown-linux-gnu` | `.tar.xz` |

Not built in v1: Windows on ARM (runs the x64 build under emulation; native build is 13.9), 32-bit anything, musl (the later lanes need GUI and screen-capture libraries, which makes a fully static musl build impractical; C1's headless core does not, so this is revisited by C3, 13.10).

`pocagi-agent` is the binary name and the crate name (the plan's `agent/` crate). Windows archives contain `pocagi-agent.exe`. Each archive also contains `LICENSE`, `README` with the verification steps of section 6, and `VERSION` with `version` and `build`.

### 3.2 `cargo-dist` configuration (what the build lane writes)

The config lives in `agent/Cargo.toml` and `dist-workspace.toml` (cargo-dist's own files; outside `specs/`, so the later lane creates them). Points the config must carry. The exact keys depend on the cargo-dist release the lane pins; the lane checks each against that release:

- `targets` = the five triples above.
- Archives only (`tar.xz` and `zip`), checksums `sha256`. **Installer scripts generated by cargo-dist are turned off** (`installers = []`, or at most `msi` later): cargo-dist's generated shell and PowerShell installers fetch from one origin and check a checksum from the same origin, which is the pattern section 6 forbids. pocagi's installers (section 6) are written by hand and verify a signature.
- `ci = "github"` is allowed to build and upload to a **draft** release only; nothing publishes from CI (section 3.3).
- `pr-run-mode = "plan"`; release workflow triggered by a tag created by the key holder.
- Pin the Rust toolchain and the cargo-dist version, commit `Cargo.lock`, build with `--locked`, and set `SOURCE_DATE_EPOCH`. Reproducibility across runners is a goal (SHOULD, same wording as R0 4.3), not a guarantee; it is not required for signing.
- Build on the oldest supported runner per OS, so the glibc floor, macOS deployment target (proposed: the oldest macOS supported by the Rust toolchain in use) and Windows baseline are low. The values chosen go in the README and the manifest (`minOs`, unknown field, 13.10).

### 3.3 Pipeline: build anywhere, sign only where the key is

This follows R0 6.5 exactly (D1, decided): the release private key exists **only on Aditya's Mac**. CI and lanes never hold it.

```
1. build      (CI or any machine)   cargo-dist produces unsigned archives + dist-manifest.json
2. OS-sign    (owner certs, 4)      codesign + notarize (macOS); Authenticode (Windows)
3. package    (key holder's Mac)    re-archive the OS-signed files; compute sha256 of the final bytes
4. sign       (key holder's Mac)    release_manifest.mjs artifacts build, sign, page -> pocagi.artifacts/v1 + artifacts.json + SHA256SUMS
5. verify     (anywhere, no key)    release_manifest.mjs artifacts verify <record> --dir <dir>   re-checks everything against the pinned public key
6. publish    (key holder, manual)  upload to the origin /dl/ and to the mirror (3.5); then flip /dl/latest
```

- Steps 1 and 5 run without the key. Step 5 is also what the download page's CI check and any third party can run.
- `sign` re-checks the directory against the record and verifies its own output against the pinned public key before writing it (R0 6.5.2). Still to build: refusing a `build` not above the last one signed (a local monotonic file on the Mac).
- Seed handling is R0 6.5.3: macOS Keychain, then stdin, then an env var named by `--seed-env`; never a file in the repo, never a command-line argument.
- Notarization needs a Mac anyway (section 4.1), so steps 2 to 4 for macOS naturally sit with the key holder. Windows Authenticode may be done by a signing service (4.2); the signed file then comes back to the Mac for step 3.
- **Nothing publishes without Aditya.** A tag push, an upload and the `latest` flip are separate manual steps (the standing no-push, no-deploy rule extends to releases).

### 3.4 Reducing the "who built it" gap

Because the signer signs whatever bytes it is given (2.5), step 3 requires evidence that the bytes came from the tagged commit:
- GitHub artifact attestations (build provenance) from the CI run, checked by the signing script with `gh attestation verify` before signing, **and**
- a local rebuild on the Mac of at least the macOS targets, compared to the CI output (sha256 after stripping signatures) as a spot check while reproducibility is not yet guaranteed.

Whether CI builds at all, or everything is built on the Mac (slower, no attestation needed, no Linux arm64 without cross-compilation) is left for Aditya (13.3). The pipeline above works either way.

### 3.5 Where artefacts are hosted

- Primary: the pocagi origin, `https://pocagi.com/dl/…`. Not under the app scope's service-worker precache (large files; `sw.js` must not cache them).
- Mirror: a GitHub release on a repository owned by Aditya's organisation (13.6 for the name). Same files, same signatures. The download page offers it as "alternative source". Because verification is by key and not by host, the mirror needs no extra trust.
- Never the p2p path in v1 (13.8): native artefacts are not seeded by browsers.

## 4. OS-level signing

The release key is **not** what the operating system checks. The OS checks its own signatures; our key is what the installer and the updater check. Both must pass.

### 4.1 macOS: Developer ID signing and notarization (owner-provided)

- Needs an Apple Developer Program membership and a **Developer ID Application** certificate (companion plan "Needs you"). Both belong to Aditya (section 12).
- Steps: `codesign --options runtime --timestamp` with Developer ID, submit to `notarytool`, staple the ticket where the container supports it (a bare binary in a tar.xz cannot be stapled; Gatekeeper then checks online. A `.dmg` or `.pkg` can be stapled. Format choice is 13.11; v1 default is the tar.xz plus the one-liner).
- Hardened runtime with only the entitlements the agent needs. Screen Recording and Accessibility are **TCC** permissions the owner grants once (companion plan); they are tied to the code-signing identity, so every release must keep the same Developer ID team, or every owner has to re-grant. This is a reason not to switch certificates casually.
- Files fetched with `curl` carry no quarantine attribute, so Gatekeeper does not look at them; files downloaded by a browser do. Therefore our own verification (section 6) cannot rely on Gatekeeper, and notarization is for the browser-download path and for the updater's check (7.4).
- The manifest records `os_sig = {kind:"apple-notarized", teamId}`; the installer and updater check `codesign --verify --strict` and that the team id equals the pinned one.

### 4.2 Windows: Authenticode (owner-provided)

- Needs a code-signing certificate (OV or EV). EV and recent OV rules require the key on a hardware token or an HSM/cloud signing service, which affects where step 2 of 3.3 can run. Which certificate type and service is Aditya's call (section 12, 13.5).
- `signtool sign /fd SHA256 /tf <timestamp server>` on `pocagi-agent.exe` (and the `.msi` if one is ever added). SmartScreen reputation builds over time with an OV certificate; EV removes the initial warning. The page says plainly that a warning may appear until reputation exists, and that the signature check of section 6 is what to rely on.
- `os_sig = {kind:"authenticode", subject:"<certificate subject>"}`; the installer runs `Get-AuthenticodeSignature` and compares the subject; the updater does the same through `WinVerifyTrust`.

### 4.3 Linux

No platform signature. The release signature (2.1, 2.3) is the only one. `os_sig = {kind:"none"}`. Package-manager formats (`.deb`, `.rpm`, a Homebrew tap, winget, scoop) are not in the plan and not specified here (13.13); if added, they are extra sources for the same signed bytes and must not become a second trust root.

### 4.4 Order matters

OS-sign first, then hash and release-sign (3.3). The release signature covers the bytes the user receives, including the OS signature. Signing in the other order would break the OS signature or leave the release signature covering a different file.

## 5. The `pocagi.com/download` page

### 5.1 Where it lives and what it can and cannot guarantee

The page is a static page in the app scope (a build output of `build.sh`, like any other file), so on every visit after the first it is served by `sw.js` and checked against the signed release manifest (R0 10.6.1, D5). It reads the artefact manifests at runtime from `/dl/`. Honest limits:

- **First visit, or a compromised origin:** the page is whatever the origin serves. A hostile origin can show a different key, different links or a "verified" badge. R0 12.2 already accepts this for `sw.js`; the download page inherits it. So the page's own client-side check (below) protects against a tampered CDN or artefact link, **not** against a hostile page. The real check happens outside the page, in the installer (section 6), against a key the user can cross-check somewhere else (5.5).
- The page therefore never says "verified" on its own authority. It shows facts and instructions.

### 5.2 Detection

Ordered, with fallbacks. Detection only chooses a default; every platform is always listed.

1. `navigator.userAgentData.getHighEntropyValues(["platform","architecture","bitness"])` where it exists (Chromium: gives macOS arm vs x64, Windows, Linux, and arm vs x86).
2. Else parse `navigator.userAgent`: `Windows`, `Linux` plus `aarch64`/`arm64` or `x86_64`, `Android`.
3. **Safari and Firefox on macOS report an Intel user agent on Apple Silicon**, so architecture there is unknown. The page then offers both Mac downloads with a one-line way to tell (`uname -m` prints `arm64` or `x86_64`; Apple menu, About This Mac). A WebGL-renderer hint ("Apple GPU") may pre-select Apple Silicon and is labelled "guess".
4. iPad and iPhone: `Macintosh` plus `navigator.maxTouchPoints > 1` is an iPad; show the iOS section (9.3), not a Mac download.
5. Android: show the Android section (9.2).
6. Windows on ARM: show the x64 build with a note that it runs under emulation (13.9).
7. Unknown, bot, or **no JavaScript** (`<noscript>`): the full table of all platforms, no default.

The page also states which download is for the machine that will be controlled, because a phone visitor is usually installing for a different machine than the one they hold ("install on your computer; use this phone as controller").

### 5.3 Contents

- A table: platform, architecture, file name, size, `sha256`, links to the archive, `.minisig`, and the manifest. A link to the release public key file (`minisign.pub`) and its **fingerprint** (the `keyId` plus the full `sha256(pk)` in groups of four hex digits).
- The install one-liners of section 6, per OS, with a "copy" button, and the same steps written out as plain commands for people who do not want a script.
- What the agent will and will not do on install (5.4), what permissions the owner is asked for, and a pointer to the audit log and the kill switch.
- The store links for the extension and the apps (sections 8 and 9), as the only supported way to get those.
- "Verify first" section: how to check the signature by hand, how to compare the fingerprint, and what to do if it does not match ("stop; report it").
- Whether the page is shown to all visitors or only to signed-in ones is open (13.1).

### 5.4 Install behaviour promised on the page (safety rule 6)

- **No silent install.** The installer is interactive: it prints what it will do and asks for a yes. There is no `--quiet`, `--yes` or MSI `/quiet` in v1.
- **No autostart by default.** The installer registers nothing with launchd, systemd, the Windows Run key, a Windows service or the Startup folder. Autostart is a separate explicit command, `pocagi-agent autostart enable`, which says what it will register and asks first, and `autostart disable` removes it.
- **No admin, no sudo.** It installs per user (`~/.local/bin/pocagi-agent`, `%LOCALAPPDATA%\Programs\pocagi\`, `~/Applications/` or `~/.local/bin` on macOS). It does not edit shell profiles or the system PATH; it prints the one line the user can add.
- No telemetry at install. The agent's first start has no grants except the owner's own device (companion rule 9).

### 5.5 Out-of-band key check

The one fact that cannot come from the page is the key. Ways for a user (or a careful reader) to cross-check it without trusting the page, all of which the spec asks for but none of which decides the others:
- the fingerprint printed in the pocagi source repository (`release/keys.json`, and the README), which a hostile origin does not control;
- a DNS TXT record with the fingerprint (needs DNS access, section 12);
- the extension, once installed from a store, which carries the key inside its package (8.2) and can display it on the page that hosts the download;
- the web app's own `sw.js` pins (visible in its source).

## 6. Install one-liners that verify before running

### 6.1 Rules

1. **No `curl … | sh` and no `irm … | iex`, in any form, anywhere** (page, README, docs, error messages). Nothing is executed until a signature has been verified against a pinned public key.
2. Everything downloaded goes to a file in a fresh directory first. Scripts are run by path, after verification.
3. The pinned public key is printed **in the command** (so a reader can see it and compare it with 5.5), not fetched at run time.
4. The verifying tool is `minisign` (stock, packaged by Homebrew, apt, winget, scoop, and others). If it is missing the command stops and says how to install it. It never falls back to "skip".
5. A mismatch, a missing file or an unknown key stops with a non-zero exit and deletes the download.

### 6.2 macOS and Linux

Shown on the page with the detected `<target>` filled in (the key and version are filled from the manifest):

```bash
d=$(mktemp -d) && cd "$d" &&
curl -fsSLO https://pocagi.com/dl/<version>/install.sh &&
curl -fsSLO https://pocagi.com/dl/<version>/install.sh.minisig &&
minisign -Vm install.sh -P <PUBLIC KEY> &&
sh install.sh
```

`&&` chains mean `sh install.sh` runs only if `minisign -V` succeeded. `install.sh` is small (a few dozen lines, readable on the page), is itself signed by the release key, and does only this:

1. Detect OS and architecture itself (does not trust the argument).
2. Download the archive, its `.minisig` and the artefact manifest into a temp directory.
3. `minisign -Vm <archive> -P <PUBLIC KEY>`; also check the archive's `sha256` against the manifest, check the manifest signature if `pocagi-agent verify-manifest` is already installed (an update) and otherwise rely on the `.minisig`.
4. Check the platform signature where one exists (macOS `codesign --verify --strict` and the pinned team id).
5. Print the install path and ask for confirmation.
6. Unpack, `chmod`, move into place, run `pocagi-agent --version`. Print how to start it and how to enable autostart (it does not enable it).
7. Refuse to **downgrade**: if an installed `pocagi-agent` reports a newer `build` than the archive's manifest, stop (13.14 for a manual override).

The same steps are also written out as plain commands, so anyone can skip the script and do them by hand.

### 6.3 Windows (PowerShell)

```powershell
$d = Join-Path $env:TEMP ("pocagi-" + [guid]::NewGuid()); New-Item -ItemType Directory $d | Out-Null; Set-Location $d
Invoke-WebRequest https://pocagi.com/dl/<version>/install.ps1 -OutFile install.ps1
Invoke-WebRequest https://pocagi.com/dl/<version>/install.ps1.minisig -OutFile install.ps1.minisig
minisign -Vm install.ps1 -P <PUBLIC KEY>; if ($LASTEXITCODE -ne 0) { throw "signature check failed" }
.\install.ps1
```

`install.ps1` does the same steps as 6.2, and for step 4 runs `Get-AuthenticodeSignature` on the extracted `pocagi-agent.exe` and compares the signer subject to the pinned one. It is itself not Authenticode-signed (a signed script would make the signature, not the key, the root); the minisign check is what gates it. The page also gives the no-script version (`Get-FileHash` plus `minisign -V`).

### 6.4 What the one-liners cannot do

- They cannot protect a user whose page was swapped by a compromised origin (5.1): the attacker would put their own key and script in the command. The key cross-check (5.5) is the defence.
- `minisign` has to be obtained from somewhere. That is a bootstrap step (package manager, with its own signatures). A small pocagi-owned verifier binary was considered and not specified (13.4).

## 7. Update flow for the native agent, and the R0 no-rollback rule

### 7.1 Principles

- The agent never updates itself **silently**. It checks, tells the owner, and applies only after the owner approves in the agent's own window (companion safety rule 1 applies to updates). There is no MCP tool, no localhost message and no swarm message that applies an update; the browser, the LLM and relays cannot approve one.
- Checking is separate from applying. Whether checking is on by default is 13.12 (default used: on, notify-only, with one setting to turn it off; it contacts pocagi.com about once a day and sends nothing but the request).
- Version ordering is by `build` per product (2.1), never by `version`.

### 7.2 Check

1. Fetch `https://pocagi.com/dl/artifacts-agent.json` (and then, if present, the newest `keyrot-*` and `revoke-*` records, R0 6.4 and 7.2). Cap sizes (1 MiB manifest, 4 KiB records).
2. Verify exactly as a client verifies an R0 manifest: shape and limits, signature by an active `release` key, `build > installedBuild`, `build >= MIN_BUILD`, not revoked, not later than clock plus 24 h, and equivocation handling (R0 7.1).
3. Select the entry whose `target` matches the running binary's compiled-in triple. The agent never picks by what a server says about the running OS.
4. If the manifest sets `minProto` above what the running web app speaks, or the other way round, the page says so (an agent too old for the page's protocol is told to update; a page too old is told to reload).

Revoke and rotation records are also read at start, and the agent keeps working off the last good state when pocagi.com is unreachable (it never fails open to "accept something unverified").

### 7.3 Apply

1. Show a window: version, build, release notes (text, from the signed manifest field `notes`, 13.15), signer `keyId`, what will be replaced. Buttons: Update now, Later, Skip this build.
2. On yes: **Pause all** (the kill switch, companion rule 4) ends live shell and computer-use sessions after warning the owner, so no command runs on a half-replaced binary.
3. Download to `<state>/staging/<build>/` over HTTPS, from the origin first, the mirror second; size capped to the manifest `size`; hash checked while streaming; any mismatch deletes it.
4. Verify the platform signature (4.1, 4.2) and that it is the pinned team or subject. **Both** the release signature and the OS signature must hold. A stolen release key alone then cannot produce an accepted macOS or Windows update (it would also need the Apple or Microsoft certificate). Linux has only the release signature (so is weaker; 10.2).
5. Swap atomically: write the new binary next to the old one, rename into place (Windows: rename the running executable aside, then move the new one in; the old file is deleted at next start). Keep the previous binary once as `pocagi-agent.prev` for a failed start (7.5).
6. Restart; the new binary checks itself (`--version`, state store opens, pinned keys consistent), then resumes. Grants and audit log are in the state directory and survive; the OS-level permissions on macOS survive because the Developer ID team is unchanged (4.1).
7. Only after a successful start does `installedBuild` move up (the same rule as R0 10.5: staging is not switching).

An optional **cooling-off** (apply no sooner than N hours after publication unless the release is flagged as a security fix) would let a bad update be revoked before many agents take it. Proposed, not decided (13.16).

### 7.4 No rollback (R0 7.1) applied to the agent

- The agent keeps `installedBuild` (floor), `maxRotSeq` and revoke records in its state directory, and `MIN_BUILD` and `REVOKED` compiled in.
- It **never accepts** a manifest older than `installedBuild`, and the installer (6.2 step 7) never installs an older archive over a newer agent. A server that replays an older signed manifest, or a download page pointing at an older archive, is refused.
- **The one exception is R0's revoke fallback** (R0 7.2): if the installed build is revoked, or was signed by a key now refused for that build, the agent goes to the newest retained non-revoked build at or above `MIN_BUILD` if it has one (`pocagi-agent.prev` and at most one more). If none is usable it stops running privileged tools, goes to "paused", and tells the owner to reinstall from the download page. This is the only way `installedBuild` goes down.
- **Local crash recovery is not a rollback in this sense** (13.17): if the new binary fails its start check (7.3 step 6) it is not trusted, `installedBuild` stays at the old floor, the previous binary is restarted, and the failed build is marked "failed" so it is not retried until a newer build exists. This keeps a bad update from leaving the owner with no agent. The floor never moves down in this path. A wording check with the R0 owner is 13.17.
- The brick-by-big-number problem (R0 7.3) applies per product and is blocked by the same clock bound, the "staging is not switching" rule, and the revoke fallback.

### 7.5 Agents that were offline a long time

An agent that has been off past one or more rotations can still verify builds signed by a key that its pins or a record it has seen retire with a `validUntilBuild`. If the rotation key itself changed (R0 12.3: only an origin deploy of a new pin fixes it), the agent cannot follow; it says so and sends the owner to the download page to reinstall. This is the native counterpart of "clear the cache and reload".

### 7.6 Revocation reaches the agent

- Polled with the update check (7.1) and at start.
- The agent also joins the swarm later (C4); revoke records are small and signed and can arrive by gossip as for web clients (R0 8.4), under the same size and rate limits. This is not specified here beyond "C4 must carry them" (section 11).
- On a revoked running build: Pause all, do not accept new sessions, show a banner, and offer the update. Existing grants are kept, not deleted.

## 8. Browser extension

### 8.1 Matrix

| Browser | Manifest | Background | Distribution | Notes |
|---|---|---|---|---|
| Chrome | MV3 | Service worker | Chrome Web Store | Offscreen document available for WebRTC while the browser runs |
| Edge | MV3 (the Chrome package) | Service worker | Edge Add-ons (separate account and review) | Same package, separate submission |
| Firefox | MV3 | **Event page** (non-persistent background script), not a service worker | addons.mozilla.org (AMO), listed | Source-code submission for bundled or minified code; different manifest keys. WebRTC in a background page is available; an offscreen document is not |
| Safari (macOS, iOS, iPadOS) | Safari Web Extension | Per-OS limits | App Store, through an Xcode app wrapper (`safari-web-extension-converter`) | Needs the Apple Developer account; native messaging only goes to the containing app, not to a standalone binary |

One source tree, one build per browser; a small per-browser overlay for manifest keys and APIs. Exact manifest keys and API availability (for example `offscreen` reasons, `cross_origin_*` manifest keys, `browser_specific_settings`, Firefox data-collection declarations) change between browser releases; **R5-ext checks each against the current store documentation** and this spec's claims about them are "verify".

### 8.2 What the extension does (from the plan, 9.1)

1. **Pins the release key outside the origin.** The package contains `release/keys.json`. The key therefore reaches the user through the store review, not through pocagi.com.
2. **Checks `sw.js` against the signed manifest.** R0 says `sw.js` is *not* a manifest file (R0 4.3, 10.9), so today there is nothing to check it against. Needed: the signed release manifest gains an **optional signed field** `sw: { sha256 }` for the exact `sw.js` bytes served at that build (R0 ignores unknown fields; they are covered by the signature, R0 4.1), and `build.sh` produces `sw.js` before the manifest is signed (the worker does not contain the manifest hash, so there is no circularity). This is an R0 and R1-build change (13.7). Limit, stated plainly: an origin can return different bytes to the extension's own `fetch` than to the browser's service-worker update check (cloaking by headers or request pattern), so this check **raises the cost of an attack and catches careless ones**; it is not a proof. The stronger path is 8.2.3.
3. **Boots offline with a local boot page.** The extension carries a verified copy of the shell (the same files and hashes as the manifest) and serves `chrome-extension://<id>/boot.html`, so a first visit works with pocagi.com down or blocked, and in a profile that has never visited. On that path the origin's `sw.js` is not in the trust path at all. Two open problems are recorded rather than hidden:
   - The extension origin is **not** `https://pocagi.com`; IndexedDB, OPFS, caches, and any model downloads or documents the user already has at pocagi.com are on another origin and not visible here (13.18).
   - The shell needs cross-origin isolation (`SharedArrayBuffer`, wasm threads; R0 section 11 for the headers). Whether an extension page can be made `crossOriginIsolated` in each browser, and with WebGPU, must be tested by R5-ext. If it cannot, the boot page cannot run the app and the extension reduces to items 1 and 2 plus a "open pocagi.com from verified shell" helper.
4. **Seeding while the browser runs** (R5-seed's browser half): an offscreen document (Chrome, Edge) or the background page (Firefox) can hold WebRTC channel 2. Opt-in, caps and meter as in R0 9.5. Sleep and background throttling make this unreliable, as R0 constraint 5 says.
5. **Bridge to the native companion** over native messaging (Chrome, Edge, Firefox), so the browser LLM gets shell and desktop tools without the localhost WebSocket. Not on Safari (the Safari extension cannot reach a standalone native binary).

### 8.3 Permissions (minimal, each one justified by R5-ext)

| Permission | Why | Notes |
|---|---|---|
| host `https://pocagi.com/*` | the `sw.js` check and the boot-to-origin handoff | No `<all_urls>`, no other hosts |
| `storage` | installed build, trust store (floors, `maxRotSeq`, revoke records) | |
| `alarms` | periodic check | |
| `offscreen` (Chrome, Edge) | WebRTC for seeding | Allowed reasons are an enumerated list; confirm one fits (`WEB_RTC`), or seeding falls back to "while a pocagi tab is open" |
| `webNavigation` (optional) | send a navigation to pocagi.com that fails offline to the boot page | Filtered to the pocagi host. Alternative with no extra permission: a toolbar button or omnibox keyword |
| `nativeMessaging` (**optional**, requested at pairing time) | talk to `pocagi-agent` | Requested only when the user turns on the companion link, not at install |
| **Not requested** | `webRequest` blocking, `tabs`, `cookies`, `history`, `downloads`, `declarativeNetRequest` rewriting of other sites, content scripts on other sites | A reviewer should see a short list |

### 8.4 Store review risks

- **Remotely hosted code (Chrome and Edge MV3).** MV3 forbids executing code that is not in the package. A boot page that downloads wasm or JS and runs it after hash checking is in a grey area; a hash does not make it "in the package". The conservative design is that the shell copy is **bundled in the extension package** for each release and the extension is updated through the store. Cost: store review delay (days) means the extension's shell lags the web build, which is acceptable because it is a floor and a fallback, not the way updates are delivered. A package of about 70 MB (R0 section 2) may also be over a store's comfort or hard limit (13.19: check limits; AMO's package limit is a likely constraint).
- **Single purpose and user-visible behaviour.** The listing must describe one purpose; shell and desktop control through a native companion is a high-scrutiny area (`nativeMessaging`, remote-control semantics, wasm blobs). Prepare plain-English justifications and a demo video.
- **Firefox AMO** requires the full source and build instructions for anything bundled, minified or compiled (the wasm shell too). The R1 reproducibility work helps. Review can take days.
- **Safari / App Store:** an extension must ship inside an app with real functionality; guideline 4.2-style "wrapper" rejections apply. App review is human and strict.
- **Store re-signing:** Chrome, Edge and Firefox re-sign what they publish, so the store package is not signed by the release key and users cannot check a store install against it. The release key signs the **source zip as submitted** (an `extension` manifest entry, with `os_sig.kind = "store"`), for reviewers, sideloaders and anyone comparing a store listing to what we submitted. Users of the store version rely on the store ID and on the extension's own check of the shell.
- **Account takeover** is a distribution risk (section 10.4): a hostile update to the extension is the one thing the pinned key cannot stop, because the extension itself is the verifier.
- **Policy churn.** Each store has changed its rules for extensions in the last years; every submission re-checks the current policy.

## 9. Mobile

D9 (proposed): Android gets a companion app (seeding plus sandboxed shell). iOS is controller and approver only. The limits behind that:

### 9.1 What each OS allows

| Capability | Android | iOS / iPadOS |
|---|---|---|
| Run a shell | Yes, **only as the app's own user**: the system `sh` and binaries shipped in the APK. Android 10 and later block executing files from app-writable storage, so tools must come as native libraries in the APK, which is how Termux-style apps are constrained | **No.** Apps cannot start arbitrary processes, `fork` or `exec`; the App Store forbids downloading executable code (guideline 2.5.2) |
| Read and write other apps' files | No (scoped storage; a folder the user picks through the system picker) | No |
| See the screen and drive other apps | Only through an **Accessibility Service** (and MediaProjection for capture), both heavily restricted by Google Play policy | No. There is no API for one app to control another |
| Background seeding | A **foreground service** with a visible notification; Android 14 and later require a declared service type, and some types have time limits on Android 15 (check the current limits for `dataSync` and for `specialUse`, which needs a Play declaration). Wi-Fi only is detectable (`ConnectivityManager`) | **No** background networking for long-lived peers. Foreground only |
| Approval notifications | Firebase push, or a foreground service | APNs only; needs a server-side sender (13.20) |
| Keys | Android Keystore; Ed25519 support varies by API level, so the identity key may be a software key protected by Keystore wrapping | Secure Enclave is P-256 only, so the Ed25519 identity key (lane I) lives in the Keychain, not the Secure Enclave |

### 9.2 Android companion (D9)

- Does: pairs as a swarm peer, seeds release chunks (foreground service, Wi-Fi only, caps as R0 9.5), runs a **sandboxed shell** limited to the app's private files and an allowed folder the user picked, acts as controller and approver for other paired machines, shows live view.
- Does not (in v1, per D9): control other apps through an Accessibility Service. That is a separate decision with a Play policy risk (13.12); nothing in this spec adds it.
- Shell sandbox: same policy engine as the native agent (C2 roles and approval); the folder jail is the app sandbox, and the docs say, as for desktop, that it is not a security boundary for arbitrary shell.
- **Distribution:** Google Play (Play App Signing) and a direct APK from `/dl/` for people without Play. Android requires every update to be signed by one app signing certificate, which is **not** the release key. D10 is met this way: the release key signs an `android` manifest entry containing the APK's `sha256` and the **fingerprint of the Android signing certificate** (`os_sig = {kind:"apk-cert", certSha256}`). A downloader checks the manifest signature, then `apksigner verify --print-certs` against that fingerprint, then the file hash. The Android signing keystore is a second secret that needs the same offline handling as the release key (it cannot be rotated like ours: losing it ends the update chain except through Play's key-upgrade flow). It is Aditya's to create and guard (section 12).
- Play review risks: strict rules on remote-control and shell apps, foreground-service declarations, the user-data and permissions forms, and (for new personal developer accounts) closed-testing requirements before production (check the current numbers).

### 9.3 iOS controller and approver (D9)

- Does: holds a paired identity, shows approval requests from agents (companion rules 1 and 8: the phone is a place where approval happens outside the browser), shows live view, can take over the pointer and keyboard of a paired desktop, lists paired devices and the audit log.
- Does not: seed, run a shell, or touch other apps. It cannot serve release chunks while backgrounded, so R0 9.5 "unknown means do not serve" is met by not serving at all.
- Approvals when the app is not in the foreground need push (APNs), and pocagi has no push server. That is the biggest open product question for iOS (13.20). Options exist (a small relay holding an Apple push key; local notifications only; approving only while the app is open) and none is chosen here. The safety property must hold in all of them: the **approval signature is made on the phone with the paired key**, and a push message only says "something is waiting"; it carries no command text that could be forged.
- **Distribution:** App Store, with TestFlight for early users. Apple signs the binary, so the release key signs no iOS binary. For D10 the iOS app pins the release keys, verifies the artefact manifests only for display ("agent X is out of date"), and nothing else depends on them. The page links to the store, never to a direct file.
- App Review risks: a pure web wrapper is rejected, so it needs native pairing, approval and live view; remote-control apps are accepted when they show clearly what is controlled and use consent flows (guideline wording to be checked at submission).

### 9.4 Safari on iPhone and Mac

The Safari extension (8.1) runs on iOS but with the platform's extension limits: no background WebRTC, no native messaging to a desktop binary. On iPhone it is a convenience (key pinning, boot page, check), not a node.

## 10. Threat model for distribution

Inherits R0 section 12 and its out-of-scope list (12.7). "Key" means the release key; "pins" are the public keys compiled into each product.

### 10.1 Compromised download page or CDN

| Attack | What it can do | Defence | Residual |
|---|---|---|---|
| CDN or VPS swaps an **artefact** or `.minisig` | Serve a tampered binary | The one-liner and the updater verify the signature against the pinned key before running or applying; the mirror is the fallback | None for a user who runs the check; a user who downloads by hand and does not verify is exposed |
| Swaps the **manifest** | Point at an old build or another file | Signed; the build floor and the revoke list refuse it | None beyond a denial of service |
| Swaps `install.sh` or `install.ps1` | Run arbitrary code at install | The script is signed and checked before it runs (6.2); the command contains the key | A user who copies the command from a hostile page runs the attacker's command (next row) |
| **Hostile page or origin** (the page itself is replaced) | Show a different key, different commands, or a fake "verified" badge | Only outside checks: the fingerprint in the repo (5.5), a DNS TXT, an installed extension, the key inside already-installed software. Returning visitors have the page checked by `sw.js` against the signed manifest (R0 D5) | **First visit and a fully hostile origin are undefended**, as R0 12.2 says for `sw.js` |
| Page JS misreports a failed check | Tell the user a bad file is fine | The page never claims "verified"; the check that matters runs in the installer | A user who ignores the installer's failure |

### 10.2 Stolen key

Worse than for the web app: a stolen release key can sign an **agent** update, which gives code execution, with shell and screen access, on every agent that accepts it.

| Key | Effect | Response |
|---|---|---|
| Release key stolen | A forged agent, extension (source zip) or Android manifest | macOS and Windows agents also require the OS signature with the pinned team or subject (7.3 step 4), so a forged update also needs an Apple or Microsoft certificate. The owner approval step (7.3) and the optional cooling-off (13.16) give time. Response is as R0 12.3: rotation key signs a revoke with `validUntilBuild` and a rotation record that adds the new key; the origin and the mirror serve both; the next release compiles the new pin and the revoke list. Exposure window as in R0: from theft to when an agent sees the record; offline agents stay exposed. **Linux agents have no second signature** and rely on release key plus owner approval |
| Rotation key stolen | The attacker can add keys and revoke good ones | Not recoverable by records, by design (R0 12.3): needs a new binary and a new pin, delivered by reinstall. Agents that cannot follow tell the owner (7.5) |
| Apple or Microsoft certificate stolen | Attacker can produce an OS-valid binary but not a release-signed one | Revocation is by Apple (Developer ID) and the certificate authority, outside our control and slow. Agents still refuse it, since the release signature is missing. Rotate the certificate and ship it in the next manifest's `os_sig` |
| Android keystore stolen | Attacker can sign APK updates Android will install over ours | Play and the manifest's `certSha256` do not help against a stolen cert; disclose, rotate through Play's key-upgrade path, publish a revoke |
| Store account stolen | Hostile extension or app update | Section 10.4 |

### 10.3 Typo-squatted package or extension

| Attack | Defence |
|---|---|
| Fake `pocagi-agent` on crates.io, npm, PyPI, Homebrew, winget, Docker Hub or an AUR | Reserve the names we can (section 12); the page lists the only supported sources; the agent's `--version` prints the build and `keyId` so a user can compare with the page |
| Fake extension or app in a store (`Pocagi`, `Pocagi AI`) | The extension and app IDs are printed on the page and in the repo; links go to the exact store URL; report impersonation through each store |
| Look-alike domain (`pocagi.co`, `pocagi.app`, homoglyphs) | Register the likely ones (12) and say on the page that the only download host is `pocagi.com`; any installer script contains the full domain; the signature check does not care about the host, so a mirror or look-alike host serving unsigned or wrongly signed files fails verification |
| A fake `minisign` | Install from the OS package manager; not our scope beyond saying so (6.4) |
| A **correctly signed** copy of an old, vulnerable build served by an attacker | The floor and revoke list refuse it in the agent and the installer (7.4); the extension and the web client apply the same R0 rule |

### 10.4 Malicious update

| Source | Defence | Residual |
|---|---|---|
| Hostile update to the native agent (origin, mirror, MITM) | Signature plus OS signature plus owner approval plus no-rollback and floor (section 7) | Stolen release key and a stolen OS certificate together; or the owner approving blindly |
| Compromised CI or build machine | Signing only on the Mac, provenance attestation checked, local rebuild spot check (3.4); the signer sees diffs of artefact hashes from build to build | A clean-looking build of malicious source (R0 12.7: build-input supply chain is out of scope, only reduced) |
| Hostile **extension** update through a compromised store account | Store account 2FA and (where offered) publishing delays and "verified uploader" settings; the extension's permissions are small, and it never executes remote code (8.4) | The extension is the verifier, so a hostile extension can skip checks. The store sits above our key |
| Hostile **app** update (Android, iOS) | Play and Apple controls, Android signing continuity, manifest `certSha256` | A stolen developer account |
| Hostile update that replays an old build to reintroduce a bug | No-rollback (7.4) | Offline agents see only what they last saw |

### 10.5 Weaknesses to state, not hide

1. First-install trust on a hostile origin (10.1) and the dependence on one signing key for three product families.
2. Linux has no OS signature, so a stolen release key is more serious there.
3. The extension's `sw.js` check can be evaded by an origin that cloaks (8.2).
4. Update checking contacts the origin, exposing the IP and the installed `build`; the same exposure as R0 12.6.

## 11. What each later lane must build

Lane names are the plan's where it has one (S6, R5-ext, R5-seed, R5-sign, R6-*). `C9` and `S6-download` are placeholders for pieces the plan names only loosely; main assigns the final names.

| Lane | Builds | Depends on | Done when |
|---|---|---|---|
| **R1-verify follow-up (R0 owner)** | The R0 amendments of 13.7: `sw` field in the manifest, `artifacts` in the revoke record; shared test vectors for `pocagi.artifacts/v1`, including byte-identical canon output for Rust | R0, this spec | Verifier tests cover artefact manifest, sw hash, revoke with artefact builds |
| **C1-agent-core (running)** | Embed `version` and `build` (a build-time constant), a `--version` that prints both and the pinned `keyId`s. No other change | — | `pocagi-agent --version` prints them |
| **C2-policy (running)** | Nothing for C6. Update approval must be a role-gated, window-only action: the approval queue must carry an "update" request type that cannot be raised or approved by a remote caller | — | A test that no MCP tool or remote peer can approve an update |
| **S6-dist-config** (companion plan S6, part 1) | `agent/Cargo.toml` and `dist-workspace.toml` of 3.2; GitHub Actions workflow to a draft release; the `README`, `VERSION` and `LICENSE` in archives | C1 builds | CI builds all five targets and uploads unsigned archives plus `dist-manifest.json`; no release is published |
| **R5-sign** (plan; `build`, `sign`, `verify`, `page` and `SHA256SUMS` built, the rest open) | `scripts/artifact_manifest.mjs` with `build`, `sign`, `verify`, `announce` as R0 6.5.2 for the release manifest; the `.minisig` and `SHA256SUMS` writers; fixture keys only; guard against fixture `keyId` in production pins; the signer's monotonic-build file; the Mac-side wrapper that checks CI provenance (3.4) | C6 spec, R1 tools | Fixture-key signed artefacts verify with `minisign -V`, with `artifact_manifest.mjs verify`, and with the Rust verifier; tamper, older build, wrong key and unknown schema are refused |
| **C9-update** (new; Rust, in `agent/src/update.rs`) | The Rust verifier of 2.2 (canon-identical to JS, pinned keys from `release/keys.json`, active set, rotation, revoke, floor, clock bound, equivocation); the check, the approval request, the apply and swap of 7.3, `pocagi-agent.prev`, the revoke fallback and "paused" state, the OS-signature checks of section 4 | C1, C2, R5-sign vectors | Unit tests on the shared vectors; an apply test with a fixture key over a temp directory; rollback and revoke fallback tests; a test that an older manifest and an older archive are refused |
| **S6-download** (new; the download page) | `download.html` and script (detection of 5.2, tables, one-liners with the key filled from the committed `keys.json`), `install.sh`, `install.ps1` and their tests: the detection matrix (user agents), the one-liner contains no pipe-to-shell, install script refuses a bad signature, refuses a downgrade, never writes autostart entries | R5-sign | Detection tests per platform; script tests in a temp HOME with fixture-signed archives; a static check that fails if any page text contains `\| sh`, `\| bash`, `iex` or `Invoke-Expression` |
| **R5-ext** (plan) | The extension of section 8, including the verified shell copy, the `sw.js` check, offscreen seeding, permissions list, per-browser builds, and store listing text | R0, the `sw` field (R1 follow-up), R5-sign | The extension boots a test shell with a blocked origin, refuses a wrong-key or tampered `sw.js` fixture, and the permission list equals 8.3 |
| **R5-seed** (plan) | Native seeding, reusing channel 2 (R0 section 9); the extension's seeding hook | C4 transports | Caps and meter as R0 9.5/9.6 |
| **C4 (Wave 3)** | Carry revoke and rotation records over the swarm (7.6) | C0 | A revoke record reaches an agent by gossip in an integration test |
| **R6-android, R6-ios, R6-safari** (plan, Wave 6) | Apps of section 9 | C4, D9 confirmed | Per section 9; Play and App Store submissions prepared but **not** sent without Aditya |
| **Review lane** (R4-review's companion) | A security review against section 10 | the above | Written up like `W4-security-review.md` |

Constraints for all: no lane holds a private key; CI never signs; nothing is published, pushed or uploaded to a store by a lane; the GUI and platform-signing steps (notarization, Authenticode, Xcode, store consoles) run on the Mac or by Aditya, since main has no GUI.

## 12. Items that need Aditya

| Item | Needed for | Notes |
|---|---|---|
| **Confirm D8, D9, D10** | everything | Proposed only. D10 decides whether there is one signing key |
| Confirm the release **public** key and publish its fingerprint (repo README and `release/keys.json`, optionally a DNS TXT) | 5.5 | The private key never leaves the Mac (R0 D1) |
| Apple Developer Program membership, a Developer ID Application certificate, a notarization credential (an API key or an app-specific password for `notarytool`) stored in the Mac keychain | macOS signing; the Safari and iOS apps | Same account covers the Safari wrapper, iOS and TestFlight |
| Windows code-signing certificate (OV or EV, or a cloud signing service) and where it will sign | Windows signing | Type and hardware-token rules decide whether signing happens on the Mac side or elsewhere |
| Chrome Web Store developer account; Microsoft Edge Add-ons (Partner Center) account; AMO (Firefox) developer account | Extension | Each has its own identity verification, possibly a fee, and 2FA that must be on |
| Google Play developer account, Play App Signing choice, the **Android signing keystore** (create and back up offline) | Android | Losing it breaks updates |
| Apple Developer account for the iOS app, and a decision on approval push (13.20) | iOS | A push server needs an Apple push key |
| **DNS** for pocagi.com: optional `dl.` subdomain if downloads move off the main host; an optional TXT record with the key fingerprint; (R4 separately needs DNSLink) | 3.5, 5.5 | I changed no DNS and assume none until told |
| A GitHub organisation and repository for the mirror, with 2FA and branch and tag protection | 3.5, CI | Releases publish only by Aditya |
| Name reservations: `pocagi-agent` on crates.io and other registries, a Homebrew tap, winget and scoop identifiers if used, store and package IDs (`com.pocagi.*`, bundle IDs), the extension listing names, defensive domains | 10.3 | Cheap, hard to undo later |
| Where artefacts are built (CI or Mac) | 3.3, 3.4 | 13.3 |
| The decision on whether the public sees the download page (13.1) | 5 | From the companion plan |
| Permission to run a first real release; nothing is built or published until then | all | Plan section 9.1 |

## 13. Open questions

None of these is decided by this spec. Each says what the spec used meanwhile.

1. **Who is offered the download?** All visitors, or only after sign-in (companion plan, "Needs you")? Used: the page is public; nothing in it is hidden behind sign-in.
2. **D8, D9, D10** are proposed in the plan. Used as proposed; see section 1.
3. **Where do the artefacts get built?** CI with provenance and a Mac spot check, or all on the Mac? Used: either works; 3.4 describes the CI case.
4. **One seed, two formats, and the bootstrap verifier.** May the release seed also produce minisign-format signatures (2.3)? And is a tiny pocagi-owned verifier binary wanted, so users need not install `minisign` (6.4)? Used: stock `minisign` is required; no custom verifier.
5. **Windows certificate type and signer** (OV, EV, or a cloud service). Used: unspecified.
6. **Mirror host name and the organisation** for it (3.5).
7. **R0 amendments** this spec needs: the optional `sw: {sha256}` field in the release manifest (8.2), and the `artifacts` field in the revoke record (2.4). R0 says `sw.js` is not part of the manifest (4.3, 10.9); the field leaves that rule intact (the worker is still never served from chunks) but states what the origin must serve. Used: both are proposals, written as optional unknown fields so R0 verifiers are unaffected.
8. **Peers carrying native artefacts?** v1 says no (3.5); the agent is about 3 to 5 MB and could be seeded later.
9. **Windows on ARM**: ship a native target, or the emulated x64 only? Used: x64 only.
10. **Linux libc and the macOS or Windows minimum versions**: glibc floor, a musl build for the headless core, the minimum macOS. Used: build on the oldest supported runner, values to be recorded by S6-dist-config.
11. **macOS container**: bare tar.xz, `.dmg`, or `.pkg`? Stapling is only possible for the latter two (4.1). Used: tar.xz plus the one-liner.
12. **Is update checking on by default?** And is an Android Accessibility Service (desktop use on the phone) wanted at all? Used: checking on, notify-only, one setting to turn off; no Accessibility Service.
13. **Package managers** (Homebrew, winget, scoop, apt, rpm, Docker): wanted, and only as extra sources of the same signed bytes? Used: not specified.
14. **A manual downgrade override** in the installer (for a user who must go back after a bad release)? R0's no-rollback rule says no; the revoke fallback is the only exception. Used: none.
15. **Release notes field** in the manifest (`notes`): length, language, plain text only. Used: plain text, at most 2 KiB.
16. **Update cooling-off** (7.3): wanted, and for how long? Used: none.
17. **Crash recovery and R0's rule**: is restoring the previous binary after a failed start (7.4) consistent with "the only way `installedBuild` goes down is the revoke fallback"? Used: yes, because the floor does not move; the R0 owner should confirm the wording.
18. **The extension's origin.** A boot page at `chrome-extension://…` cannot see the user's data at `https://pocagi.com` (8.2.3). Is a boot page that runs the whole app acceptable, or should the extension only pin, check and open pocagi.com? Used: both are listed; R5-ext decides after testing isolation and WebGPU.
19. **Store size and policy limits** for a package containing the 70 MB shell, and whether bundling it is acceptable to each store (8.4). Used: bundle per release; to be confirmed against current policy.
20. **iOS approval delivery** without a push server (9.3). Used: unspecified; the safety property in 9.3 holds for any option.
