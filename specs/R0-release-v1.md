# R0: `pocagi.release/v1`, signed releases served peer to peer

Status: **draft for review** (stage S0 of `PLAN-p2p-hosting-2026-12-23.md`). Nothing described here is built.
Written 2026-12-23 against `pocagi-src` at `067a463`.

Decisions D1 to D6 were **decided by Aditya on 2026-12-23**: he accepted the plan's recommendation for all six. Each place that depends on one says **(Dn, decided)**. Section 13 lists the questions still open. If a decision is ever reversed, the section named next to it in section 13 is the one to rewrite.

Words MUST / SHOULD / MAY have their usual RFC 2119 meaning.

## 0. Contents

1. Scope and non-goals
2. What the code does today (grounding)
3. Trust model in one page
4. Release manifest `pocagi.release/v1`
5. Chunking and addressing
6. Keys: pinning, rotation, custody (D1)
7. No-rollback rule and the revoke record
8. "Latest build" gossip announcement
9. Peer exchange: channel 2 "bundle" and Helia
10. Page and service-worker staging handshake
11. Serving staged data: headers and content types
12. Threat model
13. Open questions
14. Interfaces and acceptance checks per lane

## 1. Scope and non-goals

In scope: the formats, rules and message shapes that waves 1 to 3 implement, and the threat model wave 4 reviews against.

Out of scope (later waves or never):
- Any code. This file is the only change of R0.
- Model weights. They stay on `src/model_share.js` and Hugging Face hashes (D3, decided).
- The DNSLink / gateway mirror (S4). Section 11 notes the one thing S4 must not forget.
- Making `sw.js` itself verifiable. The browser fetches `sw.js` from the origin; a compromised origin that serves a hostile `sw.js` wins. Section 12.2 says so plainly. (The manifest records its hash, `sw.sha256`, for a verifier outside the origin; the web app itself gains nothing from it.)

## 2. What the code does today (grounding)

| Fact | Where | Why it matters here |
|---|---|---|
| The service worker is bundled by esbuild into `web_demo/sw.js`; `__BUILD__` becomes the 14-digit stamp `YYYYMMDDHHMMSS`. Cache name `pocagi-shell-<stamp>`; `activate` deletes other `pocagi-shell-*` caches. | `build.sh:96-110`, `src/pwa/sw.js:20-37` | The stamp is already the build identity. `build` in the manifest is exactly this string. |
| `decide()` returns `cache-first` only for same-origin GET of a shell extension with `?v=<this build>`; navigations and `index.html` are `network-first` with a 3 s timeout; `build_check=` and model paths bypass; **unstamped assets bypass**. | `src/pwa/routes.js:25-45` | The staged-build path needs a fourth outcome (`staged`). Unstamped assets (for example the ORT files and worker scripts that fetch without `?v=`) are not covered by the offline cache today. Section 10.6 decides what to do. |
| `canCacheIndex` only lets `/`, `/index.html` replace the offline shell and requires the body to contain `v=<build>`. | `routes.js:55-72` | Same "does this response belong to my build" idea. D5 strengthens it from "contains the stamp" to "matches a signed hash". |
| Kill switch: a replacement `sw.js` (`sw_kill.js`) deletes `pocagi-shell-*` caches, unregisters, reloads windows. It does not know any other cache name. | `src/pwa/sw_kill.js` | New stores MUST use the `pocagi-shell-` prefix, or `sw_kill.js` MUST be updated in the same change, or the kill switch leaves staged builds behind. Section 10.8. |
| `pwa.js` registers `./sw.js?v=<stamp>` from its own script URL; no registration for unstamped local builds. | `src/pwa/pwa.js` | Unstamped dev builds have no release and no verification. They MUST keep working. |
| `model_share.js`: pre-negotiated data channel id 1 "model" per peer connection; `have`/`want`/`meta`/data/`end`/`none`/`busy`; 16 KiB frames `[u32 id][u32 seq][payload]`; 2 uploads at most; 10 s stall timeout; `sha256` plus size checked before accepting; a peer that sends bad bytes is marked `bad` for the session. Runs on the main thread. | `src/model_share.js:22-26, 120-277, 369-401` | The template for channel 2. Its `serve()` reads any cached URL matching `SHARD_RE`; channel 2 MUST NOT expose a URL-keyed read (section 9). |
| The mesh opens channel 1 with `createDataChannel("model", {negotiated:true, id:1})` and hands it to `pocagiModelShare.addPeer`. | `src/signal_trystero.js:537` | Channel 2 is created the same way (R2-peer). |
| `helia_shards.js`: sha256 to CID index; "a CID is only a locator, trust is the hash"; gossipsub topic `pocagi/shards/v1`, messages capped at 256 KiB, at most 4096 index entries and 4 CIDs per hash; `fetch()` never throws and enforces size. | `src/helia_shards.js` | Release chunks follow the same pattern under a different topic. |
| `src/helia_node.js` exposes `node.publish/subscribe` over gossipsub; boot peers come from `helia_params.js` (relay.<host>:443 wss). | `src/helia_node.js`, `src/helia_params.js` | Carrier for the signed announcement (section 8). |
| `src/share/sign.js`: Ed25519 over `DOMAIN || canon(body)`; `pk` and `sig` are hex; WebCrypto first, `@noble/curves` fallback with `zip215:false`; `peerId = sha256(pk)[..8]` in hex. `canon()` is RFC 8785-like canonical JSON, byte-identical with the Rust side. | `src/share/sign.js`, `src/share/canon.js` | Release signing reuses `canon`, `signBytes`, `verifyBytes`, `publicKeyHex`, `toHex`. A different **domain string** keeps share signatures and release signatures from ever being interchangeable. `@noble/curves` is already a dependency (`package.json:29`). |
| `privacy_meter.js` wraps fetch, XHR, WebSocket, `RTCDataChannel.send` and counts by category `model | app | peers | files | other`. Data-channel sends already land in `peers`. `mark(cat, n)` only counts `sent`. | `src/privacy_meter.js` | Peer serving is already counted as `peers` sent. "Bytes served to peers for pocagi" needs its own view (section 9.6). Bytes a service worker synthesises are counted by the page's `fetch` wrapper as `app` received although no origin contact happened; this is cosmetic but R3-ui should know. |
| Origin headers today: `COOP: same-origin`, `COEP: require-corp`, `X-Content-Type-Options: nosniff`; Content-Type map covers `.wasm .mjs .js .html .ico .json` only; `Cache-Control: no-cache` plus ETag for revalidated assets and `no-store` otherwise. | `server/app.ts:39-95` (read only, not touched) | The synthesised headers in section 11 copy this set. |
| `index.html` is copied from the egui repo (`$EGUI_DIR/web_demo/index.html`) and stamped by `sed`. The "new version available" notice lives in that file, outside this repo. | `build.sh:96-101` | R3-update's "index.html notice text" change is in `/home/aditya/wf/egui`, not here. Open question 13.10. Since the repo move (December 2026) it is `web/index.html` in this repo. |

## 3. Trust model in one page

- **Trust roots.** One compiled-in set of Ed25519 public keys inside `sw.js` (section 6). Nothing else is trusted: not a peer, not a CID, not a gateway, not the origin's TLS certificate for anything except delivering `sw.js` and bootstrapping.
- **What is signed.** The release manifest (every file, chunk by chunk), the "latest build" announcement, key-rotation records and revoke records.
- **Who verifies.** The page verifies early to save work. **The service worker is the authority**: it re-verifies the manifest and every chunk before anything becomes servable. Page-side checks are an optimisation and are never a reason to skip the service worker's.
- **What a peer can do.** Deliver bytes. Bytes are accepted only if they hash to a chunk named by a verified manifest. A peer can therefore cause waste (refusals, stalls, junk), never acceptance of wrong content.
- **What peers cannot touch.** `sw.js`. It always comes from the origin. Peers update everything except the verifier and the pinned keys.
- **What the origin can do.** Serve `sw.js`. A compromised origin can serve a hostile `sw.js`. D5 protects against a tampered CDN, VPS or cache **serving assets to a good `sw.js`**, not against a hostile `sw.js` (section 12.2).

## 4. Release manifest `pocagi.release/v1`

### 4.1 Shape

```json
{
  "schema": "pocagi.release/v1",
  "build": "20261223120000",
  "prev": "20261222093000",
  "createdAt": "2026-12-23T12:00:00Z",
  "chunkSize": 262144,
  "keyId": "3f9a1c0b7d2e44a8",
  "files": [
    {
      "path": "egui_demo_app_bg.wasm",
      "size": 19600000,
      "type": "application/wasm",
      "sha256": "<64 hex, whole file>",
      "chunks": ["<64 hex>", "<64 hex>"]
    }
  ],
  "sw": { "sha256": "<64 hex, the final root sw.js>" },
  "sig": "<128 hex>"
}
```

Field rules (the verifier rejects the whole manifest on any violation; it never "repairs"):

| Field | Rule |
|---|---|
| `schema` | Exactly `"pocagi.release/v1"`. Any other value, including a higher version, is refused with reason `newer-schema` or `bad-schema`; the UI may then say "needs a newer pocagi" (same idea as `schemaVersion` in `share/schema.js`). |
| `build` | String of 14 digits, the `build.sh` stamp. Compared as an integer (they sort like dates). MUST NOT be later than local clock plus 24 h (section 7.3). |
| `prev` | String of 14 digits (the build this one replaces) or `null` for the first signed release. MUST be less than `build`. Informational and chain-checking only; it is **not** required to equal the installed build, because a client may skip builds. |
| `createdAt` | RFC 3339 UTC, informational (logs, UI "released on"). Never used for a trust decision except the skew check in 7.3. |
| `chunkSize` | Integer. v1 accepts only `262144` (256 KiB, D6 decided). Carried so that D6 can change without a schema bump to `v2`. |
| `keyId` | 16 hex = first 8 bytes of `sha256(pk)`; same derivation as `peerId()` in `sign.js`. Must be in the active key set (6.3). |
| `files[]` | At most 512 entries, total `size` at most 256 MiB. Unique `path`. Sorted by `path` (byte order) so the build is reproducible; the verifier checks the order. |
| `files[].path` | Relative to the app scope, no leading `/`, no `..`, no empty segment, no `?` or `#`, NFC, ASCII only, at most 200 chars. Never `sw.js` (the worker is never a release file, section 10.9). Never a path matching `MODEL_RE` from `routes.js`; the build script asserts this too. |
| `files[].size` | Integer, `0 <= size < 2^53`. |
| `files[].type` | One of the allow-listed content types in 11.2. A value outside the list is refused. |
| `files[].sha256` | Hash of the whole file. Redundant with the chunk list for integrity, kept because gateways, CAR export (S4) and `build.sh` diagnostics address whole files. The verifier recomputes it from the chunk list when it commits (10.4). |
| `files[].chunks` | `ceil(size / chunkSize)` hex strings, in order; empty list iff `size == 0`. Every chunk except the last is exactly `chunkSize` bytes; the last is `1..chunkSize`. |
| `sw` | Optional object; when present `sw.sha256` MUST be 64 lower-case hex: the hash of the whole root `sw.js` exactly as the origin serves it (stamped and pinned). A build with a root `sw.js` MUST carry it; older manifests without it still verify. It is an additive field, so the schema stays `v1`: a verifier from before it ignores it and nothing it must enforce depends on it (see 4.3). |
| `sig` | Ed25519 over the signed bytes below; absent while the manifest is being built. |
| unknown fields | Allowed and **covered by the signature**; a verifier ignores them. A change that old verifiers must not ignore needs `v2`. |

Size limits: the manifest as received is at most 1 MiB. About 70 MB at 256 KiB is about 280 chunks, so the real manifest is about 25 KB.

### 4.2 Signed bytes and the manifest hash

```
signedBytes(m)   = "pocagi.release.v1\0" || canon(m without "sig")
sig              = Ed25519(seed, signedBytes(m))           // hex, 64 bytes
manifestHash(m)  = sha256(signedBytes(m))                  // 64 hex
```

- `canon` is `src/share/canon.js`, unchanged. Only the domain prefix differs from shares (`pocagi.share.v1\0`), so a share signature can never validate as a release.
- Ed25519 is deterministic, so one body has one valid signature; the verifier uses the strict mode already used in `sign.js` (`zip215:false` on the noble path). `manifestHash` therefore names the manifest content, independent of how the JSON file is formatted on disk. The file on the origin SHOULD be the canonical JSON plus `sig`, but peers must not depend on that.
- The manifest is served at `/release/manifest-<build>.json` by the origin (the file is not itself a release file, because it contains the hashes of everything else). Peers fetch it by `manifestHash` over channel 2 (section 9.3).

### 4.3 What the manifest covers and does not

Covers: every file that `build.sh` puts in `web_demo/` except `sw.js`, including `index.html`, `pwa.js`, `manifest.webmanifest`, the wasm, the ORT files, workers, icons, samples and OCR data.

Does not cover:
- `sw.js` as a file: it is never chunked, staged or served from chunks (origin only, 10.9). Only its hash is recorded, in `sw.sha256`;
- models (D3, decided);
- anything outside the app scope, or any `build_check=` request (these always go to the network, as today).

Reproducibility (SHOULD): rebuilding the same inputs gives the same file list, order and chunk hashes. The only intended per-build variation is the stamp, which is baked into `index.html` and several bundles. R1-build adds a test that two runs of the manifest step over the same `web_demo/` give identical bytes.

**`sw.sha256` and the order of steps.** The pin step rewrites `sw.js`, so the hash is taken after it: `build.sh` bundles `sw.js`, stamps `__BUILD__`, runs `release_manifest.mjs pins` on it, and only at the end runs `release_hook.sh`, whose first step (`build`) hashes the file. `build` refuses a `sw.js` that still holds a pin placeholder. The worker does not contain the manifest hash, so there is no circularity. Anything that changes `sw.js` afterwards (including a re-pin for a new revoke record, 7.2) needs `build`, `sign`, `announce` and `publish` again.

- `sign` and `publish` refuse a tree with a `sw.js` and a manifest without the field, and any mismatch.
- `check-publish` (the deploy gate) refuses the same for a pinned `sw.js`. If the pins are gone but this build's published manifest records a hash, a different `sw.js` is still refused, except the exact bytes of the kill switch `src/pwa/sw_kill.js`.
- `verify` compares `sw.js` when the manifest has the field.

## 5. Chunking and addressing

- A file is cut into `chunkSize` pieces from offset 0. The last piece is shorter.
- A chunk is named by `sha256(bytes)`, lower-case hex. Names are global: the same bytes in two files or two builds are one chunk. A client that already holds a chunk of build N does not fetch it again for N+1; only changed chunks move. (Wasm and bundles often change completely, so this helps mostly for samples, OCR data and icons; do not promise more.)
- `files[].sha256` is the hash of the concatenation of the chunks. `commit` (10.4) recomputes it.
- On the wire (section 9) a chunk is sent as 16 frames of at most 16 KiB with the same frame header as `model_share.js` (`encodeChunk`/`decodeChunk`), so the SCTP-safe size limit is unchanged.
- The Helia locator for a chunk is the pair `sha256` to CID, exactly like `ShardIndex`. For release data a chunk is small enough for a single raw block (256 KiB is under the usual 1 MiB bitswap block limit), so R2-helia SHOULD add chunks as raw blocks with a sha2-256 multihash. Then the CID is computable from the hash and no index lookup is needed. This is a recommendation, not a requirement; R2-helia may keep the `unixfs` shape of `helia_shards.js` if raw blocks turn out to be a problem. Either way the trust rule is the same: bytes from Helia are untrusted until they match the manifest.

## 6. Keys: pinning, rotation, custody

### 6.1 Roles

| Role | Used for | Where the private key lives |
|---|---|---|
| `release` | Signing manifests, "latest build" announcements and, provisionally (C6 D10), companion and extension artefact records (`pocagi.artifacts/v1`) | Offline key holder (6.5) |
| `rotation` | Signing key-rotation records and key revokes; **never** signs a manifest | Printed, stored offline, touched only to rotate or revoke |

Both are Ed25519; keys are 32-byte seeds in hex, the same format as `newSeedHex()` and the Rust identity.

### 6.2 Pinning

`sw.js` carries the trust roots at build time:

```js
const PINNED_KEYS = [
  { keyId: "3f9a1c0b7d2e44a8", pk: "<64 hex>", role: "release" },
  { keyId: "b71c5e0d9a3f2c64", pk: "<64 hex>", role: "rotation" },
];
const MIN_BUILD = "20261223120000";   // floor: nothing older is ever accepted (7.1)
```

- The public keys are read at build time from a committed public file (`release/keys.json`: public keys only, nothing secret) and substituted into the bundle next to `__BUILD__`, together with the `REVOKED` list (7.2) where the bundle carries `__REVOKED__`. `build.sh` fails if the placeholder is left, as it does for `__BUILD__`.
- Because `sw.js` always comes from the origin, a pin changes only through an origin deploy. That is also what makes the kill switch work.
- `keyId` MUST equal the first 8 bytes of `sha256(pk)`; `sw.js` checks that at startup and refuses to run with an inconsistent pin list (fail closed: no staged serving, origin path continues).

### 6.3 The active key set

At any moment the **active set** is computed as:

```
active = PINNED_KEYS  (role release or rotation)
       + keys added by verified rotation records (seq order)
       - keys retired by verified rotation records
       - keys revoked by verified revoke records
```

A manifest or announcement is accepted only if its `keyId` is in `active` with role `release`. Rotation and revoke records are accepted only if signed by a `rotation` key in `active`.

### 6.4 Rotation record `pocagi.keyrot/v1`

```json
{
  "schema": "pocagi.keyrot/v1",
  "seq": 3,
  "createdAt": "2027-03-01T10:00:00Z",
  "add":    [{ "keyId": "…", "pk": "<64 hex>", "role": "release" }],
  "retire": ["3f9a1c0b7d2e44a8"],
  "keyId": "<rotation keyId>",
  "sig": "<128 hex>"
}
```

- Signed bytes: `"pocagi.keyrot.v1\0" || canon(record without sig)`.
- `seq` is a strictly increasing integer. The client stores the highest accepted `seq` in the trust store (10.7) and refuses a record with `seq <=` that. This stops replaying an old record to bring back a retired key.
- `add` may add `release` keys only. **A rotation record can never add a `rotation` key**: replacing the rotation key requires an origin deploy of a new `sw.js` (the rotation key is the root; a gossip message must not be able to move the root).
- A `retire`d key still verifies manifests of builds up to its `validUntilBuild` if the record gives one; with none, all its manifests are refused. Normal rotation sets `validUntilBuild` to the last build the old key signed.
- Rotation records travel with manifests (R3-update carries the newest record in the same gossip message family, section 8.4), and are also fetched from `/release/keyrot-<seq>.json` on the origin.
- At the next origin deploy the new key goes into `PINNED_KEYS`, and the record is no longer needed (pins subsume records with lower `seq`).

**Persisted trust and the pins.** What records changed (added and retired keys, revoked keys and builds, `seq`) is stored with the pinned `rotation` key ids in force. A worker that no longer pins one of those ids discards all of it, and also the installed-build floor and active build if the key that signed them is not pinned. So an origin deploy with a new rotation key undoes a stolen one (12.3). Revokes survive such a deploy because the pin step stamps them into that `sw.js`'s `REVOKED` list (7.2). Retirements in rotation records are not stamped: drop a retired key from `keys.json` in the same deploy. Adding a pin keeps the records.

### 6.5 Custody (D1, decided)

The plan assumes the release key lives in the Mac's keychain. Work on this spec runs on the Linux PC `main`, which has no keychain. Consequences, spelled out so nobody works around them:

1. **Private keys never exist on `main` or in any lane session.** Not in the repo, not in an env var of a lane, not in a message (the standing rule on sending keys between sessions applies). Spec, tests and CI-style lanes use **fixture keys only**, generated per test run or fixed `TEST ONLY` seeds in `test/fixtures/release/`. The verifier MUST refuse a fixture key id in a production build: `build.sh` fails if a pinned `keyId` appears in the fixture list.
2. **Signing is a separate step from building**, so that building can happen on any machine and signing only where the key is:
   - `scripts/release_manifest.mjs build <dir>` : hash, chunk, write `manifest.unsigned.json` and print `manifestHash`-to-be and the bytes to sign. No key. Deterministic. Runs on `main` or the Mac.
   - `scripts/release_manifest.mjs sign <manifest.unsigned.json> --dir <tree>` : first re-verifies the build tree (every file, path, type, `sw.sha256`, the build stamp) and prints what it will sign, then reads the seed (below), writes the signed manifest, then **verifies its own output against the pinned public key before writing it**.
   - `scripts/release_manifest.mjs verify <dir> <manifest>` : checks every file and chunk against a signed manifest. No key. Runs anywhere.
3. The `sign` step reads the seed from, in this order: the macOS Keychain (`security find-generic-password -w`, item name chosen by R1-build); a seed read from **stdin** (so it never shows in a process list or shell history); an env var named by `--seed-env`. **Never** a file inside the repo, and never a command-line argument. This matches the plan's "OS keychain or an env var (never a file in the repo)", with the stdin addition.
4. A signed release can therefore only be produced on the Mac (or wherever the key is). A deploy from `main` is possible only with an already-signed manifest copied over (the machines share a tailnet). Whether `main` may ever deploy is open question 13.1.
5. Rotation key: generated offline, seed printed (hex plus a checksum line), stored in two physical places. Its **public** key is pinned. It is never loaded into a networked machine except in an emergency (rotation or revoke), and then only to sign one record.
6. **Not recommended, listed for the decision**: signing in CI (the plan's alternative) has a bigger blast radius; a Linux secret store (`libsecret`/`gpg-agent`) on `main` would work technically but contradicts the premise that the faulty `main` machine is not where releases are cut. If Aditya wants `main` to sign, say so and 6.5 and R1-build change; nothing else in this spec does.

## 7. No rollback, and the signed revoke record

### 7.1 Rules for a client

State kept in the trust store (10.7): `installedBuild` (the build currently served), `maxRotSeq`, `revoked` (records).

A manifest `m` is acceptable iff **all** of:
1. schema, shape and limits of 4.1 hold; `sig` verifies against a `release` key in the active set;
2. `m.build > installedBuild`, **or** `m.build == installedBuild` and `manifestHash(m)` equals the installed one (re-staging the same release is harmless and idempotent);
3. `m.build >= MIN_BUILD` (the floor baked into `sw.js`, raised at each origin deploy);
4. `m.build` is not named by a revoke record, and `m.keyId` is not revoked for that build (7.2);
5. `m.build <= now + 24 h` (7.3).

A manifest with the **same build but a different `manifestHash`** is an equivocation (two signed releases with one stamp). It is refused, the first one stays, and a status event `equivocation` is raised for logging and the UI. It means a stolen key or a build mistake.

`installedBuild` moves only through `switch-build` (10.5) and never decreases, except through the revoke fallback (7.2).

### 7.2 Revoke record `pocagi.revoke/v1`

```json
{
  "schema": "pocagi.revoke/v1",
  "seq": 4,
  "createdAt": "2027-03-02T08:00:00Z",
  "builds": ["20270301120000"],
  "keys": [{ "keyId": "3f9a1c0b7d2e44a8", "validUntilBuild": "20270228000000" }],
  "fallback": "20270228000000",
  "reason": "stolen release key",
  "keyId": "<rotation keyId>",
  "sig": "<128 hex>"
}
```

- Signed bytes: `"pocagi.revoke.v1\0" || canon(record without sig)`. Signer: a **rotation** key only. (A stolen release key therefore cannot revoke the replacement key or clear its own revokes. A release key MAY be allowed to revoke a single bad build in a later version; v1 keeps one signer role to keep the rules checkable.)
- `seq` shares the monotonic counter with rotation records (one counter for all trust records).
- Effects, applied in order and persisted:
  1. Every build in `builds` is refused. If it is staged and not active it is evicted. If it is the active build, `fallback` is used.
  2. Every key in `keys` is refused for any manifest with `build > validUntilBuild` (and for all builds if `validUntilBuild` is absent).
  3. **Fallback exception to no-rollback.** If the installed build is revoked (by `builds` or because it was signed by a now-refused key for a later build), the client switches to the newest staged build that is not revoked and has `build >= MIN_BUILD`; if none is staged, it tells the page to reload from the origin (the origin's `sw.js` and its current build are the way back). `fallback` is advisory: the target must still be a committed, valid, non-revoked build. This is the only way `installedBuild` goes down.
- Revoke records arrive by gossip (8.4), from the origin (`/release/revoke-<seq>.json`) and are baked into `sw.js` as `REVOKED` at the next origin deploy (the plan's "pinned into `sw.js`"). `sw.js`'s own `REVOKED` list is applied at install, so a fresh install needs nothing from gossip.
- The pin step (`release_manifest.mjs pins`) builds that list: the union of `builds` and `keys` of every `revoke-<seq>.json` in the records directory and its `past/` subdirectory, each verified against a pinned `rotation` key or one listed in `keys.json` as `pastRotationKeys` (public; never pinned). A record that does not verify fails the build. `check-publish` refuses a `sw.js` that lacks a published revoke.
- **Replacing the rotation key:** move the records signed by the old key into `past/`, add the old public key to `pastRotationKeys`, and number new records from `seq` 1 (clients reset `seq`, and their origin probe stops after a few numbers it cannot verify). Never delete a revoke record. Moving to `past/` also keeps it out of `publish`.
- A record that arrives over gossip is only trusted after the signature check. Spam is bounded by size (4 KiB) and rate limits (section 12.1).
- Origin kill switch (`sw_kill.js`) is independent and stronger: it removes the worker entirely. Revoke handles "bad build or key, keep running".

### 7.3 The brick-by-big-number problem

The stolen-key attack on rollback protection is: sign a manifest with `build = 99999999999999`, get it accepted once, and every later honest build looks like a rollback. Defences, all required:
- Clock bound: reject `build` later than `now + 24 h` (device clock; if the clock is clearly wrong the user sees "check your clock" rather than a silent refusal). The stamp is `YYYYMMDDHHMMSS` so this is a plain comparison of the parsed time.
- Staging is not switching. A staged-but-not-active build does not raise `installedBuild`. Only `switch-build` does, and the page offers the switch only after the user accepts the notice (existing UX).
- The revoke fallback (7.2) can undo an accepted build signed by a key that is later revoked.

## 8. "Latest build" gossip announcement

### 8.1 Message

```json
{
  "schema": "pocagi.latest/v1",
  "build": "20261223120000",
  "manifestHash": "<64 hex>",
  "keyId": "3f9a1c0b7d2e44a8",
  "ts": 1766491200,
  "sig": "<128 hex>"
}
```

- Signed bytes: `"pocagi.latest.v1\0" || canon(message without sig)`. `ts` is the signing time in Unix seconds.
- Length at most 1 KiB, plain JSON text. Larger messages are dropped unparsed.
- Signer: a `release` key in the active set.
- The announcement is a **hint**, not authority. The authority is the manifest, which has its own signature and whose `manifestHash` must equal the announced one. The announcement is signed so that nobody can make clients fetch things by spamming unsigned "there is a new build" messages: unsigned and badly-signed ones are dropped in constant time, before any network fetch.
- The release tooling prints the announcement next to the manifest (`release_manifest.mjs announce`), signed with the same key. The origin serves the newest one at `/release/latest.json`, and seeding peers re-broadcast it.

### 8.2 Receiving

A page that is opted in or has "Fetch from peers" on (open question 13.2) does:
1. Drop if over 1 KiB, malformed, wrong `schema`, `keyId` not an active release key, signature bad, or `ts` more than 24 h in the future or older than 30 days.
2. Compare `build` with the installed build and the best staged build. Drop if not newer (this also kills replays of old announcements, 12.4).
3. Dedupe on `(build, manifestHash)`. A second announcement for the same `build` with a different `manifestHash` is equivocation (7.1): keep the first, count the second.
4. Fetch the manifest by `manifestHash` (channel 2 first, Helia second, origin `/release/manifest-<build>.json` third), verify it fully (4.1, 7.1), and check that `manifest.build` and `manifestHash(manifest)` equal the announcement. Then start staging (section 10).

### 8.3 Sending (re-broadcast)

A seeding peer that has the newest **committed** build re-publishes its announcement at most once every 10 minutes and once on each new peer connection. It never creates or alters an announcement; it repeats a signed one. It never repeats one for a build it has not committed.

### 8.4 Carriers

- **Helia gossipsub** topic `pocagi/release/v1` (same node, same `node.publish`/`subscribe` as `helia_shards.js`). Announcements, rotation records and revoke records all travel here; each message is one JSON object, `schema` tells them apart.
- **Trystero**: a room action `rel` carries the same JSON. R3-update chooses whether to attach it to the existing swarm room or to a dedicated room; the message format does not change either way.
- **Origin**: `/release/latest.json`, `/release/keyrot-<seq>.json`, `/release/revoke-<seq>.json` (plain files; nothing in them is trusted until verified).
- **Channel 2** (9.3): a peer may also push its newest announcement on open (`{t:"announce", msg}`), so a freshly connected peer learns without waiting for gossip.

## 9. Peer exchange

### 9.1 Channel 2 "bundle"

Per peer connection, the mesh opens `createDataChannel("bundle", {negotiated:true, id:2})` next to channel 1 (R2-peer, one small change in the egui signal code). Everything runs on the **main thread** (data channels cannot go to workers), in `src/release/peer.js`. Channels 1 and 2 share one SCTP association, so the upload caps of section 9.5 count across both.

### 9.2 Wire protocol

Text frames are JSON; binary frames are `[u32be id][u32be seq][payload <= 16 KiB]` exactly as in `model_share.js`.

| Message | Direction | Meaning |
|---|---|---|
| `{t:"have", builds:[{build, manifestHash}]}` | both, on open and on `sync` | Builds the sender has **committed** (at most 2). A peer never advertises a build that is only partially staged. |
| `{t:"announce", msg}` | both | A signed latest-build announcement (8.1). |
| `{t:"want", id, k:"c", h:<sha256>}` | requester | One chunk by hash. |
| `{t:"want", id, k:"m", h:<manifestHash>}` | requester | A manifest by `manifestHash`. |
| `{t:"meta", id, size}` | server | Size of the response. For a chunk `size <= chunkSize`; for a manifest `size <= 1 MiB`. |
| binary frames | server | Payload. |
| `{t:"end", id, n}` | server | `n` frames were sent. |
| `{t:"none"|"busy", id}` | server | Not held / rate limited. |

Differences from channel 1 that are deliberate:
- **Requests are by content hash, never by URL or path.** There is no path to traverse and no URL regexp to get wrong. A server answers `want c <h>` only if `h` is a chunk of one of its committed builds (it keeps a hash set built from the manifests it committed) and `want m <h>` only for a manifest it committed.
- Chunk size is fixed per build, so `meta.size` that exceeds `chunkSize`, or a `want` that arrives while the requester already has a pending request with the same id, is a protocol violation: the receiver closes the link and marks the peer `bad`.
- A client accepts a response only for an `id` it has open. Unsolicited binary frames are dropped (as `model_share` does: `pending.get(id)` miss).
- A received chunk is hashed **in the page** (`sha256Hex` as in `model_share.js`); a wrong hash or size marks the peer `bad` for the session and the chunk is requested from the next source. A chunk is never written to the store before it matches.

### 9.3 Source order and fallback

For each missing chunk: connected peers that advertise the build, then Helia, then the origin (plain `GET /release/chunk/<sha256>`, or a ranged read of the file; R2-peer and R1-build agree on which; the hash check is identical). Per-chunk, not per-file: a half-served file can finish from the origin. The order is a preference; if peers are slow (stall timeout 10 s as `STALL_MS`) the origin takes over so an update never hangs on peers.

### 9.4 Helia rung

R2-helia `provide(sha256, bytes)` after a chunk is verified and committed and `fetch(sha256, size)` for untrusted bytes, as in `HeliaShards`. Same limits as `helia_shards.js`: messages at most 256 KiB, bounded index (the release index is capped per build: 512 files x about 70 chunks of 256 KiB is at most about 1100 entries for 256 MiB; the cap is 4096 and 2 builds fit). An index entry is never trusted: it is a locator.

### 9.5 Seeding caps (opt-in, D2 decided)

Defaults, all configurable by R3-ui, all enforced in `peer.js`:
- Off unless the user opts in. Off by default (D2, decided).
- At most 2 uploads at a time across both channels and all peers (`MAX_UPLOADS` of `model_share.js` becomes a shared counter), 1 per peer.
- A daily upload budget (default 500 MB) and a per-peer budget (default 150 MB per day); when exhausted, answer `busy` and stop advertising.
- A request rate limit per peer (default 8 `want` per second), after that `busy`; repeated violations close the link.
- On mobile: serve only if `navigator.connection` indicates Wi-Fi or ethernet **and** the page is visible; if the connection type is unknown, do not serve. Never serve in the background on mobile.
- Serving stops when storage is low (10.7), when the tab is hidden for more than 5 minutes on mobile, or when the user turns it off.

### 9.6 Meter

Bytes sent over channel 2 already count under `peers` through the `RTCDataChannel.send` wrapper. For "Help host pocagi" the user needs a separate number, so R3-ui adds a category (name proposed: `hosting`) to `CATEGORIES`, and `peer.js` calls `pocagiMeter.mark("hosting", n)` for the chunk bytes it serves. It is a view, like `files`: those bytes also appear in `peers`. R2-peer does not need the category to exist; `mark` of an unknown category is ignored (`add` guards `counts[cat]`).

## 10. Page and service-worker staging handshake

A service worker has no WebRTC, so **pages fetch, verify and stage; the service worker is the trust root that commits and serves.** `sw.js` of build N (verifier N, pins N) is the only thing that can make a staged build servable.

### 10.1 Stores

All under the existing prefix `pocagi-shell-`, so that `sw_kill.js` clears them (10.8):

| Name | Content | Written by | Read by |
|---|---|---|---|
| `pocagi-shell-<build>` | **Existing**: origin-fetched `?v=<build>` assets of the build this `sw.js` was built for. | sw (as today) | sw |
| `pocagi-shell-chunks` | Cache API, one entry per chunk: URL `<scope>__pocagi/chunk/<sha256>`, body = the chunk bytes. Content-addressed. | page (stage), sw (copy when committing) | sw |
| `pocagi-shell-manifests` | Cache API, entries `<scope>__pocagi/manifest/<manifestHash>` = canonical manifest JSON, plus `__pocagi/commit/<build>` = commit record. | sw only | sw |
| trust store | IndexedDB `pocagi-trust`: `installedBuild`, `maxRotSeq`, `revoked`, `active-set additions`. | sw only | sw |

The page MAY write chunks (it is same-origin and the Cache API is shared); it **cannot** write manifests, commit records or the trust store because the sw never trusts those entries unless it wrote them itself: it re-reads and re-verifies at commit (10.4). Whatever the page puts in `chunks` is only ever a candidate. Where OPFS is better than the Cache API (a large number of entries, Safari quirks) R1-store may swap the backing; the interface is the same.

`sw.js` MUST treat requests for `<scope>__pocagi/*` as `bypass` in `decide()`, so that page code cannot read stores through `fetch` by accident, and so the origin never sees these URLs.

### 10.2 Message API

Page to service worker via `navigator.serviceWorker.controller.postMessage(msg, [port])`, reply on the transferred `MessagePort`. The worker answers only messages from a **window client of its own origin** (`event.source` is a `WindowClient`, `new URL(event.source.url).origin === self.location.origin`); anything else is ignored. All messages are plain JSON plus `ArrayBuffer`s, with a `v: 1` field and a 64 KiB limit except `stage-manifest`.

| Message | Reply | Meaning |
|---|---|---|
| `{t:"stage-begin", manifest}` | `{ok, need:[sha256…], reason?}` | The sw verifies the manifest completely (4.1, signature with its own pins, 7.1, size and quota check) and returns the list of chunk hashes it does not already hold. Refusal reasons: `bad-sig`, `bad-shape`, `rollback`, `revoked`, `equivocation`, `future`, `quota`, `schema-newer`. State `staging(build)` is recorded in memory (and in the trust store so a sleeping worker can resume). |
| `{t:"stage-chunk-ack", build, count}` | `{ok}` | Optional progress report from the page. The page writes chunks directly into `pocagi-shell-chunks` after hashing them. Not required for correctness; used for UI and for "stalled" detection. |
| `{t:"stage-commit", build, manifestHash}` | `{ok, bad:[sha256…], missing:[sha256…]}` | The sw reads every chunk of every file, re-hashes it (sha256, in 256 KiB pieces so memory stays small), checks sizes, recomputes each `files[].sha256`, then writes the manifest and the commit record **last**. Success is atomic: either the build is committed or nothing visible changed. Bad entries are deleted from the chunk store; missing ones are listed. |
| `{t:"switch-build", build}` | `{ok}` | Set `installedBuild` and the `activeBuild` pointer to a committed build; the page reloads next. Refused unless committed, not revoked, `build > installedBuild` (7.1). |
| `{t:"status"}` | `{installedBuild, active, committed:[{build,manifestHash}], staging, storage}` | For UI and tests. |
| `{t:"evict", build}` | `{ok}` | Remove a non-active committed or half-staged build and any chunk no remaining manifest references. |
| `{t:"trust-record", record}` | `{ok, reason?}` | A rotation or revoke record from gossip; the sw verifies it against its active set and `maxRotSeq`, persists it, applies the effects of 7.2. |

Service worker to pages: `clients.matchAll()` then `postMessage`:
- `{t:"staged", build, manifestHash, source:"peers"|"origin"|"mixed"}` : a build is committed and can be switched to. R3-update shows "New version from peers, verified" (the existing notice, new text).
- `{t:"revoked", builds, keys}` and `{t:"equivocation", build}` and `{t:"switch-fallback", build}`.

Lifetime: a service worker may be stopped at any time. All state needed to resume lives in the stores and the trust store, never only in worker memory; `stage-commit` is idempotent and can be re-sent after a restart. Long commits use `event.waitUntil` on a promise the message handler keeps open.

### 10.3 The page's job (R3-update)

1. Receive an announcement (8.2) or a `have` with a newer build; fetch and pre-verify the manifest in the page (cheap checks first, signature second: the page can reuse `src/release/manifest.js`, the same code the worker bundles).
2. `stage-begin`. Stop on refusal; report the reason.
3. Fetch `need` chunks by the order of 9.3; hash each in the page; write only verified chunks to `pocagi-shell-chunks`; retry the failures from the next source.
4. `stage-commit`. On `bad`, re-fetch just those and commit again; give up after 3 rounds and report.
5. On `staged`, show the notice. On user accept, `switch-build`, then `location.reload()`.

Storage check before step 2: `navigator.storage.estimate()`; need at least `totalSize(new chunks) + 20%` free and, per D6, evict older builds first (10.7). Do not start if it does not fit.

### 10.4 What `stage-commit` verifies (the trust boundary)

The service worker, not the page, decides. In order:
1. The manifest is the one the worker verified in `stage-begin` (matched by `manifestHash`; the page does not resend it).
2. For every file: read each listed chunk from `pocagi-shell-chunks`; check its length (`chunkSize`, or the remainder for the last); `sha256` it; compare with the manifest. Compute the file's whole-file hash incrementally and compare with `files[].sha256`.
3. Check that `files` is complete for the scope: it includes `index.html`.
4. Write the manifest, then the commit record `{build, manifestHash, committedAt, source}`. The commit record is the last write; readers ignore anything without one.
5. Garbage-collect: chunks unreferenced by any committed manifest are removed by `evict` or on the next `activate`.

Cost: about 70 MB through SHA-256 is well under a few seconds on a phone and runs off the main thread.

### 10.5 `switch-build` and serving

- `switch-build` sets `activeBuild` and then `installedBuild` in the trust store, in that order, then replies. The next navigation is served from the committed manifest of the active build (10.6). It does not restart the worker; the worker is still `sw.js` of build N, which is fine because the build-specific part is data (the manifest), not code.
- Because `sw.js` of N is still the code, a client keeps serving a peer-delivered N+1 until the origin delivers `sw.js` of M. A newer `sw.js` (`BUILD` M) takes over at `activate` and from then on:
  - `activeBuild` is kept if `activeBuild >= M`, otherwise the worker drops back to its own build `M` (the one it was built for), which is by construction what the origin is serving.
  - committed builds older than the new `installedBuild` are evicted subject to D6 (keep current + previous).
- If `sw.js` is older than `installedBuild` (the origin was rolled back by an operator), the worker keeps serving the newer committed build; it does not reduce `installedBuild` (7.1). An operator who must really roll back uses a revoke record or the kill switch.

### 10.6 Request routing in the service worker (changes to `routes.js`)

`decide()` returns one more outcome, `"staged"`. In order (new rule 0 and rewritten rules 3 to 6; rules 1, 2 and 4 are unchanged):

0. `<scope>__pocagi/*` : `bypass` (10.1).
1. Non-GET, cross-origin : `bypass`. (Unchanged.)
2. `build_check=` : `bypass`, except that a verifying worker routes a navigation carrying it like any other (a redirect to `?build_check=` must not skip D5). The "is there a newer build" probe still asks the origin; with the origin down the notice instead comes from the `staged` message.
3. If an `activeBuild` other than this worker's own `BUILD` is set (a peer-delivered build is active): navigations and any path that is **in the active manifest** : `staged`. The worker answers from chunks, never from the network.
4. Otherwise (the worker's own build is active): navigations and `index.html` : `network-first` as today, **plus the D5 check** (10.6.1). Stamped shell assets : `cache-first`, plus the D5 check on a cache miss before the response is cached.
5. **Unstamped assets.** Today they `bypass` (rule 6). A build whose files are listed in the manifest but fetched without `?v=` (workers, ORT files) is only offline-capable if the worker serves them. Proposal (R2-sw decides, 13.5): a same-origin GET whose path is in the manifest of the active build is served `staged` when a peer-delivered build is active, and is `network-first` with hash check when the worker's own build is active. Staged data is immutable per build, so there is no staleness risk; the `?v=` only mattered for CDN caching.
6. Everything else `bypass`.

#### 10.6.1 D5: verify origin-served files (D5, decided)

For the worker's own build the manifest is fetched from the origin at `install`, verified (4.1, pins), and stored in `pocagi-shell-manifests`. If it fails verification, `install` fails: no worker, no verification, same as today's unregistered state (fail closed for new installs; existing installs keep their current worker).
- On a cache miss for a `?v=` asset the worker reads the body, hashes it in chunks against the manifest entry, and only then calls `cache.put` and returns the response. A mismatch returns a 502 with `x-pocagi-verify: failed`, caches nothing, and posts `{t:"verify-failed", path}` to clients.
- **Navigations.** A deploy of build N+1 reaches a browser still running `sw.js` of N before that worker updates, so the live `index.html` can legitimately be N+1's. The worker therefore does not compare against its own manifest only: it reads the stamp from the body as `canCacheIndex` already does (`v=<14 digits>`), fetches `/release/manifest-<stamp>.json` from the origin, verifies it as in 7.1, and checks `sha256(body)` against the `index.html` entry. If verification fails, it serves the cached shell for its own build and posts `verify-failed`. The page gets a signed-and-verified `index.html` or the old shell, never a bare network response. (This closes the hole that today's `canCacheIndex` only checks the response "looks like" this build.)
- With the origin unreachable the worker serves the committed shell (the existing 3 s `NAV_TIMEOUT_MS` fallback). Offline start is not slowed down by verification.

#### 10.6.2 What D5 covers, and what it does not

Covered, by a verifying worker (stamped, pinned): navigations; every path a manifest lists; `?v=<stamp>` shell assets; in-scope `.js`, `.mjs` and `.wasm` that no manifest lists (refused with 502); and its own cache entries, re-hashed on each use.

- Only a plain same-origin `200` (`type basic`, not redirected) is checked and passed on. Any other answer for a listed or code file is a 502 or the verified cached copy; for a navigation, the cached shell or the fixed 502 page. A navigation's `opaqueredirect` passes: it has no body.
- A `?v=` stamp newer than the worker's own build is judged by that build's signed manifest, fetched and verified first; no manifest, no asset. Once a navigation has verified a newer build, unstamped files may match either that manifest or the worker's own. Files of a newer build are not cached by the older worker.
- A staged request the store cannot answer goes to the origin through the same check.

**Outside D5:** `sw.js` and `sw_kill.js`; the first visit, and any worker without pins; cross-origin and non-GET requests, HEAD, `build_check=` fetches, `__pocagi/*`; model and weight paths (D3); same-origin files outside the scope; unlisted non-code files (images, fonts, data, unstamped css). The worker's own build is not refused on the origin path when its key is retired or it is revoked: the way out is the next origin deploy.

### 10.7 Quota and eviction (D6, decided)

- Keep two committed builds (the active one and the previous), about 140 MB at today's size; **one build on mobile** (decided by `navigator.storage.estimate()` and a user-agent hint; R1-store picks the rule).
- The order of eviction is: uncommitted half-stages; chunks not referenced by any kept manifest; committed builds older than the previous; then, before ever touching model caches, nothing else. Model caches (`webllm/model`, Helia blocks) are not evicted by this feature in v1. If after evicting the above the new build still does not fit, `stage-begin` returns `quota` and the update is skipped.
- At most 1 build is staged at a time. A newer announcement while staging replaces the pending stage; the old half-stage chunks are garbage collected.
- The worker refuses `stage-begin` for a manifest whose `sum(size)` exceeds 256 MiB or the free quota.

### 10.8 Kill switch

`sw_kill.js` today deletes caches whose name starts with `pocagi-shell-` and unregisters. Every store in 10.1 is a Cache with that prefix, so they go with it. The IndexedDB `pocagi-trust` is not a cache; R2-sw MUST make `sw_kill.js` delete it too (one line; the file belongs to R2-sw). A kill switch that leaves a trust store behind could pin a client to a retired key set after the worker is re-enabled.

### 10.9 `sw.js` always from the origin

- `sw.js` and `sw_kill.js` are never in a manifest, never staged, never served from chunks. `pwa.js` registers the origin URL `./sw.js?v=<stamp>`, and the worker's own fetch handler MUST NOT answer requests for `sw.js` (`decide` returns `bypass` for it explicitly rather than relying on the extension list, since `sw.js` matches `SHELL_RE`).
- The browser's own update check fetches `sw.js` with `Cache-Control: no-cache`; the existing header requirement stays (sw.js comment, `server/app.ts` revalidate rule).
- Consequences: the verifier code, pins, `MIN_BUILD` and `REVOKED` change only via an origin deploy. A fixed verifier bug cannot ship by peers either. This is intended.

## 11. Serving staged data: headers and content types

Staged responses are built by the service worker and replace what the origin server (`server/app.ts`) would have sent. The goal is that a page cannot tell them apart from origin responses.

### 11.1 Header set

For every synthesised response:

| Header | Value | Reason |
|---|---|---|
| `Content-Type` | from the manifest `type`, 11.2 | `WebAssembly.compileStreaming` and module scripts check it |
| `Content-Length` | file size | Progress, streaming compile |
| `Cross-Origin-Opener-Policy` | `same-origin` | Same as origin; **required on the navigation response** or `crossOriginIsolated` is false and `SharedArrayBuffer` (threaded ORT) fails |
| `Cross-Origin-Embedder-Policy` | `require-corp` | Required on the document **and on every worker script**: a dedicated worker's isolation comes from its own response headers |
| `Cross-Origin-Resource-Policy` | `same-origin` | Not needed for same-origin subresources under COEP, but a staged `index.html` or script loaded by a later cross-origin-isolated context (iframe, mirror at S4) must be explicit; harmless otherwise |
| `X-Content-Type-Options` | `nosniff` | As the origin |
| `Cache-Control` | `no-store` | There is no HTTP cache behind the worker; stops any intermediary reading it as cacheable |
| `x-pocagi-source` | `staged` | Debug and test hook only; not trusted by anything |

Never set `Content-Encoding` (chunks are the stored, final bytes; the build serves `.gz` assets as opaque files if any), `Set-Cookie`, `Access-Control-Allow-Origin`, or any `Link` header.

Rules:
- `COOP` matters only for documents, `COEP` for documents and workers; setting both everywhere is simple and matches the origin.
- Status is `200` only. HEAD and Range: v1 returns `200` with the whole file for GET and ignores `Range` (wasm streaming compile does not need it). `HEAD` goes to the same path with no body.
- A response is built as `new Response(stream, {status:200, headers})` over a `ReadableStream` that reads the file's chunks in order from `pocagi-shell-chunks`. Chunks were fully verified at commit (10.4), so the stream may start immediately and `compileStreaming` starts compiling while the rest is read; there is no "verify while streaming" state in which unverified bytes reach the page.
- A missing chunk at serve time (the browser evicted storage) fails the stream and the worker marks the build `damaged`: it posts `{t:"damaged", build}`, drops the commit record, and the page falls back to the origin. It never serves a short file.

### 11.2 Content-type allow-list

The manifest's `type` must be one of these; the worker re-checks it and sets the header from it (not from the extension):

| Extension | `type` |
|---|---|
| `.wasm` | `application/wasm` |
| `.js`, `.mjs` | `application/javascript` |
| `.html` | `text/html; charset=utf-8` |
| `.css` | `text/css; charset=utf-8` |
| `.json` | `application/json` |
| `.webmanifest` | `application/manifest+json` |
| `.png` | `image/png` |
| `.ico` | `image/x-icon` |
| `.woff2`, `.woff`, `.ttf`, `.otf` | `font/woff2`, `font/woff`, `font/ttf`, `font/otf` |
| `.xlsx` | `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` |
| `.traineddata`, `.gz`, `.bin` | `application/octet-stream` |

`build.sh`/`release_manifest.mjs build` derives `type` from this table and **fails the build on an unknown extension** so that nobody ships an unclassified file. Today `server/app.ts` only maps six extensions and leaves the rest to Bun's default; the table is a superset and is the authority for staged serving.

### 11.3 S4 note

A gateway or DNSLink mirror serves the app from a different origin, and path gateways share their origin between unrelated sites. The worker, pins and trust store are per origin, so a mirror boot is a separate trust situation (first load, no worker). S4 must not weaken section 3: the mirror boots a page that registers the worker from **that** origin and verifies against the same pinned keys; anything beyond is S4's own spec.

## 12. Threat model

Assets: the integrity of code a user runs (it processes their documents and runs a local model), the privacy of the user's IP and usage, the availability of the app, and the user's disk.

### 12.1 Malicious peer

| Attack | Defence | Residual |
|---|---|---|
| Sends wrong bytes for a chunk or a manifest | Hash (page) and re-hash (sw commit); signature on manifest; peer marked `bad` for the session | A wasted fetch |
| Sends more or less than `chunkSize`, or an oversize `meta` | Size is fixed by the manifest; violation closes the link and marks it `bad` | None |
| Stalls, trickles (slow-loris) | 10 s stall timer per request, then next source; origin takes over | Slower update |
| Claims in `have` to hold a build it lacks | Costs one request, then `none`; peers that do this repeatedly are skipped | Waste |
| Floods `want` requests (against us as a server) | Per-peer rate and daily budget, 2 uploads at a time; `busy` answer; link closed on repeated abuse | Some bandwidth until the cap |
| Floods announcements / records over gossip | Size limit before parse, signature check before any fetch, dedupe, per-peer 1 per 10 s | CPU for signature checks (Ed25519 verify is cheap, bounded by the rate) |
| Replays an old announcement | `build` not newer than installed: dropped (8.2) | None |
| Sends a validly signed but **old** manifest (downgrade) | `build > installedBuild` rule (7.1) | None |
| Fakes an unsolicited response or a response for another id | Only open ids accepted | None |
| Withholds a newer build (freeze attack) | Origin is the third source and the release tooling publishes `latest.json`; a peer cannot hide the origin | If the origin is down **and** every reachable peer withholds, the user stays on the old build. There is no expiry in v1 (an expiry would brick offline users). Open question 13.8. |
| Learns what the user holds/needs | Inherent | Section 12.6 |

### 12.2 Compromised origin or CDN

- **Tampered assets (`?v=` files, wasm, ORT) from CDN/VPS to a good `sw.js`:** caught by D5, 10.6.1: the hash is checked before `cache.put`. Applies to every visit after the first install.
- **Tampered `index.html` navigation:** caught by the navigation check in 10.6.1.
- **Stale or old build replayed by the origin:** the no-rollback rule (7.1) refuses an older signed manifest.
- **Hostile `sw.js` from a compromised origin:** **not defended.** The pins live in `sw.js`. Anyone who controls the origin can ship a worker that trusts their key. The same is true of today's app: whoever controls the origin controls the code. P2P hosting does not make it worse and does not make it better; it makes everything *except* `sw.js` independent of the origin. Mitigations that are in scope: the key is offline, a release is signed only on the key holder's machine (6.5), the VPS cannot sign. **Where the `sw.js` gap stands:** the signed manifest now carries `sw.sha256` (4.3), and the browser extension (`extension/`, pins outside the origin) compares it with the `sw.js` the origin serves and warns on a difference. That catches careless or lazy tampering only. It is not a defence: the origin can serve the extension's fetch other bytes than the service worker update, the extension does not see which worker a tab registered, live pages are not checked, it never blocks the site, and users without the extension get nothing from the field. Out of scope but worth later: a transparency log of `sw.js` hashes, or a browser-held pin through a Web Bundle / IWA install. Both are noted for a future spec, not promised here.
- **First load from a compromised origin:** undefended, as today. The mirror (S4) gives a second path, not a safer one.
- **Withholding / denial:** the kill switch and peers keep working; peers can still serve a committed build with the origin down (the stated goal).

### 12.3 Stolen key

| Key | Effect | Response |
|---|---|---|
| Release key stolen | Attacker can sign manifests and announcements that all clients accept, until revoked. | Rotation key signs a revoke (7.2) with `validUntilBuild` = the last honest build, and a rotation record that adds the new release key. Gossip and origin deliver both. The next origin deploy pins the new key and lists the revoke in `REVOKED`. The big-number brick (7.3) is blocked by the clock bound and by the fallback rule. **Window of exposure**: from theft to the moment clients receive the record. Clients offline stay exposed until they see either. |
| Rotation key stolen | Attacker can add keys and revoke good ones. | Not recoverable by gossip, by design: **an origin deploy of `sw.js` with a new pinned rotation key, plus a new `MIN_BUILD`**, is the only fix. Until clients update their worker they follow the attacker's records. This is why the rotation key stays offline and unused except for emergencies. |
| Both stolen | Same, worse. | Kill switch plus a fresh install path. |

Detection: equivocation reports (7.1) and `verify-failed` events (10.6.1) are logged on the client and, when the user consents, can be reported to a counter at the origin (future; not specified here).

### 12.4 Replay

- Old announcement or manifest: refused as a rollback (7.1, 8.2).
- Old rotation or revoke record: refused by `seq <= maxRotSeq`.
- A replayed revoke is harmless when it has already been applied (idempotent).
- Announcement `ts` is only a sanity bound (24 h future, 30 days old); it is not the replay defence, `build` is.
- A signature is domain-separated by schema (`pocagi.release.v1`, `.latest.v1`, `.keyrot.v1`, `.revoke.v1`, `.artifacts.v1` (C6 2.1), and the existing `pocagi.share.v1`), so a signature produced for one object type is never valid as another.

### 12.5 Storage exhaustion

| Attack | Defence |
|---|---|
| A peer or the origin pushes unsigned data into the stores | Nothing unverified is written: chunks only after hash match, manifests only by the sw after signature, nothing from unsolicited frames |
| Validly signed manifest claiming enormous size (a stolen or mistaken key) | `sum(size)` at most 256 MiB, `files` at most 512, quota check before stage; a single stage at a time |
| Many different manifests staged to fill the disk | Only one pending stage; a new announcement replaces it; unreferenced chunks are collected |
| Page-side script (XSS) writes junk chunks | Same-origin script is already inside the trust boundary of the page (it could read documents); junk chunks are unreferenced and collected, and `stage-commit` re-verifies. Bounded by quota; not defended beyond that. |
| A device with low space | `estimate()` check before staging; staging skipped, not forced; D6 eviction order protects model caches |

### 12.6 IP exposure

- WebRTC connections reveal the page's public (server-reflexive) address to every peer it connects to, and host candidates in some cases (browsers mask them with mDNS names unless media permission has been granted). This is inherent and already disclosed in the existing "Fetch from peers" consent.
- **Serving** makes the user a long-lived node others connect to. That is the reason D2 keeps it opt-in and off by default (D2, decided). The opt-in text MUST say that peers can see the user's IP address and that pocagi traffic is visible to them.
- **Fetching** an update from peers also exposes the downloader's IP to those peers, and tells them which build the user is running and when it updates. Whether fetching updates from peers needs its own consent (separate from serving) is open question 13.2; the spec's default is: fetching is gated by the existing "Fetch from peers" setting, and **not** performed otherwise.
- Peers learn the user's pocagi usage and installed builds (a fingerprint of when they update). The release exchange sends no document data, no model names and no identity; `have` lists builds only.
- Mitigations available: a relay-only mode (TURN) is not offered in v1; the origin path (no peers) remains available for users who do not opt in.

### 12.7 Out of scope here

Supply-chain attacks on the build inputs (npm, cargo) before signing; a malicious signer; browser bugs in Cache API or Ed25519; side channels between tabs; any attack that needs script execution on the pocagi origin (it already holds the user's data).

## 13. Open questions

**Decisions D1 to D6 are decided** (Aditya, 2026-12-23: the plan's recommendation for each, as in the column below).

| # | Question | Decided | If it changes |
|---|---|---|---|
| D1 | Signing key custody: offline key on the Mac keychain plus an offline rotation key; the alternative is CI signing. This work is on the Linux PC `main`, which has no keychain. | Mac holds `release` key; sign step separate from build step; `main` never holds a private key (6.5) | 6.5 and R1-build; nothing else |
| D2 | Seeding: opt-in, off by default | As recommended; caps 9.5 | 9.5, 12.6, R3-ui defaults |
| D3 | What peers serve: whole shell, models stay on `model_share` | As recommended | 4.3 (file set) and 9.4 sizes |
| D4 | First-load mirror (DNSLink and pinning) | Not in this spec beyond 11.3 | S4 |
| D5 | Verify origin-served files too | Yes (10.6.1) | 10.6, R1 `sw.js` scope, every deploy must be signed |
| D6 | 256 KiB chunks, keep 2 builds (~140 MB), evict builds before model caches | As recommended, 1 build on mobile | `chunkSize` is a field, so a change is not a schema bump; 10.7 |

Other questions this draft raised:

1. **Where may releases be signed and deployed?** Settled by D1: signing happens on the Mac only, and `main` never holds a private key. A deploy from `main` uses a signed manifest copied over from the Mac (tailnet file copy).
2. **Does fetching an update from peers need consent separate from serving?** The plan's D2 covers serving. Default used: fetching follows the existing "Fetch from peers" toggle and is off otherwise.
3. **Gating by `ts` window and clock.** The 24 h future bound needs a sane device clock. OK to show a "check your clock" message instead of silent refusal?
4. **Rotation key format.** A printed seed in hex with a checksum is assumed; a word list or QR is also possible. Cosmetic, but decide before the key is generated.
5. **Unstamped assets** (10.6 rule 5): whether the service worker takes over unstamped same-origin files listed in the manifest. Without it, workers and ORT wasm loaded without `?v=` are not offline-capable and not covered by D5. Recommended: yes. Needs a look at which asset URLs the egui and bridge code really request without `?v=` (the repo's `web_demo/` was not built on this PC, so this was not checked against a real build).
6. **Cache API versus OPFS** for the chunk store (R1-store): Cache API per-entry overhead with thousands of entries, Safari eviction rules, availability of OPFS in a service worker. Interface is fixed in 10.1; backing is R1-store's call.
7. **Mobile detection for "Wi-Fi only"**: `navigator.connection` is not available in Safari or Firefox; the spec says "unknown means do not serve", so iOS never serves. Acceptable?
8. **Freshness (freeze) guarantee**: no expiry in manifests (12.1). Add a long expiry (for example 180 days) that only makes a client prefer the origin, never refuse to boot?
9. **Meter category name** `hosting` (9.6) and where "bytes served" is shown: R3-ui's call.
10. **Notice text and `index.html` live in the egui repo** (`build.sh` copies `$EGUI_DIR/web_demo/index.html`). R3-update's file list in the plan says `index.html` here; the change is in `/home/aditya/wf/egui` and needs the egui lane. Settled by the repo move: the file is now `web/index.html` here.
11. **Canon and domain**: reuse `src/share/canon.js` as is but with a different domain prefix needs `signedBytes` (which embeds `DOMAIN` of shares) to be split or parameterised. R1-verify may need to touch `src/share/canon.js` or `sign.js`; that is outside `src/release/` and `test/release_*.test.js`, so it is flagged now. Recommended: do not touch them; call `canon()` and `signBytes()` directly with the release prefix.
12. **Rust side**: if egui ever verifies releases (it does not in this plan), `canon` must stay byte-identical with `identity.rs`; the release signature formats here deliberately reuse `canon` for that reason.

## 14. Interfaces and acceptance checks per lane

This section is the hand-over so lanes in waves 1 to 3 do not have to guess. It adds no new rules.

| Lane | Delivers | Must be testable as |
|---|---|---|
| R1-verify `src/release/manifest.js` | `parseManifest`, `verifyManifest(m, {active, installed, minBuild, now, revoked})`, `manifestHash`, `verifyAnnouncement`, `verifyKeyRot`, `verifyRevoke`, `applyTrust(state, record)`, `activeKeys(state)` | Table tests over fixtures: bad shape, each limit, path rules, wrong `keyId`, bad sig, domain confusion (a share signature must fail), rollback, same-build-different-hash, future build, revoked build, revoked key with `validUntilBuild`, rotation `seq` replay, a rotation record that tries to add a `rotation` key |
| R1-build `scripts/release_manifest.mjs`, `build.sh` hook | `build`, `sign`, `verify`, `announce` subcommands (6.5); content-type table (11.2); pin substitution | Two runs give identical bytes; `sign` refuses a key whose pk is not pinned; build fails on unknown extension, on `sw.js` or a model path in the file list, on a fixture key id |
| R1-store `src/release/store.js` | Chunk store (Cache API, OPFS fallback), `has/put/get/delete`, quota, 2-build retention, 1 on mobile, GC | Put/get round trip; unreferenced chunk collected; eviction order of 10.7; quota refusal |
| R2-peer `src/release/peer.js` | Channel 2 protocol (9.2), caps (9.5), hash-addressed serving only | Fake channel tests like `test/model_share.test.js`: bad hash marks peer bad, oversize meta closes link, caps, `want` for an unheld hash gets `none` |
| R2-helia `src/release/helia.js` | add/provide/fetch for chunks, topic `pocagi/release/v1` carrier | Same style as the existing Helia shard tests |
| R2-sw `src/pwa/` | Message API (10.2), `staged` routing (10.6), headers (11), D5 checks, `sw_kill.js` clears `pocagi-trust`, `routes.js` unit tests for the new outcome | `test/pwa_routes.test.js` extended; commit refuses a tampered chunk; headers include COOP/COEP/CORP and the right `Content-Type`; `sw.js` is never answered by the worker |
| R3-update `src/release/update.js` | Section 8.2 and 10.3 flow | Fake peer plus fake sw: staged then switch; a tampered chunk, an old signed build and a wrong-key manifest are each refused |
| R3-e2e `test/e2e/release.spec.cjs` | As in the plan | The five cases of plan wave 3 plus: equivocation is refused, a revoke makes the client fall back, and COOP/COEP survive (`crossOriginIsolated === true` after switching to a staged build) |

Nothing here requires a browser, WebGPU, CUDA or GPU on `main`; those e2e runs belong on the Mac.
