# Testing the extension in real browsers (Mac only)

Do **not** run a browser on `main`: its GPU is faulty and crashes the PC. `npm test` there covers the logic with fakes
(`test/extension_*.test.js`). Everything below is **not yet run**.

## Throwaway release and server

The extension only talks to `https://pocagi.com/`, so map that name to a local HTTPS server. Keys here are generated
per run; `build.mjs` refuses the fixture ones. From the repo root:

```bash
export T=$(mktemp -d)
cat > "$T/make.mjs" <<'JS'
import fs from "node:fs";
import path from "node:path";
const repo = process.cwd();
const { fresh, release } = await import(path.join(repo, "test/extension_helpers.mjs"));
const { keysJson } = await import(path.join(repo, "test/fixtures/release_build/keys.mjs"));
const T = process.env.T, keys = await fresh();
fs.writeFileSync(`${T}/keys.json`, keysJson(keys.release, keys.rotation));
const rel = await release(keys, { ts: Date.now() / 1000, files: {
  "app.js": "addEventListener('DOMContentLoaded', () => document.body.append('booted, isolated=' + crossOriginIsolated))",
} });
for (const [p, b] of rel.served) {
  fs.mkdirSync(path.dirname(`${T}/site/${p}`), { recursive: true });
  fs.writeFileSync(`${T}/site/${p}`, b);
}
JS
node "$T/make.mjs"
node extension/build.mjs --keys "$T/keys.json" --out "$T/dist"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=pocagi.com -addext subjectAltName=DNS:pocagi.com \
  -keyout "$T/key.pem" -out "$T/cert.pem"
cat > "$T/serve.mjs" <<'JS'
import fs from "node:fs";
import https from "node:https";
const T = process.env.T;
https.createServer({ key: fs.readFileSync(`${T}/key.pem`), cert: fs.readFileSync(`${T}/cert.pem`) }, (q, s) => {
  const p = `${T}/site${new URL(q.url, "https://pocagi.com").pathname}`;
  if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) return s.writeHead(404).end();
  s.writeHead(200, { "content-type": p.endsWith(".js") ? "application/javascript" : "application/octet-stream" });
  fs.createReadStream(p).pipe(s);
}).listen(8443);
JS
node "$T/serve.mjs" &
```

Chrome flags for both kinds of run:
`--host-resolver-rules="MAP pocagi.com 127.0.0.1:8443" --ignore-certificate-errors`, always with a new profile.

## Manual, Chrome and Edge

Start with the flags above and `--user-data-dir="$T/profile"`, then `chrome://extensions`, Developer mode, "Load
unpacked" `$T/dist/chrome` (Edge: `edge://extensions`, `$T/dist/edge`; recent branded Chrome ignores
`--load-extension`).

1. Popup, "Check now": status ok, pinned key ids, build `20261223120000`, no badge.
2. `echo "//x" >> "$T/site/sw.js"`, check: red `!` and a warning. Restore the file, check: cleared.
3. Tick "Keep a verified offline copy": build and size appear, no error.
4. **First thing to establish:** stop the server, "Open offline copy". The page must load from
   `chrome-extension://…/app/index.html` and print `booted, isolated=true`. A `ERR_FILE_NOT_FOUND` means the browser does
   not pass extension page requests to the worker, and the offline boot design does not work there.
5. Stop the worker on `chrome://serviceworker-internals`, reload the app page: it still loads.
6. DevTools console: no CSP errors.

## Scripted, branded Chrome (Mac, 2026-12-24)

`extension/test-chrome-cdp.cjs` runs steps 1-6 above in an installed Chrome without Playwright's bundled browser:
it starts Chrome with `--remote-debugging-port` and `--enable-unsafe-extension-debugging`, loads `$T/dist/chrome` with
CDP `Extensions.loadUnpacked`, serves `$T/site` itself (so step 4 can stop it), and writes `$T/result-<TAG>.json`.

```bash
T=$T TAG=chrome DIST=chrome BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  NODE_PATH=$HOME/pocagi-wt/.pw/node_modules node extension/test-chrome-cdp.cjs
```

Result on Chrome 159 stable and Canary: all six pass (offline boot from the extension worker with the server down,
`isolated=true`, survives a stopped worker, no CSP errors). Edge Dev has no `Extensions.loadUnpacked`; load it by hand.

## Manual, Firefox

`about:debugging`, This Firefox, Load Temporary Add-on, `$T/dist/firefox/manifest.json`. Map the host with
`network.dns.forceResolve` = `127.0.0.1`, serve on port 443, and accept the certificate by visiting the site once.
Expect checks and warnings to work, and no offline opt-in. Also confirm the host permission state and the popup button.

## Playwright (Chromium)

```js
// Save as $T/ext.spec.cjs. @playwright/test is not a repo dependency; see test/e2e/run.sh for PW_PREFIX. Run with:
//   PW=${PW_PREFIX:-$PWD/../.pw}/node_modules; NODE_PATH=$PW node $PW/@playwright/test/cli.js test --config "$T/pw.config.cjs"
// where $T/pw.config.cjs is: module.exports = { testDir: __dirname };
const { test, expect, chromium } = require("@playwright/test");
const T = process.env.T;
test("check and offline boot", async () => {
  const ctx = await chromium.launchPersistentContext(`${T}/pw-profile`, {
    channel: "chromium", // extensions need the full build, not the headless shell
    args: [`--disable-extensions-except=${T}/dist/chrome`, `--load-extension=${T}/dist/chrome`,
      "--host-resolver-rules=MAP pocagi.com 127.0.0.1:8443", "--ignore-certificate-errors"],
  });
  const worker = ctx.serviceWorkers()[0] ?? (await ctx.waitForEvent("serviceworker"));
  const id = new URL(worker.url()).host;
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${id}/popup.html`);
  await page.click("#check");
  await expect(page.locator("#state")).toContainText("matches the signed release");
  await page.check("#keep");
  await expect(page.locator("#offline")).toContainText("build 20261223120000");
  await page.goto(`chrome-extension://${id}/app/index.html`);
  await expect(page.locator("body")).toContainText("booted, isolated=true");
  await ctx.close();
});
```

## The real shell

On the Mac, `bash build.sh`, run `release_manifest.mjs build` (it records `sw.sha256`), then sign and publish it with
throwaway keys (`release_manifest.mjs sign --seed-env`), serve that directory as above and boot it from the extension. Record: does
the egui app start, is the page isolated, does WebGPU load a model, which features fail (OCR is expected to), and how
long the first download takes without the worker being stopped.
