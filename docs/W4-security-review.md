# W4: security review of signed releases and peer hosting

Reviewed 2026-12-23 against `specs/R0-release-v1.md`: branch `p2p-wave3` (as `p2p-r4-review`), the mirror files of `research/p2p-r4-mirror-2b213d` (read, not merged) and, read-only, egui `wave3` (`webrtc_mesh.rs`, `hosting_ui.rs`, `web_demo/index.html`). Node only: no browser, no network. Product code was not changed.

**Read this first.** As `build.sh` stands, the page side (update flow, peer serving, hosting toggle) does not run at all (R4-05). The peer findings are therefore latent: they become live the moment R4-05 is fixed, so fix them first. The service-worker findings are live on the first release build that carries `release/keys.json`.

Tests: `test/security_r4_*.test.js`. Each asserts the secure behaviour, fails today, and is marked `todo`, so `npm test` stays green. Remove `todo` with the fix.

Counts: critical 0, high 6, medium 11, low 7, info 2.

## Findings

| id | sev | where | scenario | evidence | suggested fix |
|---|---|---|---|---|---|
| R4-01 | high | `src/pwa/sw.js:146`, `:117` | D5 is skipped by response shape. A navigation with status 203, 404 or 500 and an HTML body goes to the page unchecked (only `200 && basic && !redirected` is verified). A `?v=` script answered with a cross-origin redirect becomes `opaque` and is returned unchecked. A tampering CDN or VPS, the attacker D5 exists for, gets script execution without touching `sw.js`. | test R4-01 (2). Opaque-script execution under COEP needs a browser. | With verification on, fail closed: navigations either verify or return the cached shell (pass only `opaqueredirect` through); assets must be `ok && basic`, else 502. Treat 206 and `?v=` paths not in the manifest the same way. |
| R4-02 | high | `src/pwa/routes.js:71-72`, `sw.js:116-125` | After an honest deploy the old worker accepts the new signed `index.html` (10.6.1), then checks its `?v=<new>` scripts against the **old** manifest: 502. The first load after every deploy breaks until the new worker takes over; if that install fails, it stays broken. | test R4-02 | Verify a `?v=<stamp>` asset against the manifest of that stamp (`manifestForStamp`), not the worker's own. |
| R4-03 | high | `src/release/update.js:109`, `src/pwa/sw.js:38` | Revoke and rotation records reach no client. `handleRecord` has no caller, gossip drops everything but announcements, nothing reads `/release/revoke-<seq>.json` or `keyrot-<seq>.json`, and `REVOKED` is a hard-coded empty literal that no build step fills. The stolen-key response of 12.3 does not exist. | test R4-03; `grep handleRecord src` | Fetch the records from the origin (in the worker, at install and periodically), carry them on gossip and channel 2, and substitute `REVOKED` from `keys.json` in the pins step. |
| R4-04 | high | `src/pwa/staging.js:79` | Persisted `added`, `retired` and `maxRotSeq` outlive an origin deploy. A stolen rotation key adds its own release key with `seq = 2^53-1`; the deploy that replaces the pinned rotation key still trusts that release key and refuses every new record as a replay. 12.3 says the deploy is the fix; it is not. | test R4-04 | Bind persisted trust to the rotation pin: if the key that signed it is no longer pinned, drop `added`, `retired` and `maxRotSeq`. Bound the `seq` step. |
| R4-06 | high | `scripts/release_hook.sh:18`, `deploy.sh`, `build.sh:112` | Nothing publishes `release/manifest-<build>.json`, `latest.json` or chunks to the origin: the hook writes `release-out/`, deploy syncs `web_demo/`, and no code emits `release/chunk/<sha256>`. With keys present the pinned `sw.js` fails to install (no offline shell for new visitors, old workers stay for ever). The hook also exits 0 when unsigned, so such a build can be deployed. | test R4-06 (static); `staging.js:185` install fetch | Copy the signed files into `$OUT_DIR/release/`, emit chunk files (or switch to ranged reads), and make `deploy.sh` refuse a build whose pinned `sw.js` has no matching signed manifest. |
| R4-07 | high | `src/release/update.js:142`, `:212-223` | An **unsigned** peer `have` with `(newBuild, junk hash)` is recorded as the first hash for that build and kept after the fetch fails. The real signed announcement is then refused as equivocation for the life of the page: one peer freezes updates. Breaks "announcements are hints only". | test R4-07 | Record `firstHash` only from a signature-verified announcement or manifest; never from `have`. |
| R4-05 | medium | `build.sh:112`, `src/release/update.js:463`; `src/release/hosting_settings.js` | The pins step touches only `sw.js`, so `__PINNED_KEYS__` is undefined in `webllm_bridge.js` and `bootRelease` returns null. `hosting_settings.js` is imported by nothing, so `pocagiHosting` never exists. It fails closed, but updates from peers, seeding and the consent toggle are dead code in production. | test R4-05 (2, static) | Pin the bridge bundle too; import `hosting_settings.js` from it; add a test on the built bundle. |
| R4-08 | medium | `update.js:215-227` | `have` claims are unbounded: each new `(build, hash)` queues a manifest fetch from the origin. A peer can generate unlimited origin requests from the victim and a queue that delays the real update. Dedupe maps cap at 256, the queue does not. | test R4-08 (200 claims, 200 requests) | Per-peer hint budget, a queue of one pending candidate, and only signed announcements may cause an origin fetch. |
| R4-09 | medium | `src/release/peer.js:158`, `:164` | `announce` and `sync` have no rate limit; each `announce` triggers a status round-trip to the worker and an Ed25519 verify. 12.1 asks for 1 per 10 s per peer. | test R4-09 (500 of 500 delivered) | Token bucket per link for every text frame type; close on abuse. |
| R4-10 | medium | `peer.js:145`, `:180` | Any frame, including an empty one, resets the 10 s stall timer and there is no overall deadline. A peer trickling frames holds a request open for ever; the origin never takes over and, updates being serialised, none completes. Empty frames with new `seq` also grow memory. | test R4-10 | Reset only on progress; reject empty frames; cap `seq`; add a per-request deadline from a minimum throughput. |
| R4-11 | medium | `peer.js:71-82`, `:272` | `drain()` waits only for `bufferedamountlow`. If the peer closes while the buffer is full, it never resolves and `uploading` and `slots.n` are never released. A peer that simply stops reading holds a slot with no timeout. Two peers stop all seeding until reload. | test R4-11 | Resolve `drain` on close and error; time out a stalled upload and close the link. |
| R4-12 | medium | `staging.js:133`, `:101` | A key retired with no `validUntilBuild` (6.4: all its manifests refused) keeps its active build served: `refused()` looks only at revokes and `loadManifest` ignores retirement. | test R4-12 | Make `refused()` use `activeKeys(S)` including `validUntilBuild`. |
| R4-13 | medium | `staging.js:295-296` | Equivocation is checked only against the **installed** build. A second signed manifest for a committed, not yet switched build is staged and replaces it (7.1: the first one stays). The page's check does not count: the worker is the authority. Needs a signing key. | test R4-13 | In `stageBegin`, refuse when `loadCommitted(build)` has another hash. |
| R4-14 | medium | `staging.js:492`, `:430` | `trust-record` clears `manifestMem` but not `otherManifests`, so a revoked (or since superseded) build's `index.html` keeps passing the navigation check until the worker stops. | test R4-14 | Clear it, and re-run `verifyManifest` on each use. |
| R4-15 | medium | `update.js:488`, `peer.js:381` | No `persist` is passed to the hub: the 500 MB/day and 150 MB/peer budgets reset on every reload and are per tab. The per-peer budget also keys on a peer-chosen swarm id, so only the daily cap bounds a sybil. | test R4-15 | Persist the budget in IndexedDB or `localStorage`, shared by tabs. |
| R4-16 | medium | mirror branch `scripts/release_car.mjs:55-67` | `verifyCar` writes CAR entry paths under a temp dir with no containment check (`unpack` has one) and before any signature check. A CAR with a `..` link writes outside and still reports no errors: an arbitrary file write on the signing Mac if someone verifies a CAR they did not build. Also: without `--keys`, `verify` prints `ok` with no signature check; `sw.js`, `release/*` and the sidecar are never compared with anything. | Reproduced in a scratch copy (branch files plus a crafted CAR): `errs: []`, file present outside the temp dir. No committed test because the code is not on this branch. | Apply the `unpack` containment check, require `--keys`, check the sidecar CID and size, and compare `sw.js` with the build's. |
| R4-17 | medium | `update.js:142`, `:362`, `:488` | Fetching from peers has no consent check. 12.6 and question 13.2 say it follows "Fetch from peers" and is otherwise not done; the updater asks every channel-2 peer, telling them which build is being fetched and when. Latent behind R4-05. | code reading: no setting is read in `update.js` | Gate `attach`, `getManifest` and `getChunk` on that setting. |
| R4-18 | low | `peer.js:217-223` | Rate strikes never decay. An honest peer on a fast link (a release is a few hundred chunks) passes 8 wants/s and is disconnected after 5 more. | test R4-18 | Decay strikes; answer `busy` with backoff, close only on sustained abuse. |
| R4-19 | low | `src/model_share.js:192`, `peer.js:58` | The "shared upload counter" of 9.5 is not shared: `model_share.js` counts on its own, so 4 concurrent uploads are possible. | test R4-19 | Use `sharedUploadSlots()` in `model_share.js`. |
| R4-20 | low | `scripts/release_manifest.mjs:65` | The fixture deny-list has 2 ids; `release_B`, `release_C` and `share_author` from `test/fixtures/release/keys.json`, seeds included, would be accepted as release pins. | test R4-20 | Refuse every id in the fixture files. |
| R4-21 | low | `release_manifest.mjs:357` | `sign` signs whatever unsigned manifest it is given: no directory verify, no path or type re-check, no stamp sanity. A faulty or compromised build host (the spec allows building anywhere) gets arbitrary content signed. | code reading | `sign <manifest> --dir <tree>` that runs `verifyDir` and prints the file list and hashes; better, rebuild on the Mac and compare. |
| R4-22 | low | `sw.js:128-132`, `:184` | Cache hits and the offline shell are returned without re-verification. Any same-origin writer to Cache Storage persists code; on a path gateway that is every other site on the gateway. | code reading | Re-verify on read, or state it: D5 covers network responses only. |
| R4-23 | low | `sw.js:117-125`, `routes.js:66-69` | Also outside D5: paths not in the manifest (returned, not cached), model-like paths (`.bin`, `.onnx`, `weights`), and, with a peer build active, everything not in its manifest (straight to the origin). | code reading | List them in the docs; 502 unlisted scripts, workers and wasm. |
| R4-26 | low | mirror branch `docs/mirror-dnslink.md:5`, `:67` | Overstated. The first gateway load registers no worker yet, so nothing is verified; R4-01 lets a gateway bypass D5 later; an old CID carries its old `sw.js`, pins and `MIN_BUILD`, so a later revoke or floor bump does not reach it (R4-03). | code reading | Reword: only the CID from a trusted source protects a mirror boot. |
| R4-24 | info | `src/release/helia.js:61`, `:126` | The Helia rung is not wired (`pocagiReleaseHelia` is never set); peer re-broadcast (8.3) is never called. `blockstore.get` in the current interface yields an iterable, not a `Uint8Array`, so the adapter would reject every block. | code reading; not run against a real Helia | Wire and test against the real node, or drop the claim. |
| R4-25 | info | `staging.js` `switchBuild` | `switch-build` needs no proof of user consent and applies to all tabs: any same-origin script can switch to a newer committed, signed build, and open old tabs then lazy-load new files. Never downgrades. | code reading | Accept, or notify other tabs to reload. |

### Fix status, lane F3 (release build, publish, mirror)

| id | status |
|---|---|
| R4-05 | fixed: `build.sh` pins `webllm_bridge.js` as well as `sw.js`; `hosting_settings.js` is imported by `src/webllm_bridge.js` since 1d3f27f. The consent panel still needs a browser check |
| R4-06 | fixed: the hook publishes `web_demo/release/` and `deploy.sh` refuses a pinned build without it (`docs/release-publish.md`) |
| R4-16 | fixed: verification is in memory, keys required, signature first, paths contained, symlinks refused; `sw.js`, announcement and sidecar compared |
| R4-20 | fixed |
| R4-21 | fixed: `sign --dir` |
| R4-26 | fixed: `docs/mirror-dnslink.md` reworded |

## R0 threats

| R0 threat | status | evidence |
|---|---|---|
| 12.1 wrong chunk or manifest bytes | covered | page hash (`peer.js` `getChunk`, `update.js` `getChunk`), worker re-hash at commit and again on serve (`staging.js`), `store.put` refuses mismatches |
| 12.1 oversize `meta` or frames | covered | `peer.js` meta and 16 KiB checks |
| 12.1 stall and slow-loris | partial | silence times out; trickle does not (R4-10) |
| 12.1 false `have` | partial | costs more than one request (R4-07, R4-08) |
| 12.1 `want` flood | partial | rate and caps exist; R4-11, R4-15, R4-18 |
| 12.1 announcement and record flood | partial | size and signature checked; no rate limit (R4-09) |
| 12.1 old announcement / old signed manifest | covered | `verifyAnnouncement` not-newer; `verifyManifest` rollback; `MIN_BUILD` in the worker |
| 12.1 unsolicited response | covered | only open ids accepted |
| 12.1 freeze / withholding | partial | the origin rung exists, but R4-07 and R4-10 let one peer freeze |
| 12.1, 12.6 what peers learn | partial | only IP, up to 2 build stamps and hashes when serving, and hashes wanted; fetch is not consent-gated (R4-17) |
| 12.2 tampered assets to a good `sw.js` | partial | R4-01, R4-02, R4-23 |
| 12.2 tampered `index.html` | partial | verified for 200 only (R4-01) |
| 12.2 stale build replayed by origin | covered | installed-build rollback check (an older cached verification survives, R4-14) |
| 12.2 hostile `sw.js`, first load | uncovered by design | see below |
| 12.3 stolen release key | uncovered | verification of a revoke is right, delivery is missing (R4-03); clock bound covered |
| 12.3 stolen rotation key | uncovered | R4-04 |
| 12.4 replay | covered | `seq` monotonic, domain-separated signatures |
| 12.5 unsigned data into stores | covered | only hash-matched chunks; manifests only after signature |
| 12.5 huge or many manifests | covered | 512 files, 256 MiB, one stage, quota check |
| 12.5 junk from same-origin script | partial (accepted) | R4-22 |
| 12.5 low space | covered in Node | retention: 2 builds, 1 on mobile; the serving build is kept. On mobile there is then no previous build, so a revoke falls back to the origin |

### Also checked, no finding

- Signed bytes are `domain || canon(record without sig)`; the four release domains differ from the share domain; unknown fields are signed; strict Ed25519 on the noble path.
- `keyId` must match `pk`; a rotation record cannot add, retire or revoke a rotation key.
- Seeding is off by default in `peer.js` and `hosting_settings.js`; when off, `have` is empty and every `want` gets `none` (an upload already running finishes its chunk).
- Serving is by hash, from committed builds only.
- The worker answers only window clients of its origin; another origin cannot message it. A same-origin script can (inside the trust boundary, 12.7). Records it sends still need a rotation signature.
- Staged responses carry `COOP`, `COEP`, `CORP`, `nosniff`, `no-store` and the signed content type; `sw.js` and `__pocagi/*` are never answered.
- `sw_kill.js` clears the shell, chunk and manifest caches, the OPFS directory and the trust database.
- The mirror sidecar is unsigned and says so; nothing in the browser reads it. The risk is the operator copying its CID into DNS (R4-16).

## The `sw.js` trust gap: is it stated honestly?

R0 3 and 12.2 and the `sw_kill.js` route are honest: a hostile `sw.js` from the origin wins. Three things should be added: (1) the first visit verifies nothing, including on a mirror; (2) D5 covers only the response shapes and paths the worker checks (R4-01, R4-23) and not cache reads (R4-22); (3) the recovery claims of 7.2 and 12.3 are not implemented (R4-03, R4-04). No user-facing text should say "verified origin" until then.

## Only a browser or the live site can confirm

Not run here (no browser allowed on this PC); do on the Mac.

1. R4-01: a 203/404 navigation renders and runs script; a cross-origin redirected `?v=` script executes under COEP when the target sends CORP.
2. R4-02: the first load after a deploy with the old worker installed; how quickly the new worker takes over.
3. Whether Cloudflare or the VPS alters any listed byte (HTML injection, email obfuscation, minification, `.gz` re-encoding). Any change makes D5 fail: old shell, 502 assets.
4. Every file the app requests is in the manifest with the expected path (unstamped workers and ORT wasm, question 13.5).
5. `crossOriginIsolated === true` after `switch-build`, and wasm streaming compile from the staged stream.
6. `release/*.json` headers, and that `sw.js` is served `no-cache`.
7. Real quota and eviction behaviour (Safari, mobile), a ~70 MB commit inside the worker's lifetime, `navigator.connection` on Android and iOS.
8. The egui consent panel with the bridge loaded, and channel 2 negotiating with peers that lack the hook.
9. Mirror: gateway headers, first load without COOP/COEP, DNSLink.
