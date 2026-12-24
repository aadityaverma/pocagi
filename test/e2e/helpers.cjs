// Shared by the e2e specs.
const crypto = require("node:crypto");

/**
 * One signalling room per test run (set once in playwright.config.cjs and inherited by the
 * workers), passed to every page as `room=`. The app joins `pocagi-swarm-v1/<room>` instead of
 * the public `swarm` room, so a run never meets real users or another run on the Nostr /
 * tracker / MQTT / Helia signalling backends. Never use the default room from a test.
 */
const ROOM = process.env.E2E_ROOM || (process.env.E2E_ROOM = "e2e-" + crypto.randomBytes(6).toString("hex"));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));


// ---------------------------------------------------------------------------------------------
// Driving the chat app (an egui canvas) in a browser. egui draws everything to a canvas, so the
// tests click controls by name (UI and press() below, from the list a test-hooks build publishes)
// and read state from the JS bridges instead of pixels:
//   - `pocagiDocs.list()` for the files and their stages;
//   - a wrapper installed before the app starts records every `resolve` / `run` / `search` the
//     chat makes (window.__docsLog), i.e. what the app really asked and got back;
//   - the app's own autosave (localStorage "app", every 30 s) for the rendered transcript.
// ---------------------------------------------------------------------------------------------
const fs = require("node:fs");
const path = require("node:path");

const PORT = process.env.E2E_PORT || 8787;
// E2E_LIVE=https://pocagi.com runs the specs against the deployed site instead of the local server (each browser
// context still has its own storage; every URL keeps this run's private `room=`). Specs that stub the network or
// need build-time test hooks (POCAGI_TEST_HOOKS) do not apply there.
const LIVE = (process.env.E2E_LIVE || "").replace(/\/$/, "");
const origin = (name) => (LIVE ? LIVE : `http://${name}.pocagi.com.localhost:${PORT}`);
const FX = path.join(__dirname, "..", "fixtures", "docs");
const VIEWPORT = { width: 1200, height: 800 };
// The controls the specs click, by role and by a piece of their label. A test-hooks build publishes where every control
// is (app/src/test_controls.rs), so a moved row does not matter. `at` is the old fixed position (viewport 1200x800),
// used only for a build that publishes nothing: the deployed site (E2E_LIVE) or a build without POCAGI_TEST_HOOKS=1.
// `nth` picks among several matches, top to bottom (-1: the lowest).
const UI = {
  addFiles: { role: "button", label: "Add files", at: [944, 58] },
  removeFile: { role: "button", label: "Remove", at: [997, 265] }, // the only file, a csv
  yesRemove: { role: "button", label: "Yes, remove", at: [1098, 265] },
  newChat: { role: "button", label: "New chat", at: [575, 115] },
  composer: { role: "text", label: "press Send", at: [400, 216] },
  askSwarm: { role: "checkbox", label: "Ask the swarm", at: [15, 271] }, // empty transcript, under "Voice input"
  askDocs: { role: "checkbox", label: "use peers' documents", at: [269, 271] }, // shown once "Ask the swarm" is ticked
  tabChat: { role: "button", label: "LLM Chat", at: [250, 13] },
  tabSwarm: { role: "button", label: "Swarm", at: [328, 13] },
  loadModel: { role: "button", label: "Load model", at: [321, 76] },
  // swarm_extra c: tab A holds a saved conversation with a poll, tab B an empty one
  pollAskSwarm: { role: "checkbox", label: "Ask the swarm", at: [15, 346] },
  pollShare: { role: "button", label: "Share poll", at: [75, 247] },
  pollVotePizza: { role: "button", label: "pizza", at: [45, 319] }, // the shared copy; the reply's own poll has radio buttons
  pollVoteSushi: { role: "button", label: "sushi", at: [45, 265] },
};

/** What a test-hooks build says is on screen, or null when the build publishes nothing. */
const controls = (page) => page.evaluate(() => (globalThis.__pocagiControls ? JSON.parse(globalThis.__pocagiControls) : null));

/** The matches for a UI entry, top to bottom then left to right, leaving out what is off screen. Controls named exactly
 *  that win over ones that only contain it ("New chat" is also part of a menu button "💬 New chat"). */
function findControls(all, { role, label }) {
  const hits = all
    .filter((c) => c.role === role && c.label.includes(label))
    .filter(({ rect: [x0, y0, x1, y1] }) => x1 > x0 && y1 > y0 && (x0 + x1) / 2 < VIEWPORT.width && (y0 + y1) / 2 < VIEWPORT.height && x0 >= 0 && y0 >= 0)
    .sort((p, q) => p.rect[1] - q.rect[1] || p.rect[0] - q.rect[0]);
  const exact = hits.filter((c) => c.label === label);
  return exact.length ? exact : hits;
}

let saidFixed = false;
/** Wait until the control is there, enabled and not moving, and return it with its centre. A build that publishes
 *  nothing gives the fixed position. */
async function locate(page, ui, timeout = 15_000) {
  const end = Date.now() + timeout;
  let last = "";
  let all;
  for (;;) {
    all = await controls(page);
    if (!all) {
      if (!saidFixed) console.log("[e2e] this build publishes no control list (no test hooks): clicking fixed positions");
      saidFixed = true;
      return { at: ui.at, fixed: true };
    }
    const hits = findControls(all, ui);
    const hit = ui.nth === undefined ? (hits.length === 1 ? hits[0] : undefined) : hits.at(ui.nth);
    const now = hit && !hit.disabled ? JSON.stringify(hit.rect) : "";
    if (now && now === last) {
      const [x0, y0, x1, y1] = hit.rect;
      return { ...hit, at: [(x0 + x1) / 2, (y0 + y1) / 2] };
    }
    last = now;
    if (Date.now() > end) {
      const what = hit ? "is disabled or keeps moving" : `matches ${hits.length} controls`;
      const seen = all.filter((c) => c.role === ui.role).map((c) => c.label);
      throw new Error(`the ${ui.role} "${ui.label}" ${what}; on screen: ${JSON.stringify(seen)}`);
    }
    await sleep(150);
  }
}

/** Click a UI entry; returns what was clicked. */
async function press(t, ui) {
  const c = await locate(t.page, ui);
  await t.click(...c.at);
  return c;
}

/** The chat draws its "Voice input" row, which moves everything below it, only when the browser has speech
 *  recognition. Pin it to present (an inert stand-in), so the fixed positions above hold in every browser. */
const PIN_SPEECH = () => {
  class SpeechRecognitionStub extends EventTarget { start() {} stop() {} abort() {} }
  for (const k of ["SpeechRecognition", "webkitSpeechRecognition"]) Object.defineProperty(window, k, { value: SpeechRecognitionStub, configurable: true, writable: true });
};

const INIT = () => {
  window.__docsLog = [];
  const wrap = () => {
    const d = globalThis.pocagiDocs;
    if (!d || d.__wrapped) return;
    d.__wrapped = true;
    for (const k of ["resolve", "run", "search", "audit"]) {
      const orig = d[k].bind(d);
      d[k] = async (arg) => {
        const t0 = performance.now();
        const res = await orig(arg);
        window.__docsLog.push({ k, arg: k === "audit" ? arg : JSON.parse(arg), res: JSON.parse(res), ms: Math.round(performance.now() - t0) });
        return res;
      };
    }
  };
  wrap();
  const iv = setInterval(() => { wrap(); if (globalThis.pocagiDocs?.__wrapped) clearInterval(iv); }, 5);
};

class DocsPage {
  static async open(browser, { host = "docs", params = {}, seed, context, hash } = {}) {
    const ctx = context || (await browser.newContext({ viewport: VIEWPORT }));
    const page = await ctx.newPage();
    const dp = new DocsPage(ctx, page);
    page.on("console", (m) => dp.console.push(m.text()));
    page.on("pageerror", (e) => dp.errors.push(e.message));
    page.on("websocket", (ws) => dp.sockets.push(ws.url()));
    await page.addInitScript(PIN_SPEECH);
    await page.addInitScript(INIT);
    if (seed) await page.addInitScript((s) => { if (!sessionStorage.getItem("__seeded")) { localStorage.setItem("app", s); sessionStorage.setItem("__seeded", "1"); } }, seed);
    // The landing is the default first screen; the chat specs open the LLM Chat tab by hash
    // (a hash, not `anchor=`, which would pin the tab on every frame).
    dp.url = `${origin(host)}/?${new URLSearchParams({ test: "1", room: ROOM, ...params })}${hash === undefined ? "#llmchat" : hash}`;
    await page.goto(dp.url);
    await dp.waitConsole(/App started/, 60_000);
    await page.waitForFunction(() => typeof globalThis.pocagiDocs?.list === "function", null, { polling: 250 });
    await sleep(1500); // first frames
    return dp;
  }
  constructor(context, page) {
    this.context = context;
    this.page = page;
    this.console = [];
    this.errors = [];
    this.sockets = []; // every WebSocket this page opened
  }
  press(ui) { return press(this, ui); }
  /** Tick "Ask the swarm" and make sure the click landed: joining opens the hub socket (/swarm) at once. */
  async tickAskSwarm(ui = UI.askSwarm) {
    const hub = () => this.sockets.filter((u) => new URL(u).pathname === "/swarm").length;
    const before = hub();
    const { at } = await this.press(ui);
    const end = Date.now() + 5_000;
    while (hub() === before) {
      if (Date.now() > end) throw new Error(`missed Ask the swarm: no /swarm socket opened after the click at ${at}`);
      await sleep(100);
    }
  }
  /** Reload and wait until the app has started again. The console record is cleared first: it still holds the first
   *  load's "App started", and the docs bridge (plain JS) is ready long before the wasm app on a slow (live) load. */
  async reload(timeout = 90_000) {
    this.console.length = 0;
    await this.page.reload();
    await this.waitConsole(/App started/, timeout);
    await this.page.waitForFunction(() => typeof globalThis.pocagiDocs?.list === "function", null, { polling: 250 });
    await sleep(1500); // first frames
  }
  async waitConsole(re, timeout = 30_000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (this.console.some((l) => re.test(l))) return;
      await sleep(100);
    }
    throw new Error(`console never matched ${re}; last: ${this.console.slice(-5).join(" | ")}`);
  }
  async list() { return JSON.parse(await this.page.evaluate(() => pocagiDocs.list())); }
  /** Wait until `n` files are listed and every one is ready (an `error` stage fails fast). */
  async waitReady(n, timeout = 120_000) {
    const end = Date.now() + timeout;
    let l = [];
    while (Date.now() < end) {
      l = await this.list();
      const bad = l.find((f) => f.stage === "error");
      if (bad) throw new Error(`${bad.name} failed: ${JSON.stringify(bad.issueList ?? bad.detail)}`);
      if (l.length >= n && l.every((f) => f.stage === "ready")) return l;
      await sleep(200);
    }
    throw new Error(`files not ready: ${JSON.stringify(l.map((f) => [f.name, f.stage, f.detail]))}`);
  }
  async click(x, y) {
    await this.page.mouse.move(x, y);
    await sleep(120);
    await this.page.mouse.click(x, y);
    await sleep(150);
  }
  /** Through the real file picker: click "Add files..." and answer the chooser. */
  async pick(files) {
    const [fc] = await Promise.all([this.page.waitForEvent("filechooser"), this.press(UI.addFiles)]);
    await fc.setFiles(files.map(fileArg));
  }
  /** A synthetic drag-and-drop of files onto the canvas (egui reads `dataTransfer.files`). */
  async drop(files) {
    const payload = files.map(fileArg).map((f) => ({ name: f.name, b64: Buffer.from(f.buffer).toString("base64") }));
    await this.page.evaluate((fs_) => {
      const dt = new DataTransfer();
      for (const f of fs_) dt.items.add(new File([Uint8Array.from(atob(f.b64), (c) => c.charCodeAt(0))], f.name));
      const canvas = document.querySelector("canvas");
      const r = canvas.getBoundingClientRect();
      const opts = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 300, clientY: r.top + 300 };
      canvas.dispatchEvent(new DragEvent("dragenter", opts));
      canvas.dispatchEvent(new DragEvent("dragover", opts));
      canvas.dispatchEvent(new DragEvent("drop", opts));
    }, payload);
  }
  /** Start a fresh chat so the composer is at its fixed position, type, and press Enter. */
  async ask(text, { fresh = true } = {}) {
    if (fresh) await this.press(UI.newChat);
    await this.press(UI.composer);
    await this.page.keyboard.type(text, { delay: 5 });
    await sleep(150);
    await this.page.keyboard.press("Enter");
  }
  async log() { return this.page.evaluate(() => window.__docsLog); }
  /** Questions answered after `mark` log entries: wait for a `run` (data/cell/what-if) or `search` (documents). */
  async waitAnswer(mark, timeout = 30_000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const l = (await this.log()).slice(mark);
      const run = l.find((e) => e.k === "run");
      if (run) { await sleep(800); return { resolve: l.find((e) => e.k === "resolve"), run: (await this.log()).slice(mark).find((e) => e.k === "run"), all: (await this.log()).slice(mark) }; }
      const res = l.find((e) => e.k === "resolve");
      const search = l.filter((e) => e.k === "search").pop();
      if (res && search && res.res.route === "doc") { await sleep(1200); return { resolve: res, search, all: (await this.log()).slice(mark) }; }
      await sleep(150);
    }
    throw new Error("no answer; log: " + JSON.stringify((await this.log()).slice(mark)).slice(0, 800));
  }
  async shot(testInfo, name) {
    const body = await this.page.screenshot();
    await testInfo.attach(name, { body, contentType: "image/png" });
  }
  /** The app's autosaved state (written every 30 s): the rendered transcript as RON text. */
  async savedState(re, timeout = 40_000) {
    const end = Date.now() + timeout;
    let v = "";
    while (Date.now() < end) {
      v = (await this.page.evaluate(() => localStorage.getItem("app"))) || "";
      if (re.test(v)) return v;
      await sleep(1000);
    }
    throw new Error(`autosave never matched ${re}; has ${v.length} chars`);
  }
  async close() { await this.context.close().catch(() => {}); }
}

// ---------------------------------------------------------------------------------------------
// A swarm page (anchor=swarm, test=1): state is read from the `#snap=<json>` hash the app writes.
// Each peer is its own origin (<name>.pocagi.com.localhost) in its own context, so it gets its own
// sessionStorage peer id. Every URL carries this run's `room=`.
// ---------------------------------------------------------------------------------------------
function swarmQuery(params) {
  return "?" + new URLSearchParams({ anchor: "swarm", test: "1", room: ROOM, ...params }).toString();
}

class SwarmPeer {
  constructor(name, page, params) {
    this.name = name;
    this.page = page;
    this.params = params;
    this.console = [];
  }
  static async open(browser, name, params = {}, { action = "connect", route, chatFirst = false } = {}) {
    const context = await browser.newContext({ viewport: VIEWPORT });
    if (route) await route(context);
    const page = await context.newPage();
    await page.addInitScript(PIN_SPEECH);
    const peer = new SwarmPeer(name, page, params);
    peer.context = context;
    page.on("console", (m) => peer.console.push(m.text()));
    // chatFirst: no `anchor=` (that pins the Swarm tab); open the chat, visit Swarm once so the session connects.
    const q = swarmQuery({ ...params, action });
    await page.goto(`${origin(name)}/${chatFirst ? q.replace("anchor=swarm&", "") + "#llmchat" : q}`);
    if (chatFirst) { await sleep(4000); await peer.press(UI.tabSwarm); }
    await peer.waitSnap((s) => s.has_agent, 60_000);
    peer.id = await page.evaluate(() => sessionStorage.getItem("pocagi.swarm.peer_id"));
    return peer;
  }
  async snap() {
    return this.page.evaluate(() => {
      const h = location.hash;
      if (!h.startsWith("#snap=")) return null;
      const raw = h.slice(6);
      try { return JSON.parse(raw); } catch { /* maybe encoded */ }
      try { return JSON.parse(decodeURIComponent(raw)); } catch { return null; }
    });
  }
  async waitSnap(pred, timeout = 30_000, what = "condition") {
    const end = Date.now() + timeout;
    let last = null;
    while (Date.now() < end) {
      last = await this.snap();
      if (last && pred(last)) return last;
      await sleep(250);
    }
    throw new Error(`${this.name}: timeout waiting for ${what}; last snap: ${JSON.stringify(last)?.slice(0, 1500)}`);
  }
  press(ui) { return press(this, ui); }
  async click(x, y) {
    await this.page.mouse.move(x, y);
    await sleep(120);
    await this.page.mouse.click(x, y);
    await sleep(150);
  }
  async waitConsole(re, timeout = 30_000) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      if (this.console.some((l) => re.test(l))) return;
      await sleep(250);
    }
    throw new Error(`${this.name}: console never matched ${re}; last: ${this.console.slice(-6).join(" | ")}`);
  }
  /** Submit through the URL (the app reads `action=submit&text=` in test mode). */
  async submit(text) {
    await this.page.evaluate((q) => history.replaceState(null, "", q + location.hash), swarmQuery({ ...this.params, action: "submit", text }));
  }
  async close() { await this.context.close().catch(() => {}); }
}

function fileArg(f) {
  if (typeof f === "string") return { name: path.basename(f), mimeType: "application/octet-stream", buffer: fs.readFileSync(f) };
  return { mimeType: "application/octet-stream", ...f };
}

const fx = (...p) => path.join(FX, ...p);

module.exports = { ROOM, sleep, PORT, FX, fx, DocsPage, SwarmPeer, swarmQuery, UI, findControls, locate, VIEWPORT, origin, LIVE };
