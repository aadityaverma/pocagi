# What a release publishes to the origin

`POCAGI_RELEASE=1 bash build.sh`, run where the signing key is, ends with `scripts/release_hook.sh`: build the manifest, `sign --dir` (re-verifies the tree), `announce`, then `release_manifest.mjs publish`, which writes `web_demo/release/`. `deploy.sh` syncs that with the rest of `web_demo/`.

| File under `web_demo/release/` | URL | Requested by |
|---|---|---|
| `manifest-<build>.json` | `/release/manifest-<build>.json` | `sw.js` install and navigation check (`src/pwa/staging.js`), `src/release/update.js` |
| `latest.json` | `/release/latest.json` | `update.js` `checkOrigin` |
| `chunk/<sha256>` (no extension) | `/release/chunk/<sha256>` | `update.js` `getChunk` |
| `revoke-<seq>.json`, `keyrot-<seq>.json` | `/release/revoke-<seq>.json`, `/release/keyrot-<seq>.json` | nothing yet (R4-03) |

The records are copied from `release/` (next to `keys.json`; `POCAGI_RELEASE_RECORDS` overrides) and each is verified against the pinned rotation key first.

`release/` is never part of the manifest: the tooling skips it when it hashes the build.

Signing on another machine than the build: copy the build tree and `manifest.unsigned.json` to the key holder's machine, then run `sign ... --dir <tree>`, `announce` and `publish <tree>` (the hook prints the three commands), and deploy that tree.

## The deploy gate

`deploy.sh` runs `release_manifest.mjs check-publish web_demo --build <stamp>` before it touches the server. When `web_demo/sw.js` carries release pins, the deploy is refused unless the signed manifest, `latest.json` and every chunk are there and match the tree. So once `release/keys.json` exists, every deploy needs a signed build. An unpinned `sw.js` (the kill switch `sw_kill.js` included) passes.

## Server: no change needed, one proposal

The files are plain static files, which the server already reads from disk. Nothing in `server/app.ts` has to change, and the VPS copy was not looked at: check the live URLs after the first release deploy.

**Proposal, not applied** (merge by hand into the live `app.ts`, never sync `server/app.ts` over it):

1. Answer a missing `/release/*` file with 404. Today's snapshot falls back to `index.html` with status 200. The clients reject it (it is not a manifest, and its hash matches no chunk), but a 404 is clearer and costs no bandwidth.
2. Optionally serve `/release/chunk/*` with `Cache-Control: public, max-age=31536000, immutable`: the name is the content hash.

## Disk on the VPS

`rsync` does not delete, so chunks of earlier builds stay (only changed files add new ones), and the five `web_demo.bak.*` copies include them. A release adds about the size of the changed files, and the first one about the size of the whole build in each copy made after it. Check `df -h` before the first release deploy and prune old `release/chunk/` files by hand when needed.
