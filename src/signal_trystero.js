// Decentralised signalling for the egui WebRTC mesh (transport C), backlog 1.11 / 2.10.
//
// WebRTC needs a signalling channel to negotiate. Instead of one server we run
// several public ones at once, through Trystero (https://github.com/dmotz/trystero):
//
//   1. nostr    -- public Nostr relays            (primary)
//   2. torrent  -- WebTorrent WebSocket trackers
//   3. mqtt     -- public MQTT-over-WebSocket brokers
//   4. relay    -- our own libp2p relay (`pocagi-relay`, floodsub topic
//                  `pocagi-swarm`); an extra path only, it dies with the VPS.
//   5. helia    -- gossipsub topic `pocagi/signal/<room>` on an in-browser Helia
//                  node; same signed setup messages as `relay`; opt-in only.
//
// The order is both the start order and the *preference* order for sending: a
// peer reachable over several backends gets exactly one logical identity (its
// swarm peer id), and traffic goes over the best open link.
//
// SECURITY MODEL (read this before changing anything)
// - Trystero owns the RTCPeerConnections of the first three backends and
//   exchanges SDP inside its own (unsigned, only room-password-encrypted)
//   messages; we cannot put our signature on that SDP. So instead we
//   authenticate the *established link* with channel binding. After Trystero
//   opens a connection we exchange a hello signed with the swarm ed25519
//   identity over
//       backend | room | from | to | local DTLS fingerprint | remote DTLS fingerprint
//   where `from`/`to` are the two Trystero peer ids and the fingerprints are
//   read from the live RTCPeerConnection. A relay or signalling MITM that
//   rewrote the SDP necessarily changed a fingerprint, so the signature on one
//   leg cannot be replayed on the other, and a forger without the private key
//   cannot produce a hello at all. Until the hello verifies, the link carries
//   nothing: every other message from it is dropped and counted.
//   Trystero peer id -> swarm peer id mapping is exactly "the pid whose key
//   signed the verified hello for this link" (pid = first 8 bytes of
//   SHA-256(pubkey), checked inside the injected verifier).
// - The `relay` and `helia` backends negotiate WebRTC itself, so there every setup message
//   (offer/answer/ice/presence) is individually signed and checked for
//   sender, recipient, freshness and signature before it is acted on.
// - Envelope-level signatures (egui `swarm::identity::wire`) still protect the
//   payload end to end; link authentication is about *who we are connected to*.
//
// Pure of browser globals except where injected, so it unit-tests under node.

export const BACKEND_ORDER = ["nostr", "torrent", "mqtt", "relay"];
// `helia` (gossipsub over an in-browser IPFS node) is the fifth backup. It is heavy
// (its own ~1.2 MB bundle), so `auto` does NOT include it: name it in `signal=`, or
// share_model=1 (the page boots Helia anyway) appends it.
export const ALL_BACKENDS = [...BACKEND_ORDER, "helia"];
export const APP_ID = "pocagi-swarm-v1";
export const ROOM_ID = "swarm";

/**
 * Test hook: `?room=<name>` puts this page in its own signalling room (Nostr topic,
 * tracker infohash, MQTT topic, Helia gossipsub topic), so e2e runs never meet real
 * users or each other in the public room. Letters, digits, `-` and `_`, 1..64 chars;
 * anything else is ignored and the default room is used.
 */
export function roomFromSearch(search) {
  const v = new URLSearchParams(search ?? "").get("room");
  return v && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null;
}
export const SIG_TAG = "pocagi_sig";

// Chosen after probing each from a plain client; Trystero's own default lists
// are 30+ relays of which many are dead or rate-limited.
export const DEFAULT_URLS = {
  nostr: ["wss://nos.lol", "wss://relay.primal.net", "wss://relay.nostr.net"],
  torrent: [
    "wss://tracker.openwebtorrent.com",
    "wss://tracker.webtorrent.dev",
    "wss://tracker.files.fm:7073/announce",
  ],
  mqtt: [
    "wss://broker.hivemq.com:8884/mqtt",
    "wss://broker.emqx.io:8084/mqtt",
    "wss://test.mosquitto.org:8081/mqtt",
  ],
};

export const STUN = [{ urls: "stun:stun.l.google.com:19302" }];
const SIG_MAX_AGE_MS = 120_000;
const RELAY_PRESENCE_MS = 5_000;
const RELAY_LINK_TIMEOUT_MS = 20_000;
const HELLO_RETRY_MS = 2_000;
const HELLO_TRIES = 8;

// ---------- selection ----------

/**
 * `signal=` query value -> ordered backend list.
 * `auto`/empty/unknown -> every backend in default order. `nostr`, `torrent`,
 * `mqtt`, `relay`, `helia` -> just that one. A comma list keeps the caller's order.
 */
export function parseSignalParam(value) {
  const raw = String(value ?? "").trim().toLowerCase();
  if (!raw || raw === "auto") return [...BACKEND_ORDER];
  const picked = [];
  for (const tok of raw.split(/[\s,+]+/)) {
    if (ALL_BACKENDS.includes(tok) && !picked.includes(tok)) picked.push(tok);
  }
  return picked.length ? picked : [...BACKEND_ORDER];
}

// ---------- link binding ----------

export function fingerprintOf(sdp) {
  const m = /a=fingerprint:(\S+)\s+([0-9A-Fa-f:]+)/.exec(sdp || "");
  return m ? `${m[1].toLowerCase()} ${m[2].toUpperCase()}` : "";
}

/** Local/remote DTLS fingerprints of a live connection; null if unreadable. */
export function connectionFingerprints(conn) {
  if (!conn) return null;
  const l = fingerprintOf((conn.currentLocalDescription || conn.localDescription)?.sdp);
  const r = fingerprintOf((conn.currentRemoteDescription || conn.remoteDescription)?.sdp);
  return { l, r };
}

export function linkBinding({ backend, room, from, to, lfp, rfp }) {
  return ["pocagi.link.v1", backend, room, from, to, lfp, rfp].join("|");
}

// `room` is part of the signed binding for any room but the default public one: relay and
// gossipsub carry every room's setup frames on one medium, so without it a peer in room X could
// be linked to a peer in room Y (a team room's wrong-secret outsider would meet its members).
// The default room keeps the original binding, so older peers still interoperate there.
export function setupBinding({ t, from, to, ts, body, room }) {
  const parts = ["pocagi.sig.v1", t, from, to, ts, body];
  if (room && room !== ROOM_ID) parts.push(room);
  return parts.join("|");
}

// ---------- the mesh ----------

class ModelShim {
  // A RTCDataChannel look-alike (the subset src/model_share.js uses) over
  // whichever link to the peer is best right now.
  constructor(mesh, pid) {
    this.mesh = mesh;
    this.pid = pid;
    this.readyState = "open";
    this.binaryType = "arraybuffer";
    this.bufferedAmount = 0;
    this.bufferedAmountLowThreshold = 0;
    this.onmessage = null;
    this.onopen = null;
    this.onclose = null;
    this.onbufferedamountlow = null;
  }
  send(data) {
    if (this.readyState !== "open") throw new Error("channel closed");
    const link = this.mesh.bestLink(this.pid, (l) => l.sendModel);
    if (!link) throw new Error("no link");
    const size = typeof data === "string" ? data.length : data.byteLength ?? 0;
    this.bufferedAmount += size;
    Promise.resolve(link.sendModel(data))
      .catch(() => {})
      .finally(() => {
        this.bufferedAmount = Math.max(0, this.bufferedAmount - size);
        if (this.bufferedAmount <= this.bufferedAmountLowThreshold) this.onbufferedamountlow?.();
      });
  }
  close() {
    this.readyState = "closed";
  }
  _gone() {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
  }
}

class Mesh {
  constructor(opts) {
    this.me = opts.me;
    this.room = opts.roomId ?? roomFromSearch(globalThis.location?.search) ?? ROOM_ID;
    this.opts = opts;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.order = opts.backends;
    this.peers = new Map(); // pid -> { links:Set, shim }
    this.backends = new Map(); // name -> { state, error, links }
    this.timers = new Set();
    this.closers = [];
    this.closed = false;
    this.stats = { droppedUnauth: 0, rejectedHello: 0, rejectedSetup: 0, links: 0 };
    for (const b of this.order) this.backends.set(b, { state: "joining", error: null, links: 0 });
  }

  rank(link) {
    const i = this.order.indexOf(link.backend);
    return i < 0 ? 99 : i;
  }

  /** Best open authenticated link to `pid` (backend order), optionally filtered. */
  bestLink(pid, pred = () => true) {
    const entry = this.peers.get(pid);
    if (!entry) return null;
    let best = null;
    for (const l of entry.links) if (l.isOpen() && pred(l) && (!best || this.rank(l) < this.rank(best))) best = l;
    return best;
  }

  setBackend(name, patch) {
    const b = this.backends.get(name);
    if (b) Object.assign(b, patch);
  }

  /** A link finished authentication as `pid`. */
  linkUp(link, pid) {
    if (this.closed || pid === this.me) return false;
    link.pid = pid;
    let entry = this.peers.get(pid);
    const first = !entry;
    if (!entry) {
      entry = { links: new Set(), shim: null };
      this.peers.set(pid, entry);
    }
    entry.links.add(link);
    this.stats.links++;
    const b = this.backends.get(link.backend);
    if (b) b.links++;
    if (first) {
      this.opts.onPeer?.(pid, true);
      const hook = this.opts.modelShare;
      if (hook?.addPeer) {
        entry.shim = new ModelShim(this, pid);
        try {
          hook.addPeer(pid, entry.shim);
        } catch (e) {
          this.log("model share addPeer failed", e);
        }
      }
    } else {
      this.log(`peer ${pid} also reachable via ${link.backend} (deduped)`);
    }
    return true;
  }

  linkDown(link) {
    const b = this.backends.get(link.backend);
    if (link.pid && b && b.links > 0) b.links--;
    const entry = link.pid ? this.peers.get(link.pid) : null;
    if (!entry) return;
    entry.links.delete(link);
    if (![...entry.links].some((l) => l.isOpen())) {
      this.peers.delete(link.pid);
      entry.shim?._gone();
      this.opts.onPeer?.(link.pid, false);
    }
  }

  deliver(link, text) {
    if (!link.pid) {
      this.stats.droppedUnauth++;
      return;
    }
    this.opts.onMessage?.(link.pid, text);
  }

  deliverModel(link, data) {
    if (!link.pid) {
      this.stats.droppedUnauth++;
      return;
    }
    this.peers.get(link.pid)?.shim?.onmessage?.({ data });
  }

  send(pid, text) {
    const link = this.bestLink(pid);
    return link ? link.send(text) : false;
  }

  broadcast(text) {
    let n = 0;
    for (const pid of this.peers.keys()) if (this.send(pid, text)) n++;
    return n;
  }

  timer(fn, ms) {
    const t = setInterval(fn, ms);
    t.unref?.();
    this.timers.add(t);
    return t;
  }

  clearTimer(t) {
    clearInterval(t);
    this.timers.delete(t);
  }

  status() {
    const backends = {};
    for (const [k, v] of this.backends) backends[k] = { ...v };
    const states = [...this.backends.values()];
    const allFailed = states.length > 0 && states.every((s) => s.state === "error");
    return {
      me: this.me,
      peers: this.peers.size,
      peerIds: [...this.peers.keys()],
      backends,
      allFailed,
      error: allFailed ? states.map((s) => s.error).filter(Boolean).join("; ") : null,
      stats: { ...this.stats },
    };
  }

  close() {
    this.closed = true;
    for (const t of this.timers) clearInterval(t);
    this.timers.clear();
    for (const c of this.closers) {
      try {
        c();
      } catch {
        /* best effort */
      }
    }
    for (const entry of this.peers.values()) entry.shim?._gone();
    this.peers.clear();
  }
}

// ---------- Trystero backends ----------

function trysteroBackend(mesh, name, loader, urls) {
  const fail = (e) => {
    const msg = String(e?.message ?? e);
    mesh.log(`${name} failed: ${msg}`);
    mesh.setBackend(name, { state: "error", error: msg });
  };
  return (async () => {
    let room;
    let selfId;
    try {
      const mod = await loader();
      room = mod.joinRoom(
        {
          appId: APP_ID,
          relayConfig: { urls, redundancy: urls.length },
          rtcConfig: { iceServers: STUN },
          ...(mesh.opts.trysteroConfig ?? {}),
        },
        mesh.room,
      );
      selfId = (await room.getSelf?.())?.peerId ?? mod.selfId;
    } catch (e) {
      return fail(e);
    }
    if (mesh.closed) {
      room.leave?.();
      return;
    }
    mesh.setBackend(name, { state: "up", error: null });
    mesh.closers.push(() => room.leave?.());

    const helloAct = room.makeAction("hello");
    const msgAct = room.makeAction("msg");
    const modelAct = room.makeAction("model");
    const links = new Map(); // trystero peer id -> link

    const makeLink = (peerId) => {
      const link = {
        backend: name,
        id: peerId,
        pid: null,
        authed: false,
        sent: 0,
        gone: false,
        isOpen: () => link.authed && !link.gone,
        send: (text) => {
          if (!link.isOpen()) return false;
          msgAct.send(text, { target: peerId }).catch(() => {});
          return true;
        },
        sendModel: (data) => modelAct.send(data, { target: peerId }),
      };
      return link;
    };

    const sendHello = async (link) => {
      if (link.authed || link.gone) return;
      const fps = connectionFingerprints(room.getPeers?.()[link.id]?.connection);
      if (!fps && !mesh.opts.allowUnbound) return; // cannot bind yet; retry
      const { l, r } = fps ?? { l: "", r: "" };
      if (!mesh.opts.allowUnbound && (!l || !r)) return;
      const binding = linkBinding({
        backend: name,
        room: mesh.room,
        from: selfId,
        to: link.id,
        lfp: l,
        rfp: r,
      });
      try {
        const proof = await mesh.opts.signLink(binding);
        link.sent++;
        helloAct.send({ t: "hello", proof }, { target: link.id }).catch(() => {});
      } catch (e) {
        mesh.log("sign failed", e);
      }
    };

    const onHello = async (link, data) => {
      if (link.authed || link.gone || !data?.proof) return;
      const fps = connectionFingerprints(room.getPeers?.()[link.id]?.connection);
      if (!fps && !mesh.opts.allowUnbound) return reject(link, "no connection to bind");
      const { l, r } = fps ?? { l: "", r: "" };
      if (!mesh.opts.allowUnbound && (!l || !r)) return reject(link, "no fingerprints");
      // What the *sender* must have signed: from=them, to=us, their local fp is
      // our remote fp and vice versa.
      const expected = linkBinding({
        backend: name,
        room: mesh.room,
        from: link.id,
        to: selfId,
        lfp: r,
        rfp: l,
      });
      let verdict = null;
      try {
        verdict = await mesh.opts.verifyLink(data.proof);
      } catch {
        verdict = null;
      }
      if (!verdict || verdict.binding !== expected || !verdict.pid) return reject(link, "bad hello");
      if (verdict.pid === mesh.me) return reject(link, "self");
      link.authed = true;
      mesh.linkUp(link, verdict.pid);
      if (!link.sent) sendHello(link); // answer a hello we have not matched yet
    };

    const reject = (link, why) => {
      mesh.stats.rejectedHello++;
      mesh.log(`${name}: rejected link ${link.id}: ${why}`);
    };

    helloAct.onMessage((data, ctx) => {
      const link = links.get(ctx.peerId);
      if (link) onHello(link, data);
    });
    msgAct.onMessage((data, ctx) => {
      const link = links.get(ctx.peerId);
      if (!link?.authed || typeof data !== "string") {
        mesh.stats.droppedUnauth++;
        return;
      }
      mesh.deliver(link, data);
    });
    modelAct.onMessage((data, ctx) => {
      const link = links.get(ctx.peerId);
      if (!link?.authed) {
        mesh.stats.droppedUnauth++;
        return;
      }
      mesh.deliverModel(link, data);
    });

    // Release sharing (specs/R0-release-v1.md 9.1): channel 2 on the same connection, handed to `pocagiBundle` as the
    // legacy signalling path does in the egui mesh. Not tied to the hello: what crosses it is signed and hashed, and a
    // native companion seeder, which is no swarm peer, sends none.
    const attachBundle = (peerId) => {
      const hook = mesh.opts.bundle ?? globalThis.pocagiBundle;
      const conn = hook?.addPeer && room.getPeers?.()[peerId]?.connection;
      if (!conn?.createDataChannel) return;
      try {
        const ch = conn.createDataChannel("bundle", { negotiated: true, id: 2 });
        ch.binaryType = "arraybuffer";
        hook.addPeer(`${name}:${peerId}`, ch);
      } catch (e) {
        mesh.log(`${name}: bundle channel failed`, e);
      }
    };

    room.onPeerJoin(({ peerId }) => {
      if (links.has(peerId)) return;
      attachBundle(peerId);
      const link = makeLink(peerId);
      links.set(peerId, link);
      sendHello(link);
      let tries = 0;
      const t = mesh.timer(() => {
        if (link.authed || link.gone || ++tries > HELLO_TRIES) return mesh.clearTimer(t);
        sendHello(link);
      }, HELLO_RETRY_MS);
    });
    room.onPeerLeave(({ peerId }) => {
      const link = links.get(peerId);
      if (!link) return;
      link.gone = true;
      links.delete(peerId);
      mesh.linkDown(link);
    });
    room.onError?.((err) => {
      // A single relay failing is normal (Trystero fans out over several); it is
      // only a backend failure if joining threw, which is handled above.
      mesh.log(`${name} room error: ${err?.code} ${err?.message ?? ""}`);
      if (err?.code === "relay-failed") mesh.setBackend(name, { error: String(err.message ?? "relay failed") });
    });
  })();
}

// ---------- the libp2p relay backend (we negotiate WebRTC ourselves) ----------

function relayBackend(mesh, name = "relay", transport = mesh.opts.relay) {
  const relay = transport;
  if (!relay?.send) {
    mesh.setBackend(name, { state: "error", error: `no ${name} transport provided` });
    return { onRaw() {} };
  }
  const Rtc = mesh.opts.RTCPeerConnection ?? globalThis.RTCPeerConnection;
  if (!Rtc) {
    mesh.setBackend(name, { state: "error", error: "RTCPeerConnection unavailable" });
    return { onRaw() {} };
  }
  mesh.setBackend(name, { state: "up", error: null });
  const sessions = new Map(); // remote pid -> { pc, link, started, pendingIce }
  const seen = new Set();

  const post = async (t, to, body) => {
    const ts = mesh.now();
    const inRoom = mesh.room !== ROOM_ID ? { room: mesh.room } : {};
    const proof = await mesh.opts.signLink(setupBinding({ t, from: mesh.me, to, ts, body, room: mesh.room }));
    await relay.send(JSON.stringify({ [SIG_TAG]: 1, t, from: mesh.me, to, ts, body, ...inRoom, proof }));
  };

  const drop = (pid) => {
    const s = sessions.get(pid);
    if (!s) return;
    sessions.delete(pid);
    try {
      s.pc.close();
    } catch {
      /* already closed */
    }
    if (s.link) {
      s.link.gone = true;
      mesh.linkDown(s.link);
    }
  };

  const newSession = (pid) => {
    const pc = new Rtc({ iceServers: STUN });
    const s = { pc, link: null, started: mesh.now(), pendingIce: [], remoteSet: false };
    sessions.set(pid, s);
    pc.onicecandidate = (ev) => {
      if (!ev.candidate) return;
      const c = ev.candidate;
      post("ice", pid, JSON.stringify({ c: c.candidate, mid: c.sdpMid, ml: c.sdpMLineIndex })).catch(() => {});
    };
    pc.onconnectionstatechange = () => {
      if (["failed", "closed"].includes(pc.connectionState)) drop(pid);
    };
    if (mesh.opts.modelShare) {
      s.modelCh = pc.createDataChannel("model", { negotiated: true, id: 1 });
      s.modelCh.binaryType = "arraybuffer";
    }
    return s;
  };

  const attach = (pid, s, ch) => {
    const link = {
      backend: name,
      id: pid,
      pid: null,
      authed: true, // SDP was signed, so the DTLS fingerprint it carries is ours to trust
      gone: false,
      isOpen: () => !link.gone && ch.readyState === "open",
      send: (text) => {
        if (!link.isOpen()) return false;
        ch.send(text);
        return true;
      },
      sendModel: s.modelCh ? (data) => (s.modelCh.readyState === "open" ? s.modelCh.send(data) : Promise.reject(new Error("closed"))) : undefined,
    };
    s.link = link;
    ch.onmessage = (ev) => typeof ev.data === "string" && mesh.deliver(link, ev.data);
    ch.onclose = () => drop(pid);
    if (s.modelCh) s.modelCh.onmessage = (ev) => mesh.deliverModel(link, ev.data);
    const up = () => mesh.linkUp(link, pid);
    if (ch.readyState === "open") up();
    else ch.onopen = up;
  };

  const flushIce = async (s) => {
    s.remoteSet = true;
    for (const c of s.pendingIce.splice(0)) await s.pc.addIceCandidate(c).catch(() => {});
  };

  const startOffer = async (pid) => {
    const s = newSession(pid);
    const ch = s.pc.createDataChannel("swarm");
    attach(pid, s, ch);
    const offer = await s.pc.createOffer();
    await s.pc.setLocalDescription(offer);
    await post("offer", pid, offer.sdp);
  };

  const accept = async (pid, sdp) => {
    drop(pid);
    const s = newSession(pid);
    s.pc.ondatachannel = (ev) => attach(pid, s, ev.channel);
    await s.pc.setRemoteDescription({ type: "offer", sdp });
    await flushIce(s);
    const answer = await s.pc.createAnswer();
    await s.pc.setLocalDescription(answer);
    await post("answer", pid, answer.sdp);
  };

  const reaper = mesh.timer(() => {
    for (const [pid, s] of sessions) {
      if (!s.link?.isOpen() && mesh.now() - s.started > RELAY_LINK_TIMEOUT_MS) drop(pid);
    }
    post("presence", "*", "").catch(() => {});
  }, RELAY_PRESENCE_MS);
  void reaper;
  post("presence", "*", "").catch(() => {});

  const onRaw = async (text) => {
    let m;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (!m || m[SIG_TAG] !== 1 || typeof m.from !== "string" || m.from === mesh.me) return;
    const bad = (why) => {
      mesh.stats.rejectedSetup++;
      mesh.log(`${name}: rejected ${m.t} from ${m.from}: ${why}`);
    };
    if (!["presence", "offer", "answer", "ice"].includes(m.t)) return bad("unknown type");
    if (typeof m.body !== "string" || typeof m.proof !== "string" || typeof m.ts !== "number") return bad("malformed");
    if (m.to !== mesh.me && !(m.t === "presence" && m.to === "*")) return; // not for us
    if ((m.room ?? ROOM_ID) !== mesh.room) return; // another room's setup on a shared medium
    if (Math.abs(mesh.now() - m.ts) > SIG_MAX_AGE_MS) return bad("stale");
    let verdict = null;
    try {
      verdict = await mesh.opts.verifyLink(m.proof);
    } catch {
      verdict = null;
    }
    const expected = setupBinding({ t: m.t, from: m.from, to: m.to, ts: m.ts, body: m.body, room: mesh.room });
    if (!verdict || verdict.pid !== m.from || verdict.binding !== expected) return bad("bad signature");
    const key = `${m.from}|${m.t}|${m.ts}|${m.body.length}`;
    if (m.t !== "presence") {
      if (seen.has(key)) return bad("replay");
      seen.add(key);
      if (seen.size > 2000) seen.clear();
    }
    const pid = m.from;
    try {
      if (m.t === "presence") {
        if (!sessions.has(pid) && mesh.me < pid) await startOffer(pid);
        else if (!sessions.has(pid)) post("presence", pid, "").catch(() => {}); // nudge the lower id
      } else if (m.t === "offer") {
        if (mesh.me < pid && sessions.has(pid)) return; // glare: we are the offerer
        await accept(pid, m.body);
      } else if (m.t === "answer") {
        const s = sessions.get(pid);
        if (!s) return;
        await s.pc.setRemoteDescription({ type: "answer", sdp: m.body });
        await flushIce(s);
      } else if (m.t === "ice") {
        const s = sessions.get(pid);
        const c = JSON.parse(m.body);
        const init = { candidate: c.c, sdpMid: c.mid, sdpMLineIndex: c.ml };
        if (!s) return;
        if (s.remoteSet) await s.pc.addIceCandidate(init).catch(() => {});
        else s.pendingIce.push(init);
      }
    } catch (e) {
      mesh.log(`${name}: ${m.t} from ${pid} failed`, e);
      drop(pid);
    }
  };

  mesh.closers.push(() => {
    for (const pid of [...sessions.keys()]) drop(pid);
  });
  return { onRaw };
}

// ---------- the helia backend (gossipsub; same signed setup as relay) ----------

// The transport is `opts.helia` = { send(text), subscribe(fn) } (tests, or the page's
// Helia node, see globalThis.pocagiHelia in webllm_bridge.js). A gossipsub topic is
// a broadcast medium, so everything on it is hostile input: relayBackend's checks
// (tag, type, addressing, freshness, ed25519 signature over from|to|ts|body, replay)
// apply unchanged. Peers reached here are deduped with the other backends by pid.
function heliaBackend(mesh) {
  const name = "helia";
  let transport = mesh.opts.helia;
  let inner = null;
  const buffered = [];
  const attach = (t) => {
    if (mesh.closed) return;
    transport = t;
    inner = relayBackend(mesh, name, t);
    t.subscribe((text) => inner.onRaw(text));
    for (const text of buffered.splice(0)) inner.onRaw(text);
  };
  if (transport?.send) {
    attach(transport);
  } else if (mesh.opts.heliaLoader) {
    // Lazy: the real node takes seconds to boot; mark the backend up only when it is.
    Promise.resolve()
      .then(() => mesh.opts.heliaLoader(mesh.room))
      .then(attach, (e) => mesh.setBackend(name, { state: "error", error: String(e?.message ?? e) }));
  } else {
    mesh.setBackend(name, { state: "error", error: "no helia transport provided" });
  }
  return { onRaw: (text) => (inner ? inner.onRaw(text) : buffered.length < 100 && buffered.push(text)) };
}

// ---------- entry point ----------

const defaultLoaders = {
  nostr: () => import("@trystero-p2p/nostr"),
  torrent: () => import("@trystero-p2p/torrent"),
  mqtt: () => import("@trystero-p2p/mqtt"),
};

/**
 * Start signalling and return a handle.
 *
 * opts: me (our swarm peer id), backends (ordered list, see parseSignalParam),
 * signLink(binding) -> proof, verifyLink(proof) -> {pid, binding}|null (both may
 * be async; they wrap the egui identity), onMessage(pid, text), onPeer(pid, up),
 * relay {send(text)} for the libp2p backend, modelShare (pocagiModelShare hook),
 * loaders / urls (tests and overrides), allowUnbound (tests only).
 */
export function startSignal(opts) {
  const o = {
    ...opts,
    backends: opts.backends?.length ? opts.backends : [...BACKEND_ORDER],
    modelShare: opts.modelShare ?? globalThis.pocagiModelShare,
    heliaLoader: opts.heliaLoader ?? (globalThis.pocagiHelia ? (room) => globalThis.pocagiHelia.signal(room) : undefined),
  };
  const mesh = new Mesh(o);
  const loaders = { ...defaultLoaders, ...(o.loaders ?? {}) };
  let relay = { onRaw() {} };
  let helia = { onRaw() {} };
  for (const name of o.backends) {
    if (name === "relay") relay = relayBackend(mesh);
    else if (name === "helia") helia = heliaBackend(mesh);
    else if (loaders[name]) {
      trysteroBackend(mesh, name, loaders[name], o.urls?.[name] ?? DEFAULT_URLS[name]).catch((e) => {
        mesh.setBackend(name, { state: "error", error: String(e?.message ?? e) });
      });
    }
  }
  return {
    send: (pid, text) => mesh.send(pid, text),
    broadcast: (text) => mesh.broadcast(text),
    peers: () => [...mesh.peers.keys()],
    status: () => mesh.status(),
    /** Raw text received on the libp2p relay's signalling discriminator. */
    relayIn: (text) => relay.onRaw(text),
    /** Raw text received on the helia gossipsub topic (tests; the node feeds itself). */
    heliaIn: (text) => helia.onRaw(text),
    close: () => mesh.close(),
  };
}
