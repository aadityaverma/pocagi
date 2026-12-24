# pocagi verify (browser extension, lane R5-ext)

An MV3 extension for Chrome, Edge and Firefox that keeps pocagi's release keys **outside** pocagi.com.

1. **Pins** are built into the package from `release/keys.json` (`build.mjs`, same step as `release_manifest.mjs pins`).
2. **Checks** hourly: signed revoke/rotation records, `release/latest.json`, the signed manifest (verifier:
   `src/release/manifest.js`), then `sw.js` and `sw.js?v=<build>` against the manifest's `sw.sha256`.
3. **Warns** with a badge (`!` red: mismatch or refused; `?` amber: cannot verify) and in the popup. It never blocks or
   redirects the site. A warning stays until a check passes.
4. **Offline copy** (opt-in, Chrome and Edge only): the verified shell, stored with `src/release/store.js`, booted from
   `boot.html`.

```
node extension/build.mjs                 # needs release/keys.json with real public keys; refuses fixture keys
                                         # -> extension/dist/{chrome,edge,firefox}/ and pocagi-verify-<browser>.zip
```

Nothing uploads to a store. The Edge zip is the Chrome package.

## `sw.sha256` in the release manifest

`release_manifest.mjs build` writes `"sw": { "sha256": "<64 lower-case hex>" }`, the hash of the final, stamped and
pinned `sw.js` (R0 4.3); the signature covers it. The check passes when both `sw.js` and `sw.js?v=<build>` hash to it,
and shows a red mismatch when either differs. A build signed before the field existed reports `unverified [no-sw-entry]`
with an amber badge until the next release is published.

## Permissions

| Manifest entry | Why |
|---|---|
| `storage` | Accepted build (no-rollback floor), revoke/rotation records, last result, the offline opt-in |
| `alarms` | Hourly check, and one re-check 5 minutes after a mismatch |
| host `https://pocagi.com/*` | Fetch `sw.js` and `release/*` without depending on the origin's CORS headers |

Not requested: `<all_urls>`, `tabs`, `webRequest`, `webNavigation`, `declarativeNetRequest`, `cookies`, `scripting`,
content scripts, `unlimitedStorage`, `notifications`, `nativeMessaging`, `offscreen` (seeding is R5-seed).
`tabs.create` (opening `boot.html`) needs no permission. Firefox users can withhold the host permission; the popup
then says so and offers to request it.

Other manifest entries that are not permissions: the CSP adds `'wasm-unsafe-eval'` (the app is wasm) and keeps
`script-src 'self'`; the two `cross_origin_*` keys (Chrome, Edge) isolate extension pages so `SharedArrayBuffer` can
work. Nothing is web-accessible, so no website can open the boot page or probe for its files.

## What the check does not prove

- The origin can tell the extension's fetch from the browser's service worker update (no `Service-Worker` header) and
  serve each different bytes. The check catches careless or lazy tampering; it is not a proof.
- It does not see what a tab actually registered. A hostile origin can register another worker URL, or none, and serve
  hostile HTML. Only `sw.js` is checked, not the live pages.
- A browser's installed worker can differ from what the origin serves now.
- The kill switch (`sw_kill.js` copied over `sw.js`) shows as a mismatch.
- If a deploy has updated `latest.json` but not yet `sw.js`, one check can report a mismatch; the 5-minute re-check
  clears it. The opposite order is handled (the next build's signed manifest is checked).
- A hostile extension update through a stolen store account bypasses everything here.

## The offline boot

Works by design (**not yet run in a browser**, see `TESTING.md`): the background service worker answers
`chrome-extension://<id>/app/*` from stored chunks. On every request the manifest signature, revocations and floor,
each chunk hash and the file hash are checked again. Inline scripts in `index.html` are served as files
(`app/__inline/N.js`), derived from the verified bytes, because MV3 forbids inline scripts.

Size: the cap is 128 MiB per copy (the shell is about 70 MB). A build over it is not downloaded and the previous copy
stays. During an update old and new are both stored for a moment (up to twice the cap). The browser may evict the copy
under disk pressure, since `unlimitedStorage` is not requested.

Cannot work from an extension origin:

- **Your pocagi.com data is not there.** localStorage, IndexedDB, OPFS and caches belong to `chrome-extension://<id>`:
  no conversations, documents or downloaded models from the website. Models must be downloaded again.
- **No service worker for the app.** `pwa.js` is served empty. The app's own staging and update messages reach the
  extension's worker, which ignores them; its fetches of `release/*` get 404. Updates come from the extension.
- **No `blob:` or `data:` scripts or workers, no inline handlers, no `eval`** (extension CSP cannot be relaxed).
  tesseract.js starts its worker from a blob URL and uses absolute `/ocr/` paths, so **OCR will not work**. Any other
  library that does the same will fail.
- **COOP/COEP** come from the manifest keys and the served headers; whether the page is `crossOriginIsolated`, and
  whether WebGPU works there, is untested (the boot page prints the isolation state).
- **Models and peers** still need the network. "pocagi.com is down" works; "no network" works only for what needs no
  download.
- **No automatic fallback.** Opening pocagi.com while it is down shows the browser's error; open the copy from the
  popup. Redirecting would need `webNavigation`.
- **Firefox: not available.** Its background is an event page with no `fetch` handler, and extension pages cannot run
  code from storage. Firefox gets the pin and the check only.
- **Safari: not available.** Turned off at build time (`__OFFLINE_COPY__`): untested there. Safari gets the pin and the
  check only.

The running app is in the extension's origin, so it can use the extension's APIs (storage, alarms, pocagi.com fetch).
The pins are package files and cannot be changed from there, but a build signed with a stolen release key could hide
warnings.

## Store policy risk

Running code from extension storage is very likely to be judged **remotely hosted code** by the Chrome Web Store and
Edge Add-ons, even though it is signature-checked (C6 section 8.4). The alternative C6 recommends is to bundle the
shell in the package at each release. Decide before any submission. Sideloaded ("load unpacked") use is unaffected.

## Safari (lane R6-safari)

`node extension/build.mjs` also writes `dist/safari/` (MV3 service worker, Safari 17+, no COOP/COEP keys, offline copy
off). The Xcode wrapper in `safari/pocagi verify/` was made by `safari-web-extension-converter`. Its extension target
**references** `dist/safari/` rather than holding a copy, so build the extension first and the app always bundles the
current pins.

```
node extension/build.mjs
cd "extension/safari/pocagi verify"
xcodebuild -project "pocagi verify.xcodeproj" -scheme "pocagi verify (macOS)" build \
  CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual DEVELOPMENT_TEAM=      # local, ad-hoc signed
```

- Bundle ids: `com.pocagi.verify`, with the extension at `com.pocagi.verify.Extension`. Version 0.1.0, like the manifest.
- Deployment targets: macOS 12 and iOS 17 (the manifest asks for Safari 17).
- The native handler answers nothing and logs nothing. The extension asks for no `nativeMessaging`; Safari can't reach a
  standalone binary anyway (C6 9.4).
- **Trying it locally:** launch the app once, so macOS registers the extension. Then, in Safari, open Settings,
  Advanced, and tick "Show features for web developers". Under Develop, choose "Allow Unsigned Extensions" (this asks
  for your password, and Safari turns it off again at the next restart). Finally, turn on "pocagi verify" in Settings,
  Extensions, and allow it on pocagi.com.
- **Signing and the App Store:** this needs the Apple Developer account (C6 section 12). Nothing is submitted. The
  container app is currently a page explaining the extension. App Review rejects "wrapper" apps (C6 8.4), so the app
  needs a real feature, such as showing the last check result, before it is submitted.
