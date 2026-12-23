// Privacy meter: counts bytes that leave (and enter) this page, per category, so the UI
// can show "Sent from your files: 0 B" and mean it. Loaded FIRST in index.html, before any
// bridge, so every later fetch/WebSocket/RTCDataChannel goes through the wrappers.
//
// Categories: model (weight downloads), app (same-origin assets), peers (WebSocket /
// WebRTC / WebTransport swarm + relay traffic), files (bytes from the user's documents;
// only ever incremented by mark(), see below), hosting (chunk bytes served to other visitors
// under "Help host pocagi"; incremented by mark() in src/release/peer.js, and a view like
// `files`: those bytes also appear under `peers`), other (cross-origin, not a model host).
//
// Rules for every wrapper: pass through exactly (same return value, errors, `this`);
// counting is best-effort and its failures are swallowed.
//
// `files` is not taint tracking. Code paths that send document-derived bytes must call
//   globalThis.pocagiMeter.mark("files", byteLength)
// Required call sites (owned by other lanes):
//   - src/docs/peer.js: the output of answerPeer(...) just before it is sent to the peer
//   - the upcoming src/share publish path, for the encrypted/plain share artifact
// Those bytes also appear under `peers` (or app/other) when they cross a wire; `files` is
// a "how much of that came from your documents" view, not an extra transfer.

export const CATEGORIES = ["model", "app", "peers", "files", "hosting", "other"];

const MODEL_HOST = /(^|\.)(huggingface\.co|hf\.co|hf-mirror\.com)$|(^|\.)mlc\.ai$/i;
const MODEL_PATH = /\.(safetensors|gguf|onnx|onnx_data)(\?|$)|params_shard_\d+|ndarray-cache|\/resolve\/[^/]+\/|mlc-chat-config\.json|-webgpu\.wasm(\?|$)/i;

export function classifyUrl(url, pageHref) {
  try {
    const u = new URL(String(url), pageHref || "http://localhost/");
    const page = new URL(pageHref || "http://localhost/");
    if (MODEL_HOST.test(u.hostname)) return "model";
    if (/(^|\.)raw\.githubusercontent\.com$/i.test(u.hostname) && /mlc-ai|binary-mlc/i.test(u.pathname)) return "model";
    if (u.origin === page.origin) return MODEL_PATH.test(u.pathname + u.search) ? "model" : "app";
    return MODEL_PATH.test(u.pathname) ? "model" : "other";
  } catch (_) {
    return "other";
  }
}

const enc = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;

// Best-effort byte size of anything send()/fetch bodies accept. Unknown (streams) -> 0.
export function byteSize(d) {
  try {
    if (d == null) return 0;
    if (typeof d === "string") return enc ? enc.encode(d).length : d.length;
    if (typeof d.byteLength === "number") return d.byteLength; // ArrayBuffer, views
    if (typeof d.size === "number") return d.size; // Blob/File
    if (typeof URLSearchParams !== "undefined" && d instanceof URLSearchParams) return byteSize(d.toString());
    if (typeof FormData !== "undefined" && d instanceof FormData) {
      let n = 0;
      for (const [k, v] of d.entries()) n += byteSize(k) + byteSize(v);
      return n;
    }
  } catch (_) { /* ignore */ }
  return 0;
}

export function install(scope) {
  if (scope.pocagiMeter) return scope.pocagiMeter;

  const counts = {};
  for (const c of CATEGORIES) counts[c] = { sent: 0, received: 0 };
  const subs = new Set();
  let pending = false;
  const href = () => (scope.location && scope.location.href) || "http://localhost/";

  const notify = () => {
    if (pending || subs.size === 0) return;
    pending = true;
    const run = () => {
      pending = false;
      const snap = meter.snapshot();
      for (const fn of [...subs]) { try { fn(snap); } catch (_) { /* subscriber bug */ } }
    };
    try { (scope.queueMicrotask || queueMicrotask)(run); } catch (_) { pending = false; }
  };
  const add = (cat, dir, n) => {
    try {
      if (!counts[cat] || !(n > 0) || !Number.isFinite(n)) return;
      counts[cat][dir] += n;
      notify();
    } catch (_) { /* never break the page */ }
  };
  const safe = (fn) => { try { fn(); } catch (_) { /* swallow */ } };

  const meter = {
    snapshot() {
      const o = {};
      for (const c of CATEGORIES) o[c] = { sent: counts[c].sent, received: counts[c].received };
      return o;
    },
    subscribe(fn) { subs.add(fn); return () => subs.delete(fn); },
    reset() { for (const c of CATEGORIES) { counts[c].sent = 0; counts[c].received = 0; } notify(); },
    mark(cat, n) { add(cat, "sent", Number(n)); },
    // Traffic made where the fetch wrapper cannot see it (a worker): {sent, received} bytes.
    record(cat, b) { if (b) { add(cat, "sent", Number(b.sent)); add(cat, "received", Number(b.received)); } },
  };

  // ---- fetch
  if (typeof scope.fetch === "function") {
    const orig = scope.fetch;
    scope.fetch = function (input, init) {
      let cat = "other";
      safe(() => {
        const url = typeof input === "string" ? input : input && input.url !== undefined ? input.url : String(input);
        cat = classifyUrl(url, href());
        let n = byteSize(init && init.body);
        if (!n && init == null && input && typeof input === "object" && input.headers && typeof input.headers.get === "function") {
          n = Number(input.headers.get("content-length")) || 0;
        }
        add(cat, "sent", n);
      });
      const p = orig.apply(this, arguments);
      try {
        if (p && typeof p.then === "function") {
          p.then((res) => safe(() => {
            const len = Number(res.headers && res.headers.get("content-length"));
            if (len > 0) add(cat, "received", len);
            else if (cat !== "model" && res.body && typeof res.clone === "function") {
              // unknown length: count from a clone (skipped for huge model downloads)
              const r = res.clone().body.getReader();
              const pump = () => r.read().then(({ done, value }) => {
                if (done) return;
                add(cat, "received", byteSize(value));
                return pump();
              });
              pump().catch(() => {});
            }
          }), () => {});
        }
      } catch (_) { /* ignore */ }
      return p;
    };
  }

  // ---- XMLHttpRequest
  const XP = scope.XMLHttpRequest && scope.XMLHttpRequest.prototype;
  if (XP && typeof XP.open === "function" && typeof XP.send === "function") {
    const open = XP.open, send = XP.send;
    const urls = new WeakMap();
    XP.open = function (method, url) {
      safe(() => urls.set(this, url));
      return open.apply(this, arguments);
    };
    XP.send = function (body) {
      safe(() => {
        const cat = classifyUrl(urls.get(this) || "", href());
        add(cat, "sent", byteSize(body));
        if (typeof this.addEventListener === "function") {
          this.addEventListener("loadend", (ev) => safe(() => add(cat, "received", ev && ev.loaded)));
        }
      });
      return send.apply(this, arguments);
    };
  }

  // ---- WebSocket
  const sendWrap = (proto, cat) => {
    if (!proto || typeof proto.send !== "function") return;
    const orig = proto.send;
    proto.send = function (data) {
      safe(() => add(cat, "sent", byteSize(data)));
      return orig.apply(this, arguments);
    };
  };
  const seen = new WeakSet();
  const countMessages = (obj, cat) => safe(() => {
    if (!obj || seen.has(obj) || typeof obj.addEventListener !== "function") return;
    seen.add(obj);
    obj.addEventListener("message", (e) => safe(() => add(cat, "received", byteSize(e && e.data))));
  });
  if (typeof scope.WebSocket === "function") {
    sendWrap(scope.WebSocket.prototype, "peers");
    scope.WebSocket = new Proxy(scope.WebSocket, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget === scope.WebSocket ? target : newTarget);
        countMessages(ws, "peers");
        return ws;
      },
    });
  }

  // ---- WebRTC data channels
  if (scope.RTCDataChannel) sendWrap(scope.RTCDataChannel.prototype, "peers");
  if (typeof scope.RTCPeerConnection === "function") {
    const P = scope.RTCPeerConnection.prototype;
    if (typeof P.createDataChannel === "function") {
      const cdc = P.createDataChannel;
      P.createDataChannel = function () {
        const ch = cdc.apply(this, arguments);
        countMessages(ch, "peers");
        return ch;
      };
    }
    scope.RTCPeerConnection = new Proxy(scope.RTCPeerConnection, {
      construct(target, args, newTarget) {
        const pc = Reflect.construct(target, args, newTarget === scope.RTCPeerConnection ? target : newTarget);
        safe(() => pc.addEventListener("datachannel", (e) => countMessages(e && e.channel, "peers")));
        return pc;
      },
    });
  }

  // ---- sendBeacon
  const nav = scope.navigator;
  if (nav && typeof nav.sendBeacon === "function") {
    const orig = nav.sendBeacon;
    nav.sendBeacon = function (url, data) {
      safe(() => add(classifyUrl(url, href()), "sent", byteSize(data)));
      return orig.apply(this, arguments);
    };
  }

  // ---- WebTransport (sent bytes only; received not counted)
  if (typeof scope.WebTransport === "function") {
    const wrapWritable = (ws) => safe(() => {
      if (!ws || typeof ws.getWriter !== "function") return;
      const gw = ws.getWriter;
      ws.getWriter = function () {
        const w = gw.apply(this, arguments);
        safe(() => {
          const wr = w.write;
          w.write = function (chunk) { safe(() => add("peers", "sent", byteSize(chunk))); return wr.apply(this, arguments); };
        });
        return w;
      };
    });
    scope.WebTransport = new Proxy(scope.WebTransport, {
      construct(target, args, newTarget) {
        const wt = Reflect.construct(target, args, newTarget === scope.WebTransport ? target : newTarget);
        safe(() => {
          if (wt.datagrams) wrapWritable(wt.datagrams.writable);
          for (const m of ["createUnidirectionalStream", "createBidirectionalStream"]) {
            if (typeof wt[m] !== "function") continue;
            const orig = wt[m];
            wt[m] = function () {
              const p = orig.apply(this, arguments);
              return p && p.then ? p.then((s) => { wrapWritable(s && (s.writable || s)); return s; }) : p;
            };
          }
        });
        return wt;
      },
    });
  }

  scope.pocagiMeter = meter;
  return meter;
}

// In a page: install immediately. (Tests import `install` and pass fakes.)
if (typeof document !== "undefined" && typeof globalThis.window !== "undefined" && !globalThis.__POCAGI_NO_METER) {
  try { install(globalThis); } catch (_) { /* never break the page */ }
}
