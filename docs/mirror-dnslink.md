# First-load mirror: IPFS + DNSLink (D4, stage S4)

Status: **proposal for Aditya's approval. Nothing in this file has been run.** No DNS change, no VPS change, no deploy was made by the lane that wrote it. Every numbered step below needs an explicit go on the exact step list (section 8).

Goal: a visitor who cannot reach `pocagi.com` (or distrusts it) can boot pocagi from a public gateway or an `ipfs://`-capable browser. The mirror is a **second path, not a safer one** (spec R0 section 12, 11.3).

**What protects a mirror boot is the CID, and only when it comes from a trusted source.** The CID names the exact bytes; a browser that fetches by CID itself (`ipfs://` with local verification) checks them, a plain HTTPS gateway is trusted to serve them. The signature checks in the page do not replace this:

- The **first load** from a gateway has no service worker yet, so nothing is verified: `index.html`, the bridge and `sw.js` run as the gateway sent them.
- Later loads are checked by the `sw.js` that gateway served (D5). A gateway that swaps `sw.js` is undefended, exactly as a compromised origin is.
- D5 itself covers only the response shapes and paths the worker checks. Review finding R4-01 (`docs/W4-security-review.md`) lets a tampering gateway or CDN get script past it by changing the response shape; do not count on D5 against a gateway until that is fixed and checked in a browser.
- An **old CID is a frozen release**: it carries its own `sw.js`, pinned keys and `MIN_BUILD`. A later revoke, key rotation or floor raise does not reach it (R4-03), and old CIDs stay fetchable for as long as anyone holds the blocks.

No user-facing text should call a gateway boot "verified".

## 1. What the build step produces

`POCAGI_RELEASE=1 POCAGI_MIRROR=1 bash build.sh` (on the Mac, after the key is available) runs `scripts/release_hook.sh`, which after the signed manifest and `latest.json` calls `scripts/release_car.mjs pack`:

| File in `release-out/` | What |
|---|---|
| `mirror-<build>.car` | CARv1, root = UnixFS directory, CIDv1 (base32 `bafy...`), raw leaves, 256 KiB fixed chunks, balanced layout, no mtime or mode. Deterministic: the same build dir and the same signed manifest give the same CID. |
| `mirror-<build>.json` | Sidecar `pocagi.mirror/v1`: `rootCid`, `dnslink` (`/ipfs/<cid>`), `manifestHash`, `carSha256`, `carBytes`, `blocks`, `files`. **Unsigned, a hint**: the CID is never inside the signed manifest (that is circular), so the signed bytes are untouched. |

The directory is the tree the origin serves: the whole build dir (including root `sw.js`, which is not a release file but must be reachable) plus `release/manifest-<build>.json` and `release/latest.json`. The hook then runs `release_car.mjs verify --dir <build>` (unpack in memory without writing anything; check the manifest signature against `release/keys.json` first, then every file against the manifest, the announcement, `sw.js` against the build's and the sidecar's CID, size and hash). A CAR with `..`, absolute or backslash paths, symlinks or duplicate names is refused. These checks show that the CAR matches what was signed; `sw.js` is not signed, so `--dir` needs your own build to compare with. The CAR holds `release/manifest-<build>.json` and `release/latest.json` only, not the chunk files or revoke records the origin also serves (`docs/release-publish.md`). Manual use: `node scripts/release_car.mjs pack|unpack|verify`. Without `POCAGI_MIRROR=1` nothing changes. An unsigned manifest is refused (a mirror of it could not boot).

Size of the test fixture build: 826 499 bytes of files, 565 922 bytes of CAR (dedup of identical blocks; the real build is about 70 MB and compresses little, so expect the CAR to be about the build size plus ~0.5 percent of block framing; measure on the Mac, not assumed).

No new dependency was added. `ipfs-unixfs-importer` and `ipfs-unixfs-exporter` were already installed (as dependencies of `@helia/unixfs`, which `package.json` already lists); they are now named in `devDependencies` so the build does not rely on hoisting. Build and test use only these two plus `multiformats`.

## 2. What happens on a gateway (checked from Node and from the sources; not run in a browser)

Checked: `index.html` and the bridges reference everything as `./...`; `pwa.js` registers `./sw.js` with scope `./`; `sw.js` derives paths from `registration.scope` (`src/pwa/routes.js relPath`). So the app works from `/ipfs/<cid>/` and from `<cid>.ipfs.<gw>/` with no URL change. Tests cover the rewriting for a path gateway, a subdomain gateway and a DNSLink gateway (`test/release_mirror.test.js`).

What breaks or differs (document, do not hide):

| Item | Effect | Fallback / note |
|---|---|---|
| **COOP/COEP** | Gateways do not send `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy`. On the **first** page load `crossOriginIsolated` is false, so `SharedArrayBuffer` and anything that needs it (threaded ORT wasm) is unavailable. | After the worker takes control, responses it stages carry COOP/COEP/CORP (`src/pwa/staging.js`), so a reload restores isolation. The app's own wasm is built without shared memory. Threaded ONNX falls back to one thread on the first load. Not verified in a browser: part of the live check (section 6). |
| **Path gateway shares an origin** between unrelated sites | `localStorage`, IndexedDB and caches are shared with every other site on `ipfs.io`. Scope is `/ipfs/<cid>/`, so workers of other sites cannot control us, but data is not isolated. | Prefer the subdomain or DNSLink form. Say so in the UI before offering a path-gateway link. |
| **Every release is a new CID, so a new origin on subdomain gateways and a new scope on path gateways** | The service worker, saved chats, model cache and pins do not carry over between releases on `<cid>.ipfs.*`. | Use the DNSLink form (`https://pocagi.com.ipns.<gw>/` or `ipns://pocagi.com`): the origin is stable across releases. |
| **Caching and redirects** | Gateways serve `Cache-Control: immutable` for `/ipfs/`, so `index.html` is never "no-store"; `/ipfs/<cid>` redirects to `/ipfs/<cid>/`. | Harmless: a new release is a new CID. DNSLink (`/ipns/`) responses carry a short TTL. |
| **Content types** | Gateways pick the type from the extension, not from our table (R0 11.2). `.wasm`, `.js`, `.json`, `.webmanifest` are normally right. | Live check asserts the wasm and sw.js types. `sw.js` must be JavaScript or registration fails. |
| **`build_check` fetch, `Content-Encoding`** | The reload notice fetches `./?build_check=`; a gateway answers with `index.html`. `.gz` files are served as plain files, as the app expects. | None needed. |
| **Cross-origin calls** | The relay, Hugging Face and Helia stay cross-origin. Under COEP (after the worker is in control) Hugging Face needs CORP/CORS as on pocagi.com today. | Unchanged from the origin. |
| **Gateway as a single point of trust for `sw.js`** | A malicious gateway can serve a different `sw.js`. | Only a CID obtained from a trusted place (our DNSLink record, our site, the release notes) protects this. The sidecar's `rootCid` is published for that; the sidecar is unsigned, so it is no better than the channel it came from. |
| **Cold content** | A gateway fetches blocks from the IPFS network on the first request; a first fetch of a 70 MB tree through a public gateway can take minutes if nobody pins it. | This is why the mirror is pinned (section 4). |

## 3. DNSLink record (needs Aditya's go; not done)

- **Record:** `TXT  _dnslink.pocagi.com  "dnslink=/ipfs/<rootCid>"`, TTL 300 s while we test, 3600 s later.
- **Who sets it:** Aditya, in the DNS provider's panel (DNS is not touched by any lane or script). The DNS provider and whether its API token may be kept on the Mac are an open question (section 9).
- **Effect:** `ipns://pocagi.com`, `https://pocagi.com.ipns.dweb.link/` (and other DNSLink gateways) serve the build. It does **not** change what `https://pocagi.com/` serves: the A/CNAME records stay as they are. (If that name is not wanted for the record, the same mechanism works for `_dnslink.mirror.pocagi.com`; the gateway host would then be `mirror.pocagi.com.ipns...`.)
- **Per release:** after `build.sh` and a successful `release_car.mjs verify` and a pin (section 4), the Mac changes the one TXT value to the new `dnslink=/ipfs/<cid>` from `mirror-<build>.json`. Manual panel edit by default; automation only if Aditya approves a **zone-scoped DNS-edit token kept in the macOS Keychain** (never in the repo or on the VPS). A publish script is not written yet (it would be a Mac-only step; open question 2).
- **Order matters:** sign, pack, verify, pin and confirm the gateway serves it (E2E_LIVE check), **then** move the TXT record. Never point DNSLink at a CID that is not pinned.

## 4. Pinning

Constraint: oracle-mumbai has under 1 GB of RAM and no Docker; building Rust there already OOMs (PLAN.md). Options, lightest first:

| Option | VPS memory | Notes |
|---|---|---|
| **A. Pinning service (recommended), driven from the Mac** | 0 | After `pack`, the Mac uploads `mirror-<build>.car` (or asks the service to pin by CID) through the IPFS Pinning Service API (for example Pinata, Filebase or web3.storage; the free tiers hold 1 GB or more, so 2 to 3 builds of ~70 MB fit). Pin names `pocagi-<build>`. Also gives public-gateway reachability without our VPS in the path. Needs an account and an API token (Keychain), so it is Aditya's decision. |
| **B. Kubo (go-ipfs) on the VPS, low-power** | Estimated 100 to 250 MB resident with `--profile=lowpower`, `Routing.Type=dhtclient`, `Swarm.ConnMgr` (Low 20, High 40), `GOMEMLIMIT=180MiB`, no gateway or API on a public port. **An estimate, not measured here**; on a 1 GB box with the relay and `server/app.ts` it may be tight. A single static binary, no Docker. | Run as its own systemd unit with `MemoryMax=300M` so an overrun kills only Kubo. Import with `ipfs dag import mirror-<build>.car` (stream, constant memory) and `ipfs pin add`. Disk: ~70 MB per build, keep 3. |
| **C. Helia in the relay** | not recommended | The relay is a small Rust libp2p node (pubsub only, `relay/README.md`). Adding block storage there changes its footprint and attack surface. Not proposed. |

Recommendation: **A as the primary pin; B only if Aditya wants a pin on infrastructure he runs, after checking `free -m` on the VPS first.** Two independent pins beat one.

How the relay "pins each release", without touching `server/app.ts` (the VPS copy is hand-edited and must never be overwritten or synced): the relay does not need to do it. The release step on the Mac does `scp mirror-<build>.car` to a staging dir and runs the pin command over ssh (option B), and/or calls the pinning API (option A). Nothing on the VPS reads the manifest or the CAR; nothing in `app.ts` or the relay changes. If Aditya prefers the VPS to pull on its own, a systemd timer running `ipfs pin add` for the CID in `https://pocagi.com/release/mirror.json` is possible, but that needs a deploy of one more static file and is not proposed now.

## 5. Rollback

- **Bad release on the mirror:** set the TXT value back to the previous `dnslink=/ipfs/<prevCid>` (kept in `release-out/mirror-<prevBuild>.json`; keep the last 3 builds pinned so this is always possible). With TTL 300 s it takes effect in about 5 minutes (resolver and gateway caches may take longer).
- **Stop the mirror entirely:** delete the TXT record. `pocagi.com` itself is untouched.
- **Unpin:** pinning service: delete the pin by name; Kubo: `ipfs pin rm <cid>` then `ipfs repo gc`. Do not unpin before the TXT no longer points at it.
- **A signed revoke or `minBuild` raise does not repair old CIDs.** An old CID installs its own `sw.js`, which refuses only builds below the `minBuild` compiled into *it* and knows no later revoke (R4-03). Rolling DNSLink forward protects visitors who use DNSLink; anyone holding an old CID keeps booting the old release.
- **Key compromise:** rotate keys as in R0; the mirror is rebuilt and re-pointed like any release.

## 6. Live check (Mac, after approval; not run by lanes)

`test/release_mirror_live.test.js` is skipped unless `E2E_LIVE=1` and `MIRROR_CID` are set:

```
E2E_LIVE=1 MIRROR_CID=<root cid> MIRROR_GATEWAY=https://ipfs.io MIRROR_KEYS=release/keys.json \
  MIRROR_DNSLINK_HOST=pocagi.com node --test test/release_mirror_live.test.js
```

It checks, from Node, that the gateway serves `index.html`, `sw.js`, `release/latest.json`, the signed manifest (signature against the pinned key) and every manifest file by sha256, and optionally that `_dnslink.<host>` carries the CID. The browser part (the worker installs from the gateway origin, `crossOriginIsolated` after a reload, the app boots) is a manual or Playwright step on the Mac against a subdomain gateway; the lane did no browser work.

## 7. Memory and cost summary

Build host: packing holds the whole build and the CAR in memory (about 2 x 70 MB). Mac only. VPS: 0 MB with option A; an estimated 100 to 250 MB with option B (unmeasured). Browser: nothing new ships to the page.

## 8. Exact step list for approval (nothing is run until each step gets a go)

1. (Mac) Choose the pinning route: A (service + token in Keychain), B (Kubo on the VPS), or both.
2. (Aditya, DNS panel) Create `TXT _dnslink.pocagi.com` = `dnslink=/ipfs/<cid of the first mirror build>`, TTL 300. Needs a built, signed, packed, pinned and gateway-checked build first.
3. (VPS, only for B) Install the Kubo binary, create a systemd unit with `MemoryMax=300M`, init with the lowpower profile. Print `free -m` before and after. Each command is shown to Aditya first.
4. (Mac, each release) `POCAGI_RELEASE=1 POCAGI_MIRROR=1 bash build.sh`; upload or `scp` the CAR; pin; run the live check; update the TXT value.
5. Rollback as in section 5.

## 9. Open questions

1. Which pinning route (A, B, both) and which service, if A?
2. Should a Mac-side `mirror_publish` script update the TXT record by API (token in Keychain), or stay a manual panel edit?
3. Record on the apex (`_dnslink.pocagi.com`, as the plan says) or on `mirror.pocagi.com`? Apex is simpler for `ipns://pocagi.com`.
4. Is the first-load COOP/COEP gap acceptable (single-thread ORT until the reload)? A worker-side workaround (adding the headers to the first response) is possible but only once a worker exists, so it does not help the very first paint.
5. Does the real release CAR fit the chosen pinning service's free tier (measure on the Mac)?
