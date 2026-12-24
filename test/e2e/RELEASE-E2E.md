# Release e2e (`test/e2e/release.spec.cjs`)

Browser suite for the p2p release flow of `specs/R0-release-v1.md`: a visitor upgrades its app shell from another
visitor's storage with the origin dead, and refuses what the signed-release rules say it must refuse.
**Runs on the Mac only** (needs Chromium; never launch it on the Linux PC, its GPU crashes under browser load).

## Run it

```bash
npm install                      # esbuild builds the service worker for the generated builds
E2E_GENERATED=1 E2E_RELEASE_PORT=8799 npm run test:e2e -- test/e2e/release.spec.cjs
```

- `npm run test:e2e` is `bash test/e2e/run.sh`; the extra argument selects this spec. Add `--headed` to watch,
  `-g "tampered"` for one case, `E2E_CHANNEL=chrome` to use installed Chrome (as for the other specs).
- `E2E_RELEASE_PORT` is optional (default: a free port). The suite starts its own origin; it does **not** use the
  `bun server/app.ts` that `playwright.config.cjs` also starts (that one is only started, never asked).
- No swarm room is used (`room=e2e-…` is for the egui swarm specs); the suite never touches signalling backends.
- One of the two is required: `E2E_GENERATED=1` runs on the small generated pages.
- `POCAGI_ROOT=/path/to/web_demo` swaps the generated pages for the real build: it is copied, `sw.js` and `release/` are
  dropped, `index.html` is re-stamped, one extra file makes N+1 differ, and the manifest and `sw.js` are rebuilt and pinned
  with the throw-away keys. In that mode `release.spec.cjs` tells releases apart by the page's `pwa.js?v=`
  stamp and by `e2e-variant.json` (the extra file), and leaves out the `window.__E2E_BUILD` check.

## Setup the suite builds (all in a temp dir, removed afterwards)

- Throw-away TEST keys, new each run, seeds only in memory, passed to `scripts/release_manifest.mjs sign` with
  `--seed-stdin --no-keychain` (so the Keychain, where the real key lives, is never read). They are not the labelled
  fixture keys, which the build CLI refuses. A second, unpinned key plays the attacker.
- Builds dated relative to now: `n0 < n1 < n2` (n1 = "N", n2 = "N+1"), each built, signed and pinned into an esbuild
  bundle of `src/pwa/sw.js`; `n2x` = same stamp as n2 with other content; `n2bad` = n2's stamp signed by the attacker key.
- One in-process origin (`release/origin.cjs`) serves a different build per host (`rel-a-1.localhost`, …), sends
  COOP/COEP/CORP like `server/app.ts`, records every request, and can be switched **down** per host (connections die).

Roles: **A** = seeder; origin serves N+1, and its service worker holds N+1 *committed*. **B** = visitor on N whose origin
is then switched down. (The brief's "A on N, B on N+1" is read as: B ends on N+1; see open questions.)

## Cases

| # | Test | Proves |
|---|---|---|
| 1 | B upgrades from A over peers | With B's origin dead, manifest and every chunk come from A's storage; B's own origin saw 0 requests (and so did A's); `staged` event with `source:"peers"`; staging does not switch (`installedBuild` stays N); after `switch-build` + reload the page is N+1. |
| 2 | tampered chunk | (a) an honest page hashes, drops the bad chunk (never written), commit says `incomplete`, retry from an honest source commits; (b) a hostile page that writes the bad bytes anyway: the worker's own re-hash at `stage-commit` answers `bad-chunk`, deletes it, commits nothing, `switch-build` is `not-committed`, B stays on N. The worker is the trust boundary. |
| 3 | older signed build | A correctly signed build older than the installed one is `rollback` at `stage-begin`; no chunk is requested; commit and switch are refused. |
| 4 | wrong-key manifest | A well-formed newer manifest signed by an unpinned key is `unknown-key`; the right `keyId` with the attacker's signature is `bad-sig`. |
| 5 | boot offline on N+1 | After the upgrade, a cold tab with the origin down and the seeder closed gets N+1 from the worker: document, scripts, payload with the signed content type, no origin requests. |
| 6 | equivocation | Same build, different `manifestHash`, same key: `equivocation`, an `equivocation` message reaches the page, the first release stays installed and served. |
| 7 | revoke fallback | A revoke signed by a pinned rotation key (a forged one is refused) for the active build: `revoked` and `switch-fallback` (`reload:true`) messages, staged build evicted, B returns to the origin's N after reload, and N+1 can no longer be staged (`revoked`). |
| 8 | headers after switch | `crossOriginIsolated === true` (and `SharedArrayBuffer`) on the staged document and in a worker; the navigation and every staged file carry COOP/COEP/CORP, `nosniff`, `no-store`, the manifest's `Content-Type`, no `Content-Encoding`, `x-pocagi-source: staged`. |

## What is stubbed, and why

The channel-2 WebRTC transport and `src/release/update.js` (R3-update, not merged when this was written) are **not** driven.
The suite plays the page's job of spec 10.3 itself (`release/peers.cjs: pull`) over the real worker message API
(`stage-begin`, `stage-commit`, `switch-build`, `status`, `trust-record`), and a "peer" is anything that returns a
manifest by hash and a chunk by hash (A's actual Cache API contents, or a rogue serving files from disk). Because the
worker verifies everything itself, these cases hold for any carrier. When R3-update lands, a follow-up should add
a case that triggers the upgrade through its entry point and the real data channel.

## Not verified when written

Nothing here was run in a browser (Linux PC rules). Checked: `node --check` on every file, and the Node side of the fixtures
(builds, signing via the CLI, pinned `sw.js`, revoke records verified with `src/release/manifest.js`). Likely first-run
issues: Playwright's `response.headers()` for a worker-fulfilled navigation (case 8), timing of the first service-worker
claim, `*.localhost` resolution on IPv6-only setups (the server listens on `::`, falling back to IPv4).

# Security review checks (`test/e2e/release_review.spec.cjs`)

The checks of `docs/W4-security-review.md` ("Only a browser or the live site can confirm") that a local Chromium can
make. **Mac only**, as above.

```bash
E2E_GENERATED=1 E2E_RELEASE_PORT=8799 npm run test:e2e -- test/e2e/release_review.spec.cjs
```

The suite reuses the fixtures and origin above. `origin.override(host, path, {status, body, headers, location})` makes
one path of the origin hostile; `page.route()` would not see the service worker's own requests.

| Test | Proves |
|---|---|
| R4-01 navigation 203 / 404 / 500 (three tests) | With an HTML body carrying a script, a controlled page gets the cached verified shell, or with no cached shell the fixed 502 page. The script never runs. Control: it does run with service workers blocked. |
| R4-01 cross-origin redirect | A `?v=` script redirected to another origin that sends CORP and ACAO is a 502 as a script tag, a `no-cors` fetch and a `cors` fetch; nothing runs or is cached. Control: without the worker it runs under COEP. |
| R4-01 status and same-origin redirect | The same script answered 203, 206, 404, 500 or a same-origin redirect is a 502 and is not cached. |
| R4-02 first load after a deploy | With the old worker still serving (the new `sw.js` held back with a 503), the new signed `index.html` and script load with no 4xx or 5xx. Then the new worker takes over, again with none; the `takeover-ms` annotation records how long. |
| R4-23 unlisted code | Every `.js`/`.mjs`/`.wasm` requested by a first and a controlled load is in the manifest (listed in the `code-requested` annotation). Unlisted ones the origin serves get 502, stamped or not. |
| R4-22 tampered Cache Storage | A planted script is not served offline and is replaced from the origin when up; a planted offline shell gives the 502 page (origin failing) or a failed load (origin dead). Control: genuine entries do serve offline. |
| browser check 5 | On a staged build with the origin down, `crossOriginIsolated` and `SharedArrayBuffer` hold on two reloads and in a new tab. |

Limits:

- The R4-23 request check means little on the generated pages (two scripts). Run it with the real build:
  `POCAGI_ROOT=/path/to/web_demo E2E_RELEASE_PORT=8799 npm run test:e2e -- test/e2e/release_review.spec.cjs -g R4-23`
  (`E2E_SETTLE_MS`, default 3000, is the wait after each load). It sees only what a plain load requests: workers and
  ORT wasm that load on a model, document or OCR action are not triggered. With `POCAGI_ROOT` set, the tests that
  tamper with `app.js` skip.
- Not covered: Cloudflare or VPS rewriting of bytes, live headers, quota and eviction, mobile, the egui consent panel,
  wasm streaming compile from a staged stream, mirrors.
- Written without a browser: only `node --check`, the fixtures and the origin overrides were run.

# Sharing over Trystero and channel 2 (`test/e2e/release_trystero_share.spec.cjs`)

Two tabs meet through `src/signal_trystero.js` and one gets a signed release from the other over data channel 2, with the
real `bootRelease()`, `peer.js`, `hosting_settings.js` and service worker. **Mac only**, as above. Needs Playwright 1.48
or newer (`routeWebSocket`) and `bun` (the config starts `server/app.ts`, which this spec does not use).

```bash
npm install
npm run build:signal                       # web_demo/signal_trystero.js; rebuild after changing src/signal_trystero.js
E2E_GENERATED=1 E2E_RELEASE_PORT=8799 npm run test:e2e -- test/e2e/release_trystero_share.spec.cjs
```

- Signalling is local: every WebSocket is answered in the test process. The default Nostr relay URLs reach a stub relay,
  torrent and MQTT sockets are closed, and ICE uses no STUN server (Chromium's mDNS candidates are switched off).
- Cases: B gets N from A and boots it offline; B's consent off; A's seeding off; a chunk tampered in A's storage (A
  withholds it); a chunk tampered on the wire (B drops the link).
- Not covered: the egui app and its identity (the link hello is signed by a stand-in), and public relays, trackers,
  brokers or NAT traversal.
- A failure of the first case with no `have` on B may be real: channel 2 is negotiated on both sides separately, so a
  `have` sent before the other side has created its channel could be lost.
