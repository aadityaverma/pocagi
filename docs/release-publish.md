# What a release publishes to the origin

`POCAGI_RELEASE=1 bash build.sh`, run where the signing key is, ends with `scripts/release_hook.sh`: build the manifest, `sign --dir` (re-verifies the tree), `announce`, then `release_manifest.mjs publish`, which writes `web_demo/release/`. `deploy.sh` syncs that with the rest of `web_demo/`.

| File under `web_demo/release/` | URL | Requested by |
|---|---|---|
| `manifest-<build>.json` | `/release/manifest-<build>.json` | `sw.js` install and navigation check (`src/pwa/staging.js`), `src/release/update.js` |
| `latest.json` | `/release/latest.json` | `update.js` `checkOrigin` |
| `chunk/<sha256>` (no extension) | `/release/chunk/<sha256>` | `update.js` `getChunk` |
| `revoke-<seq>.json`, `keyrot-<seq>.json` | `/release/revoke-<seq>.json`, `/release/keyrot-<seq>.json` | `update.js` record probe (R4-03) |

The records are copied from `release/` (next to `keys.json`; `POCAGI_RELEASE_RECORDS` overrides) and each is verified against the pinned rotation key first.

`release/` is never part of the manifest: the tooling skips it when it hashes the build.

## Revoked builds and keys in sw.js

`release_manifest.mjs pins` (run by `build.sh`) stamps `sw.js` with every revoke record found in `release/` (or `POCAGI_RELEASE_RECORDS`) and its `past/` subdirectory, so revokes hold even after the rotation key changes. The manifest records the hash of that pinned `sw.js` (`sw.sha256`), so re-pinning for a new record means building, signing and publishing again. The build machine needs those records. When replacing the rotation key, move the old records to `release/past/`, list the old public key in `keys.json` under `pastRotationKeys`, and start new records at `seq` 1. Never delete a revoke record.

Signing on another machine than the build: copy the build tree and `manifest.unsigned.json` to the key holder's machine, then run `sign ... --dir <tree>`, `announce` and `publish <tree>` (the hook prints the three commands), and deploy that tree.

## The deploy gate

`deploy.sh` runs `release_manifest.mjs check-publish web_demo --build <stamp>` before it touches the server. When `web_demo/sw.js` carries release pins, the deploy is refused unless the signed manifest, `latest.json` and every chunk are there and match the tree, `sw.js` included (its hash against `sw.sha256`). So once `release/keys.json` exists, every deploy needs a signed build. An unpinned `sw.js` passes, unless this build's published manifest records a different hash; the kill switch `sw_kill.js`, copied byte for byte, always passes.

## Edge proxies must not rewrite signed files

The service worker accepts `index.html` and the other release files only when their bytes hash to the signed manifest (`sw.js` is recorded there too). An edge proxy that changes one byte, even for some clients only, makes a returning visitor get 502 "this file failed release verification". Cloudflare Web Analytics did this on 2026-12-24: it added its beacon script to `index.html` for browser User-Agents, while `curl` got the signed bytes.

Turn these off for the site in the Cloudflare dashboard (menu names move between dashboard versions; these paths were not checked against the live dashboard):

| Feature | What it changes | How to turn it off |
|---|---|---|
| Web Analytics automatic setup | injects `beacon.min.js` into HTML | Account home > Analytics & Logs > Web Analytics > the site > Manage site > **Disable** (or "Enable with JS Snippet installation" and add no snippet) |
| Email Address Obfuscation | rewrites addresses in HTML, adds a decoder script | the zone > Scrape Shield > Email Address Obfuscation > Off |
| Rocket Loader | rewrites `<script>` tags, adds its loader | the zone > Speed > Optimization > Content Optimization > Rocket Loader > Off |
| Auto Minify | rewrites HTML, CSS and JS | retired by Cloudflare in 2024; if the zone still shows it, Speed > Optimization > Content Optimization > uncheck all three |
| Mirage | rewrites how images load (script in HTML) | the zone > Speed > Optimization > Image Optimization > Mirage > Off (being retired) |
| Polish | recompresses images, so signed icons change | the zone > Speed > Optimization > Image Optimization > Polish > Off |

The same applies to anything else that edits responses: Cloudflare Fonts and Automatic HTTPS Rewrites (SSL/TLS > Edge Certificates), Zaraz, Bot Fight Mode's JavaScript detections (Security > Bots), and any Worker or Snippet on the route. A Configuration Rule (Rules > Configuration Rules) can switch several of these off for one hostname.

The origin can also send `Cache-Control: no-transform` (for example `no-store, no-transform` on `index.html` and `sw.js`, edited by hand in the live `app.ts`). This is **not guaranteed** to stop every Cloudflare feature, so turn the features off and let the check below confirm it.

### What deploy.sh checks

After a signed release is synced, `deploy.sh` runs `scripts/verify_live.sh`: it fetches `https://pocagi.com/`, `/index.html` and `/sw.js` twice, with curl's User-Agent and with a desktop Chrome User-Agent and browser-like headers (`Cache-Control: no-cache`, no query string), and compares each body's sha256 with the signed manifest. Any difference, or a fetch that is not 200, makes the deploy exit non-zero and print the command that restores the backup. Run the same check at any time, from the tree that is deployed:

```bash
bash deploy.sh --verify-only
```

Set `VERIFY_CHROME_UA` to use a newer User-Agent. The check sees only what these requests get: a rewrite that depends on the visitor's country, cookies, TLS fingerprint or a real browser can pass it, so after changing edge settings also load the site twice in a real browser. It does not fetch the other release files.

## Server: no change needed, one proposal

The files are plain static files, which the server already reads from disk. Nothing in `server/app.ts` has to change, and the VPS copy was not looked at: check the live URLs after the first release deploy.

**Proposal, not applied** (merge by hand into the live `app.ts`, never sync `server/app.ts` over it):

1. Answer a missing `/release/*` file with 404. Today's snapshot falls back to `index.html` with status 200. The clients reject it (it is not a manifest, and its hash matches no chunk), but a 404 is clearer and costs no bandwidth.
2. Optionally serve `/release/chunk/*` with `Cache-Control: public, max-age=31536000, immutable`: the name is the content hash.

## Disk on the VPS

`rsync` does not delete, so chunks of earlier builds stay (only changed files add new ones), and the five `web_demo.bak.*` copies include them. A release adds about the size of the changed files, and the first one about the size of the whole build in each copy made after it. Check `df -h` before the first release deploy and prune old `release/chunk/` files by hand when needed.

## Companion and extension downloads (`pocagi.artifacts/v1`)

Provisional: signing these with the release key is decision D10 (specs/C6-distribution.md), not yet confirmed by the owner. Nothing here uploads anything.

One directory per product, holding only the final files (OS-signed already). Then, with `T="node scripts/release_manifest.mjs artifacts"`:

```bash
# anywhere, no key
$T build dist/agent --product agent --version 0.1.0 --out out/agent.unsigned.json   # --meta meta.json for platform / os_sig
# on the Mac (Keychain item pocagi-release-ed25519)
$T sign out/agent.unsigned.json --dir dist/agent --out out/artifacts-agent.json
# download data for pocagi.com/download; all products' files in one directory
$T page out/artifacts-agent.json out/artifacts-extension.json --dir dist/all --out download
```

`meta.json` is `{"<file name>": {"platform": "...", "version": "...", "os_sig": {"kind": "..."}}}`, each part optional. `--prev`, `--build` and `--key-id` work as for `build` above. `page` writes `download/artifacts.json` (the signed records) and `download/SHA256SUMS`.

### Checking a download

From a checkout of this repository (it holds the public keys in `release/keys.json`; do not take them from the download site):

```bash
node scripts/release_manifest.mjs artifacts verify artifacts.json --file pocagi-agent-x86_64-unknown-linux-gnu.tar.xz
```

`ok <name>: <product> <version> <platform> build <build>` and exit 0 means the file is the one the release key signed; anything else exits non-zero. Check the build is the one you expect: an old signed record still verifies. `--dir <dir>` checks every listed file instead. `sha256sum -c --ignore-missing SHA256SUMS` catches a broken transfer only, since `SHA256SUMS` is not signed.
