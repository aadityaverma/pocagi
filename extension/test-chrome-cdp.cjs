// Drives branded Chrome: loads the unpacked extension over CDP, runs TESTING.md Chrome steps 1-6.
const { chromium } = require("playwright-core");
const fs = require("fs"), https = require("https"), { spawn } = require("child_process");
const T = process.env.T, BIN = process.env.BIN, PORT = 9333;
const out = {}; const log = (k, v) => { out[k] = v; console.error(k, JSON.stringify(v)); };
let server;
function serve() {
  server = https.createServer({ key: fs.readFileSync(`${T}/key.pem`), cert: fs.readFileSync(`${T}/cert.pem`) }, (q, s) => {
    const p = `${T}/site${new URL(q.url, "https://pocagi.com").pathname}`;
    if (!fs.existsSync(p) || fs.statSync(p).isDirectory()) return s.writeHead(404).end();
    s.writeHead(200, { "content-type": p.endsWith(".js") ? "application/javascript" : "application/octet-stream" });
    fs.createReadStream(p).pipe(s);
  }).listen(8443);
}
const stop = () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  serve();
  const chrome = spawn(BIN, [`--user-data-dir=${T}/profile-${process.env.TAG}`, `--remote-debugging-port=${PORT}`,
    "--enable-unsafe-extension-debugging", "--no-first-run", "--no-default-browser-check",
    "--host-resolver-rules=MAP pocagi.com 127.0.0.1:8443", "--ignore-certificate-errors", "about:blank"], { stdio: "ignore" });
  let browser;
  for (let i = 0; i < 60 && !browser; i++) { try { browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`); } catch { await sleep(500); } }
  try {
    const cdp = await browser.newBrowserCDPSession();
    const { id } = await cdp.send("Extensions.loadUnpacked", { path: `${T}/dist/${process.env.DIST}` });
    log("extension_id", id);
    const ctx = browser.contexts()[0];
    const csp = [];
    const all = []; const watch = (pg) => { pg.on("console", (m) => { all.push(m.type()+": "+m.text().slice(0,200)); if (/Content.Security.Policy|CSP/i.test(m.text())) csp.push(m.text()); }); pg.on("pageerror", (e) => all.push("pageerror: "+e.message)); pg.on("requestfailed", (r) => all.push("failed: "+r.url().slice(-60)+" "+(r.failure()||{}).errorText)); pg.on("response", (r) => all.push("resp "+r.status()+" "+r.url().slice(-60)+" sw="+r.fromServiceWorker())); };
    const popup = await ctx.newPage(); watch(popup);
    const P = `chrome-extension://${id}/popup.html`;
    await popup.goto(P);
    const badge = async () => { const w = ctx.serviceWorkers().find((w) => w.url().includes(id)); return w ? w.evaluate(() => chrome.action.getBadgeText({})) : "(no worker)"; };
    const check = async () => { await popup.click("#check"); await sleep(2500); return { state: await popup.locator("#state").innerText(), badge: await badge() }; };
    log("1_check", await check());
    const swp = `${T}/site/sw.js`, orig = fs.readFileSync(swp);
    fs.appendFileSync(swp, "//x\n"); log("2_tampered", await check());
    fs.writeFileSync(swp, orig); log("2_restored", await check());
    await popup.check("#keep"); await sleep(8000);
    log("3_offline", await popup.locator("#offline").innerText());
    await stop(); log("4_server", "stopped");
    const app = await ctx.newPage(); watch(app);
    const resp = await app.goto(`chrome-extension://${id}/app/index.html`).catch((e) => ({ err: e.message }));
    await sleep(3000);
    log("4_boot", { url: app.url(), err: resp && resp.err, body: (await app.locator("body").innerText().catch((e) => "ERR " + e.message)).slice(0, 120) });
    const pc = await app.context().newCDPSession(app);
    const sw = await cdp.send("Target.getTargets"); 
    const ext = sw.targetInfos.filter((t) => t.type === "service_worker" && t.url.includes(id));
    for (const t of ext) await cdp.send("Target.closeTarget", { targetId: t.targetId }).catch(() => {});
    log("4_html", (await app.content()).slice(0,600)); log("4_isolated", await app.evaluate(() => crossOriginIsolated).catch(e=>String(e))); log("4_events", all.slice(-25));
    log("5_workers_stopped", ext.length);
    await sleep(1500); await app.reload().catch(() => {}); await sleep(3000);
    log("5_reload", (await app.locator("body").innerText().catch((e) => "ERR " + e.message)).slice(0, 120));
    log("6_csp_errors", csp);
  } catch (e) { log("error", String(e.stack || e).slice(0, 600)); }
  finally { await browser?.close().catch(() => {}); chrome.kill(); server.listening && server.close(); fs.writeFileSync(`${T}/result-${process.env.TAG}.json`, JSON.stringify(out, null, 1)); process.exit(0); }
})();
