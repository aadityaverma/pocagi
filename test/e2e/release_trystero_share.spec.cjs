// Two browser tabs share a signed release over WebRTC data channel 2 ("bundle", specs/R0-release-v1.md 9) after meeting
// through Trystero, the default signalling path (src/signal_trystero.js `attachBundle`).
//
//   A  a seeder: origin serves release N, its service worker holds N committed, seeding opted in (D2).
//   B  a visitor on N-1, peer fetch opted in, whose origin is then switched off (every connection dies).
//
// The two "tabs" are two browser contexts on two origins: tabs of one origin would share the Cache API, so B would
// already hold what A holds. Nothing is faked between the service worker and the data channel: the page runs the real
// signal_trystero.js bundle, bootRelease() (update.js + peer.js) and hosting_settings.js.
//
// Signalling is local: every WebSocket of both contexts is answered inside this process (Playwright routeWebSocket).
// The default Nostr relay URLs reach a small relay stub below; torrent and MQTT sockets are closed. ICE uses host
// candidates only (no STUN).
//
// Needs `npm run build:signal` first. Never run it on the Linux PC (GPU crashes); see test/e2e/RELEASE-E2E.md.
const { test, expect } = require("@playwright/test");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pathToFileURL } = require("node:url");
const { ROOT, makeFixtures } = require("./release/builds.cjs");
const { startOrigin } = require("./release/origin.cjs");
const { DiskPeer } = require("./release/peers.cjs");

const HELPERS = path.join(__dirname, "release", "page_helpers.js");
const SIGNAL = path.join(ROOT, "web_demo", "signal_trystero.js");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Both tabs are on this machine: offer real host addresses, not mDNS names. (Replaces the config's launchOptions.)
test.use({
  launchOptions: {
    args: [
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
      "--disable-features=WebRtcHideLocalIpsWithMdns",
    ],
  },
});

let fx;
let origin;
let counter = 0;
const contexts = [];

/** Adds to each generated build what a real one ships: the signalling bundle and the release page code, both signed. */
function addAppFiles(dir, { stamp, keys }) {
  fs.copyFileSync(SIGNAL, path.join(dir, "signal_trystero.js"));
  const pins = JSON.parse(fs.readFileSync(keys.file, "utf8")).keys;
  const r = spawnSync(
    path.join(ROOT, "node_modules", ".bin", "esbuild"),
    ["--bundle", "--format=iife", "--log-level=error", `--define:__PINNED_KEYS__=${JSON.stringify(pins)}`, `--outfile=${path.join(dir, "release_boot.js")}`],
    {
      cwd: ROOT,
      encoding: "utf8",
      input: 'import { bootRelease } from "./src/release/update.js";\nimport "./src/release/hosting_settings.js";\nbootRelease();\n',
    },
  );
  if (r.status !== 0) throw new Error(`esbuild release_boot.js failed: ${r.stderr}`);
  fs.appendFileSync(path.join(dir, "index.html"), `<script src="./release_boot.js?v=${stamp}"></script>\n`);
}

test.beforeAll(async () => {
  test.setTimeout(180_000);
  if (!fs.existsSync(SIGNAL)) throw new Error(`${SIGNAL} is missing: run \`npm run build:signal\` first`);
  fx = await makeFixtures({ realRoot: null, extra: addAppFiles });
  origin = await startOrigin();
});
test.afterAll(async () => {
  await origin?.close();
  fx?.cleanup();
});
test.afterEach(async () => {
  while (contexts.length) await contexts.pop().close().catch(() => {});
});

// ---- the local Nostr relay -------------------------------------------------------------------------------------
/** One relay per test, shared by both contexts. Trystero's events are ephemeral, so nothing is stored. */
function localSignalling() {
  const subs = new Map(); // socket -> Map(subId -> filters)
  const seen = { published: 0, delivered: 0 };
  const matches = (f, ev) => (!f.kinds || f.kinds.includes(ev.kind)) && (!f["#x"] || ev.tags.some((t) => t[0] === "x" && f["#x"].includes(t[1])));
  const relay = (ws) => {
    subs.set(ws, new Map());
    ws.onClose(() => subs.delete(ws));
    ws.onMessage((raw) => {
      const [type, a, ...rest] = JSON.parse(String(raw));
      if (type === "REQ") {
        subs.get(ws)?.set(a, rest);
        ws.send(JSON.stringify(["EOSE", a]));
      } else if (type === "CLOSE") {
        subs.get(ws)?.delete(a);
      } else if (type === "EVENT") {
        seen.published++;
        ws.send(JSON.stringify(["OK", a.id, true, ""]));
        for (const [to, mine] of subs) {
          for (const [id, filters] of mine) {
            if (!filters.some((f) => matches(f, a))) continue;
            seen.delivered++;
            to.send(JSON.stringify(["EVENT", id, a]));
          }
        }
      }
    });
  };
  return {
    seen,
    async attach(context) {
      const { DEFAULT_URLS } = await import(pathToFileURL(path.join(ROOT, "src", "signal_trystero.js")).href);
      const nostr = new Set(DEFAULT_URLS.nostr.map((u) => new URL(u).host));
      // Every WebSocket, so none leaves the machine. No connectToServer(): the stub is the server.
      await context.routeWebSocket(/.*/, (ws) => (nostr.has(new URL(ws.url()).host) ? relay(ws) : ws.close()));
    },
  };
}

// ---- page side -------------------------------------------------------------------------------------------------
/**
 * Runs before the app: counts what this tab sends on the bundle channel and, when `window.__tamper` holds the first
 * bytes of a chunk (base64), flips one byte of the frame that starts that chunk (a hostile seeder on the wire).
 */
function wireTap() {
  window.__wire = { binaryFrames: 0, tampered: 0 };
  const send = RTCDataChannel.prototype.send;
  RTCDataChannel.prototype.send = function (data) {
    if (this.label !== "bundle" || typeof data === "string") return send.call(this, data);
    window.__wire.binaryFrames++;
    if (window.__tamper) {
      const u8 = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice() : new Uint8Array(data.slice(0));
      const want = Uint8Array.from(atob(window.__tamper), (c) => c.charCodeAt(0));
      if (want.every((b, i) => u8[8 + i] === b)) { // 8: [u32 id][u32 seq]
        u8[8] ^= 0xff;
        window.__wire.tampered++;
        return send.call(this, u8);
      }
    }
    return send.call(this, data);
  };
}

const booted = (page) => page.waitForFunction(() => !!navigator.serviceWorker.controller && window.pocagiRelease?.poll != null, null, { timeout: 30_000 });
const status = (t) => t.page.evaluate(() => __rel.sw({ t: "status" }));

async function openTab(browser, signalling, label, build) {
  const host = `share-${label}-${++counter}`;
  origin.serve(host, build.siteDir);
  const context = await browser.newContext();
  contexts.push(context);
  await signalling.attach(context);
  await context.addInitScript({ path: HELPERS });
  await context.addInitScript(wireTap);
  const page = await context.newPage();
  const t = { host, context, page, errors: [], console: [] };
  page.on("pageerror", (e) => t.errors.push(e.message));
  page.on("console", (m) => t.console.push(m.text()));
  await page.goto(`${origin.url(host)}/`);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30_000 });
  await page.reload(); // the app now boots under its worker, which also caches the shell for offline use
  await booted(page);
  expect((await status(t)).installedBuild).toBe(build.stamp);
  // load the signalling bundle while the origin is still up; it starts later
  await page.evaluate(async () => { window.__signalMod = await import("/signal_trystero.js"); });
  return t;
}

/** Join the room through the default backend list. The hello signature is a stand-in for the egui identity. */
const startSignal = (t, me, room) => t.page.evaluate(([pid, roomId]) => {
  const m = window.__signalMod;
  window.__signal = m.startSignal({
    me: pid,
    roomId,
    backends: m.parseSignalParam("auto"),
    signLink: (binding) => JSON.stringify({ pid, binding }),
    verifyLink: (proof) => JSON.parse(proof),
    trysteroConfig: { rtcConfig: { iceServers: [] } },
  });
}, [me, room]);

/** A (seeding on or off) holds release N = n2 committed; B runs n1, then loses its origin. They are not linked yet. */
async function scenario(browser, { seeding, consent }) {
  const signalling = localSignalling();
  const a = await openTab(browser, signalling, "a", fx.n2);
  const seed = await a.page.evaluate((m) => __rel.seedFromOrigin(m), fx.n2.manifest);
  expect(seed.mismatched).toEqual([]);
  expect(await a.page.evaluate((m) => __rel.sw({ t: "stage-begin", manifest: m }), fx.n2.manifest)).toMatchObject({ ok: true });
  expect(await a.page.evaluate(([b, h]) => __rel.sw({ t: "stage-commit", build: b, manifestHash: h, source: "origin" }), [fx.n2.stamp, fx.n2.hash])).toMatchObject({ ok: true });
  await a.page.evaluate(() => pocagiRelease.refresh());
  if (seeding) await a.page.evaluate(() => pocagiHosting.set({ enabled: true }));
  expect(await a.page.evaluate(() => pocagiBundle.caps.enabled)).toBe(seeding);

  const b = await openTab(browser, signalling, "b", fx.n1);
  if (consent) await b.page.evaluate(() => localStorage.setItem("pocagi.peerFetch.v1", "1"));
  await b.page.evaluate(() => {
    window.__up = [];
    const u = window.pocagiRelease;
    const prev = u.onEvent;
    u.onEvent = (e) => { window.__up.push(e); prev(e); };
  });
  origin.setDown(b.host, true); // no chunk, manifest or anything else comes from B's origin from here on
  b.downAt = origin.hits(b.host).length;

  const room = `e2e-${crypto.randomBytes(6).toString("hex")}`;
  // Linking starts the transfer by itself, and B may refuse a bad chunk and drop A (closing the link) before both tabs
  // have been checked. So record in each page that the bundle link opened, instead of expecting it to be open still.
  const recordLinks = (t) => t.page.evaluate(() => {
    window.__linked = [];
    const add = pocagiBundle.addPeer;
    pocagiBundle.addPeer = function (id, ch) {
      const up = () => window.__linked.push(id.split(":")[0]);
      if (ch.readyState === "open") up();
      else ch.addEventListener("open", up, { once: true });
      return add.call(this, id, ch);
    };
  });
  const link = async () => {
    for (const t of [a, b]) await recordLinks(t);
    await startSignal(a, "tab-a", room);
    await startSignal(b, "tab-b", room);
    for (const t of [a, b]) {
      await t.page.waitForFunction(() => window.__signal.peers().length === 1 && window.__linked.length > 0, null, { timeout: 60_000 });
      expect(await t.page.evaluate(() => window.__linked)).toEqual(["nostr"]);
    }
    expect(signalling.seen.delivered, "the tabs met through the local relay").toBeGreaterThan(0);
  };
  return { a, b, link };
}

const served = (t) => t.page.evaluate(() => ({ chunksAndManifests: pocagiBundle.stats.served, frames: window.__wire.binaryFrames }));
const nothingStaged = async (b) => {
  expect((await status(b)).committed).toEqual([]);
  expect((await status(b)).installedBuild).toBe(fx.n1.stamp);
};
/** Release N is announced, signed, and B tries to get it: the result of the real update flow. */
async function announceToB(b) {
  const cli = await import(pathToFileURL(path.join(ROOT, "scripts", "release_manifest.mjs")).href);
  const keys = JSON.parse(fs.readFileSync(fx.keys.good.file, "utf8"));
  const msg = await cli.signAnnouncement(fx.n2.manifest, fx.keys.good.release.seed, keys);
  return b.page.evaluate((m) => pocagiRelease.onAnnouncement(m), msg);
}
/** The load failed cleanly: B still boots its own build from storage, with no page errors. */
async function stillBootsOld(b) {
  await nothingStaged(b);
  await b.page.reload();
  expect(await b.page.evaluate(() => __rel.documentBuild())).toBe(fx.n1.stamp);
  expect(b.errors).toEqual([]);
}
/** A chunk of release N that B does not already have. */
const victimChunk = () => fx.n2.manifest.files.find((f) => f.path === "payload.json").chunks[0];
const chunkHits = (b) => origin.hits(b.host).filter((h) => h.path.startsWith("/release/chunk/"));

// ---- cases -----------------------------------------------------------------------------------------------------
test("B gets release N from A over channel 2, verifies it and boots it with its origin down", async ({ browser }) => {
  test.setTimeout(180_000);
  const { a, b, link } = await scenario(browser, { seeding: true, consent: true });
  await link();

  // nothing else is asked of B: A's `have` starts the update
  await b.page.waitForFunction(() => window.pocagiRelease.staged !== null, null, { timeout: 60_000 }).catch(async (e) => {
    const why = await b.page.evaluate(() => ({ events: window.__up, peers: [...pocagiBundle.peers.values()].map((l) => [...l.builds]) }));
    throw new Error(`${e.message}\nB: ${JSON.stringify(why)}`);
  });
  const got = await b.page.evaluate(() => ({ staged: pocagiRelease.staged, stats: pocagiRelease.stats }));
  expect(got.staged).toMatchObject({ build: fx.n2.stamp, manifestHash: fx.n2.hash, source: "peers" });
  expect(got.stats).toMatchObject({ fromOrigin: 0, badChunks: 0 });
  const distinct = new Set(fx.n2.manifest.files.flatMap((f) => f.chunks)).size;
  expect(got.stats.fromPeers, "every chunk").toBe(distinct);
  expect((await served(a)).chunksAndManifests).toBe(distinct + 1);
  expect((await served(a)).frames).toBeGreaterThanOrEqual(distinct);
  expect((await status(b)).committed).toEqual([{ build: fx.n2.stamp, manifestHash: fx.n2.hash }]); // the worker re-verified
  expect(chunkHits(b)).toEqual([]);

  await a.context.close(); // no peer left either
  await Promise.all([b.page.waitForEvent("load"), b.page.evaluate(() => { pocagiRelease.switchAndReload(); })]);
  await booted(b.page);
  expect(await b.page.evaluate(() => __rel.documentBuild())).toBe(fx.n2.stamp);
  expect(await b.page.locator("#build").textContent()).toBe(fx.n2.stamp);
  expect((await status(b)).installedBuild).toBe(fx.n2.stamp);
  expect(b.errors).toEqual([]);
});

test("with B's consent off there is no peer fetch and the load fails cleanly", async ({ browser }) => {
  test.setTimeout(180_000);
  const { a, b, link } = await scenario(browser, { seeding: true, consent: false });
  await link();
  await b.page.evaluate(() => pocagiBundle.sync()); // ask again, in case the first `have` came before B had the channel
  // the offer reached B, so what follows is a refusal and not a missing link
  await b.page.waitForFunction((n) => [...pocagiBundle.peers.values()].some((l) => l.builds.has(n)), fx.n2.stamp, { timeout: 30_000 });
  const r = await announceToB(b);
  expect(r.ok, JSON.stringify(r)).toBe(false);
  expect(r.reason).toMatch(/origin-unreachable|http-502/);
  expect(await served(a)).toEqual({ chunksAndManifests: 0, frames: 0 });
  await stillBootsOld(b);
});

test("with A's seeding off nothing is served", async ({ browser }) => {
  test.setTimeout(180_000);
  const { a, b, link } = await scenario(browser, { seeding: false, consent: true });
  await link();
  // B asks directly, by hash, for things A does hold
  expect(await b.page.evaluate((h) => pocagiBundle.getChunk(h), victimChunk())).toBeNull();
  expect(await b.page.evaluate((h) => pocagiBundle.getManifest(h), fx.n2.hash)).toBeNull();
  expect(b.console.filter((l) => /^Bundle: .* did not deliver .*: none$/.test(l)).length, "A answered `none`").toBe(2);
  const r = await announceToB(b);
  expect(r.ok, JSON.stringify(r)).toBe(false);
  expect(await served(a)).toEqual({ chunksAndManifests: 0, frames: 0 });
  await stillBootsOld(b);
});

test("a chunk tampered in A's storage is not served and never reaches B", async ({ browser }) => {
  test.setTimeout(180_000);
  const { a, b, link } = await scenario(browser, { seeding: true, consent: true });
  const victim = victimChunk();
  await a.page.evaluate(async (h) => {
    const bytes = Uint8Array.from(atob(await __rel.getChunk(h)), (c) => c.charCodeAt(0));
    bytes[0] ^= 0xff;
    let s = "";
    for (const x of bytes) s += String.fromCharCode(x);
    await __rel.putChunk(h, btoa(s));
  }, victim);
  await link();
  await b.page.waitForFunction(() => window.__up.some((e) => e.t === "refused"), null, { timeout: 60_000 });
  expect(await b.page.evaluate(() => window.__up.find((e) => e.t === "refused"))).toMatchObject({ reason: "chunk-unavailable", detail: victim });
  expect(await b.page.evaluate((h) => __rel.getChunk(h), victim)).toBeNull();
  await stillBootsOld(b);
});

test("a chunk tampered by A on the wire is refused by B", async ({ browser }) => {
  test.setTimeout(180_000);
  const { a, b, link } = await scenario(browser, { seeding: true, consent: true });
  const victim = victimChunk();
  const prefix = new DiskPeer(fx.n2).chunks.get(victim).subarray(0, 64).toString("base64");
  await a.page.evaluate((p) => { window.__tamper = p; }, prefix);
  await link();
  await b.page.waitForFunction(() => window.__up.some((e) => e.t === "refused"), null, { timeout: 60_000 });
  expect(await a.page.evaluate(() => window.__wire.tampered), "A sent the bad bytes").toBe(1);
  expect(await b.page.evaluate(() => ({ ...pocagiBundle.stats }))).toMatchObject({ rejected: 1, violations: 1 });
  expect(await b.page.evaluate(() => pocagiBundle.peers.size), "B dropped A's link").toBe(0);
  expect(await b.page.evaluate((h) => __rel.getChunk(h), victim), "the bad bytes were not written").toBeNull();
  await stillBootsOld(b);
});
