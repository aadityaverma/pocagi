// Page bridge for benchmarking circles: installs `globalThis.pocagiCircles` (spec S1). The protocol is src/docs/circle.js;
// this file only wires it to the page:
//   transport   sealed envelopes travel as text `[[circle]]{...}` over two carriers, both of which only ever see sealed envelopes
//               (circle.js seals every message to its recipient, so a hub, relay or signalling server learns nothing readable):
//                 1. the swarm hub: our own WebSocket to the same `/swarm` pub/sub endpoint the swarm uses (`hub=` overrides it),
//                    opened only once a circle exists or is being joined. The hub fans text out and interprets nothing; the
//                    swarm agent ignores frames that are not envelopes;
//                 2. the WebRTC mesh, when the app runs on that rung: we wrap `pocagiSignal.start` so inbound circle text is
//                    taken here (everything else still reaches the app) and send through `pocagiSignal.last` when it has peers.
//               Duplicates from both carriers are harmless: every handler is idempotent.
//   local value the member's own number comes from the docs worker (`pocagiDocs.circleValue`), under the worker's policy.
//   UI          Rust calls `call(json)` synchronously: {op:"state"} returns the cached view, {op:"cmd", ...} starts a command
//               whose outcome shows up in `view.last`. Tests use `run(cmd)` (a promise).
//
// Invite links: `?circle=<invite>`. The page reads the invite and removes it from the address bar at once; the page host's server
// still sees it in the first request (the egui router owns the #fragment). An invite alone cannot join: the owner approves each request.
//
// Loaded as a classic script after webllm_bridge.js (which defines pocagiSignal) and before the wasm app starts.
import { createCircles, PRESETS, WARNING } from "./docs/circle.js";

export const PREFIX = "[[circle]]";
const STORE_KEY = "pocagi.circles.v1";
const MAP_KEY = "pocagi.circles.map.v1";

function memoryStore() {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)) };
}

/** The swarm hub as a dumb pipe: reconnects, queues a few frames while connecting. Opened lazily by `ensure()`. */
function hubCarrier(scope, onText) {
  let ws = null, wanted = false, timer = null;
  const queue = [];
  const url = () => {
    try {
      const loc = scope.location;
      const p = new URLSearchParams(loc.search).get("hub");
      if (p) return p;
      return `${loc.protocol === "https:" ? "wss" : "ws"}://${loc.host}/swarm`;
    } catch { return null; }
  };
  const open = () => {
    const u = url();
    if (!wanted || ws || !u || typeof scope.WebSocket !== "function") return;
    try {
      ws = new scope.WebSocket(u);
      ws.onopen = () => { for (const t of queue.splice(0)) ws.send(t); };
      ws.onmessage = (ev) => { if (typeof ev.data === "string" && ev.data.startsWith(PREFIX)) onText(ev.data); };
      const gone = () => { ws = null; if (wanted) { clearTimeout(timer); timer = setTimeout(open, 3000); timer.unref?.(); } };
      ws.onclose = gone;
      ws.onerror = () => { try { ws.close(); } catch { /* closing anyway */ } };
    } catch { ws = null; }
  };
  return {
    ensure() { wanted = true; open(); },
    isOpen: () => !!ws && ws.readyState === 1,
    send(text) {
      if (!wanted) { wanted = true; open(); }
      if (ws && ws.readyState === 1) ws.send(text);
      else { queue.push(text); while (queue.length > 50) queue.shift(); }
    },
  };
}

export function createBridge(scope, { storage, tickMs = 1000 } = {}) {
  const ls = storage || (() => { try { return scope.localStorage || memoryStore(); } catch { return memoryStore(); } })();
  const readJson = (k, d) => { try { return JSON.parse(ls.getItem(k)) ?? d; } catch { return d; } };
  const mapping = readJson(MAP_KEY, {}); // circle id -> question id -> my column name
  let view = { connected: false, peers: 0, me: "", circles: [], files: [], mapping, presets: PRESETS, warning: WARNING, last: null, pendingInvite: null };
  let json = JSON.stringify(view);
  let files = [];

  const handle = () => scope.pocagiSignal?.last;
  const hub = hubCarrier(scope, (text) => api.onMessage("hub", text));
  const transport = {
    send: (_toKey, env) => {
      const text = PREFIX + JSON.stringify(env);
      const h = handle();
      let meshed = false;
      try { meshed = !!h && h.status().peers > 0 && h.broadcast(text) > 0; } catch { meshed = false; }
      if (!meshed) hub.send(text);
    },
  };

  const docs = () => scope.pocagiDocs;
  const engine = createCircles({
    store: {
      get: async (k) => { try { const v = ls.getItem(STORE_KEY + ":" + k); return v ? JSON.parse(v) : undefined; } catch { return undefined; } },
      put: async (k, v) => { try { ls.setItem(STORE_KEY + ":" + k, JSON.stringify(v)); } catch { /* best effort */ } },
    },
    send: (toKey, env) => transport.send(toKey, env),
    localValue: async (q, { circle }) => {
      const d = docs();
      if (!d?.circleValue) return { answered: false };
      const column = mapping[circle]?.[q.id] || q.column;
      return JSON.parse(await d.circleValue({ column, stat: q.stat, ...(q.filter ? { filter: q.filter } : {}) }));
    },
    onChange: () => void refresh(),
  });

  async function refreshFiles() {
    try {
      const d = docs();
      if (!d?.list) return;
      files = JSON.parse(await d.list()).filter((f) => f.workbook).map((f) => ({ id: f.id, name: f.name, columns: f.workbook.columns || [], shared: !!f.flags?.shareAnswers, allowed: f.flags?.columns || [] }));
    } catch { /* the docs worker may not be up yet */ }
  }

  async function refresh() {
    try {
      const snap = await engine.snapshot();
      const st = handle()?.status?.();
      view = { ...view, connected: hub.isOpen() || (st?.peers ?? 0) > 0, peers: st?.peers ?? 0, me: snap.key, circles: snap.circles, files, mapping };
      json = JSON.stringify(view);
    } catch { /* keep the last view */ }
  }

  const done = (ok, message, extra = {}) => { view = { ...view, last: { ok, message, at: Date.now(), ...extra } }; return view.last; };

  const commands = {
    async create(c) { hub.ensure();
      const id = await engine.createCircle({ name: c.name, label: c.label, questions: (c.questions || []).map((q) => ({ ...q })) }); return { id }; },
    async invite(c) {
      const inv = await engine.invite(c.circle);
      const loc = scope.location;
      let link = inv;
      if (loc) { const u = new URL(loc.href); u.hash = ""; u.searchParams.set("circle", inv); link = u.toString(); }
      return { invite: inv, link };
    },
    async join(c) { hub.ensure(); const id = await engine.joinCircle(c.invite, c.label); view = { ...view, pendingInvite: null }; return { id }; },
    async approve(c) { await engine.approve(c.circle, c.key); return {}; },
    async reject(c) { await engine.reject(c.circle, c.key); return {}; },
    async remove(c) { await engine.removeMember(c.circle, c.key); return {}; },
    async leave(c) { await engine.leave(c.circle); return {}; },
    async start(c) { const r = await engine.startRound(c.circle, c.q); if (!r.ok) throw new Error(r.reason); return { round: r.round }; },
    async map(c) { (mapping[c.circle] ||= {})[c.q] = String(c.column || "").slice(0, 80); ls.setItem(MAP_KEY, JSON.stringify(mapping)); return {}; },
    async allow_column(c) { // explicit user action: put one column on a file's allowlist and switch "answer peers" on for it
      const d = docs();
      const f = files.find((x) => x.id === c.file);
      if (!d || !f) throw new Error("That file is not available.");
      await d.setFlags(f.id, JSON.stringify({ shareAnswers: true, columns: [...new Set([...f.allowed, String(c.column)])] }));
      await refreshFiles();
      return {};
    },
    async dismiss_invite() { view = { ...view, pendingInvite: null }; return {}; },
    async refresh_files() { await refreshFiles(); return {}; },
  };

  async function run(cmd) {
    const fn = commands[cmd?.op];
    if (!fn) return done(false, "Unknown command.");
    try { const out = await fn(cmd); await refresh(); return done(true, "ok", out); } catch (e) { await refresh(); return done(false, String(e?.message || e)); } finally { json = JSON.stringify(view); }
  }

  const api = {
    PREFIX,
    run,
    /** For Rust: {op:"state"} -> view JSON; {op:"cmd", ...} -> "{}" now, outcome in view.last. */
    call(text) {
      let c;
      try { c = JSON.parse(text); } catch { return JSON.stringify({ error: "bad json" }); }
      if (c.op === "state") return json;
      if (c.op === "cmd") { run(c.cmd || c).then(() => { json = JSON.stringify(view); }); return "{}"; }
      return JSON.stringify({ error: "unknown op" });
    },
    state: () => view,
    /** Inbound text from the mesh. Returns true when it was a circle message (consumed). */
    onMessage(_pid, text) {
      if (typeof text !== "string" || !text.startsWith(PREFIX)) return false;
      if (text.length < 4_000_000) engine.receive(text.slice(PREFIX.length));
      return true;
    },
    engine,
    /** Wrap `pocagiSignal.start` so inbound circle text never reaches the swarm agent. Idempotent. */
    hook(s = scope) {
      const sig = s.pocagiSignal;
      if (!sig || sig.__circlesHooked) return !!sig;
      const start = sig.start.bind(sig);
      sig.start = (opts) => {
        const orig = opts?.onMessage;
        if (opts) opts.onMessage = (pid, text) => (api.onMessage(pid, text) ? undefined : orig?.(pid, text));
        return start(opts);
      };
      sig.__circlesHooked = true;
      return true;
    },
    start() {
      engine.init().then(async () => { if ((await engine.snapshot()).circles.length) hub.ensure(); }).then(refresh);
      refreshFiles().then(refresh);
      let n = 0;
      const t = setInterval(() => { engine.tick().then(() => (++n % 3 === 0 ? refreshFiles() : undefined)).then(refresh); }, tickMs);
      t.unref?.();
      try {
        const inv = new URLSearchParams(scope.location?.search || "").get("circle");
        if (inv && /^pc1\.[0-9a-f]{32}\.[0-9a-f]{64}\.[0-9a-f]{64}$/.test(inv)) { view = { ...view, pendingInvite: inv }; json = JSON.stringify(view); }
        // the invite must not linger in the address bar, history or a later shared URL (W4 M5). The first request to the page
        // host still carried it (the egui router owns the #fragment, so it cannot move there): see the header of circle.js.
        if (inv && scope.history?.replaceState) { const u = new URL(scope.location.href); u.searchParams.delete("circle"); scope.history.replaceState(scope.history.state ?? null, "", u.pathname + u.search + u.hash); }
      } catch { /* no location */ }
    },
  };
  return api;
}

export function install(scope) {
  if (scope.pocagiCircles) return scope.pocagiCircles;
  const b = createBridge(scope);
  scope.pocagiCircles = b;
  b.hook();
  b.start();
  return b;
}

if (typeof document !== "undefined" && typeof globalThis.window !== "undefined" && !globalThis.__POCAGI_NO_CIRCLES) {
  try { install(globalThis); } catch { /* never break the page */ }
}
