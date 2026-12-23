//! The agent as a native swarm peer.
//!
//! **Thread model.** One "swarm thread" owns the identity and the link and is
//! the only thread that calls `pocagi-swarm-core` (which keeps thread-local
//! state). Tool calls can block for an approval or a long command, so each runs
//! on a worker thread that sees only the MCP server and returns its reply text
//! to the swarm thread over a channel.
//!
//! **Messages.** MCP JSON-RPC travels as `Payload::Raw { model_hint:
//! "mcp-jsonrpc/1" }`, sealed to one recipient and then signed. Requests are
//! `Kind::Task`, replies `Kind::Result` with the request's `task_id`.
//!
//! **Handshake.** The agent sends a `Hello` to each paired key every
//! [`HELLO_INTERVAL_MS`]; its `root_id` is this run's session id and `models`
//! contains [`EXEC_CAP`] only if that key's grant allows running commands. A
//! request must carry that session id as `root_id`.
//!
//! **What a request must pass**, in order: addressed to us; valid signature;
//! signing key holds a grant; deadline in the future but not by more than
//! [`MAX_TTL_MS`]; current session id; not seen before; sealed and openable.
//! Then the `Authorizer` decides each tool call as usual.

use crate::audit::now_ms;
use crate::mcp::McpServer;
use crate::net::link::{SwarmLink, MAX_FRAME_BYTES};
use crate::policy::{peer_to_hex, role_allows, PeerKey, PolicyEngine, Tool};
use crate::proto::{Envelope, Kind, Lane, Payload, Peer, PeerId};
use pocagi_swarm_core::crypto;
use pocagi_swarm_core::identity::{parse_and_verify_pk, peer_id_from_public_key, sign_envelope, Identity};
use pocagi_swarm_core::proto::HELLO_INTERVAL_MS;
use rand::RngCore;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// `Hello.models` entry advertising command execution over MCP. (The shared
/// `Cap` enum has no `exec` variant yet, and an unknown variant would make
/// older peers drop the whole `Hello`.)
pub const EXEC_CAP: &str = "exec:mcp/1";
/// `Raw.model_hint` of an MCP message.
pub const MCP_HINT: &str = "mcp-jsonrpc/1";
/// A request may not claim to live longer than this; replay memory is as long.
pub const MAX_TTL_MS: u64 = 5 * 60_000;

const MAX_IN_FLIGHT: usize = 8;
const MAX_SEEN: usize = 4096;
/// Audit entries for refused swarm messages per minute (the hub is public).
const MAX_REFUSALS_PER_MIN: u32 = 60;

#[derive(Clone)]
pub struct SwarmConfig {
    /// Identity seed (see [`crate::net::secret`]). Secret.
    pub seed: [u8; 32],
    /// Shown to everyone on the hub, in the clear.
    pub nickname: String,
    /// Team-room seal secret, if the paired browser is in a team room.
    pub room_secret: Option<[u8; 32]>,
    pub hello_interval: Duration,
}

impl SwarmConfig {
    pub fn new(seed: [u8; 32]) -> SwarmConfig {
        SwarmConfig { seed, nickname: "pocagi-agent".into(), room_secret: None, hello_interval: Duration::from_millis(HELLO_INTERVAL_MS) }
    }

    /// The public key a device pairs with.
    pub fn public_key(&self) -> PeerKey {
        Identity::from_bytes(&self.seed).public_key_bytes()
    }
}

/// Stops the peer when dropped.
pub struct SwarmHandle {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl SwarmHandle {
    /// Block until the peer stops (it reconnects forever until then).
    pub fn join(mut self) {
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

impl Drop for SwarmHandle {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
    }
}

/// Start the swarm thread. `grants` is the policy whose paired keys may talk to
/// this agent; `None` pairs nobody, so every request is refused. `connect` is
/// called on the swarm thread, again after the link fails.
pub fn spawn<C>(cfg: SwarmConfig, server: McpServer, grants: Option<PolicyEngine>, connect: C) -> SwarmHandle
where
    C: FnMut() -> std::io::Result<Box<dyn SwarmLink>> + Send + 'static,
{
    let stop = Arc::new(AtomicBool::new(false));
    let flag = stop.clone();
    let thread = std::thread::Builder::new()
        .name("pocagi-swarm".into())
        .spawn(move || run(cfg, server, grants, connect, &flag))
        .expect("spawn swarm thread");
    SwarmHandle { stop, thread: Some(thread) }
}

fn random_hex() -> String {
    let mut b = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut b);
    crate::policy::hex_encode(&b)
}

struct Reply {
    to: PeerKey,
    task_id: String,
    body: String,
}

struct State {
    me: Identity,
    my_id: PeerId,
    session: String,
    nickname: String,
    server: McpServer,
    grants: Option<PolicyEngine>,
    /// (origin, msg_id) -> deadline.
    seen: HashMap<(PeerId, String), u64>,
    refusals: (Instant, u32),
    in_flight: usize,
    replies: Sender<Reply>,
}

fn run<C>(cfg: SwarmConfig, server: McpServer, grants: Option<PolicyEngine>, mut connect: C, stop: &AtomicBool)
where
    C: FnMut() -> std::io::Result<Box<dyn SwarmLink>>,
{
    // Thread-local in the shared crate, hence set here.
    crypto::set_room_secret(cfg.room_secret);
    let me = Identity::from_bytes(&cfg.seed);
    let (tx, rx) = std::sync::mpsc::channel();
    let mut st = State {
        my_id: me.peer_id(),
        me,
        session: random_hex(),
        nickname: cfg.nickname,
        server,
        grants,
        seen: HashMap::new(),
        refusals: (Instant::now(), 0),
        in_flight: 0,
        replies: tx,
    };
    let mut backoff = Duration::from_millis(250);
    while !stop.load(Ordering::SeqCst) {
        match connect() {
            Ok(mut link) => {
                backoff = Duration::from_millis(250);
                if let Err(e) = serve(&mut st, link.as_mut(), &rx, cfg.hello_interval, stop) {
                    eprintln!("swarm link lost: {e}");
                }
            }
            Err(e) => eprintln!("swarm connect failed: {e}"),
        }
        let until = Instant::now() + backoff;
        while Instant::now() < until && !stop.load(Ordering::SeqCst) {
            std::thread::sleep(Duration::from_millis(20));
        }
        backoff = (backoff * 2).min(Duration::from_secs(30));
    }
}

fn serve(st: &mut State, link: &mut dyn SwarmLink, rx: &Receiver<Reply>, hello_every: Duration, stop: &AtomicBool) -> std::io::Result<()> {
    let mut next_hello = Instant::now();
    while !stop.load(Ordering::SeqCst) {
        if Instant::now() >= next_hello {
            for frame in st.hellos() {
                link.send(&frame)?;
            }
            next_hello = Instant::now() + hello_every;
        }
        while let Ok(reply) = rx.try_recv() {
            st.in_flight = st.in_flight.saturating_sub(1);
            if let Some(frame) = st.seal_reply(&reply) {
                link.send(&frame)?;
            }
        }
        if let Some(text) = link.recv()? {
            st.receive(&text);
        }
    }
    Ok(())
}

impl State {
    fn paired(&self) -> Vec<(PeerKey, bool)> {
        let Some(g) = &self.grants else { return Vec::new() };
        let paused = g.is_paused() || self.server.agent().is_paused();
        g.granted_peers()
            .into_iter()
            .map(|(k, role, screenshot)| (k, !paused && role_allows(role, screenshot, Tool::RunCommand)))
            .collect()
    }

    fn envelope(&self, kind: Kind, target: Option<PeerId>, task_id: String, payload: Payload) -> Envelope {
        Envelope {
            msg_id: random_hex(),
            task_id,
            root_id: self.session.clone(),
            kind,
            origin: self.my_id.clone(),
            target,
            hops: 0,
            max_hops: 0,
            deadline: now_ms() + 60_000,
            path: vec![self.my_id.clone()],
            payload,
        }
    }

    /// One `Hello` per paired key; a bare one (no capability) if there is none.
    fn hellos(&self) -> Vec<String> {
        let mut to: Vec<(Option<PeerId>, bool)> =
            self.paired().iter().map(|(k, exec)| (Some(peer_id_from_public_key(k)), *exec)).collect();
        if to.is_empty() {
            to.push((None, false));
        }
        to.into_iter()
            .map(|(target, exec)| {
                let hello = Payload::Hello {
                    nickname: self.nickname.clone(),
                    model_id: String::new(),
                    model_ready: false,
                    caps: vec![],
                    load: 0.0,
                    tok_per_s: 0.0,
                    max_ctx: 0,
                    lane: Lane::Free,
                    models: if exec { vec![EXEC_CAP.into()] } else { vec![] },
                    price_per_1k: None,
                    accepted_rails: vec!["mock".into()],
                    room_caps: None,
                };
                sign_envelope(&self.me, self.envelope(Kind::Hello, target, random_hex(), hello)).to_json()
            })
            .collect()
    }

    fn refuse(&mut self, origin: &str, reason: &str) {
        if self.refusals.0.elapsed() >= Duration::from_secs(60) {
            self.refusals = (Instant::now(), 0);
        }
        if self.refusals.1 < MAX_REFUSALS_PER_MIN {
            self.refusals.1 += 1;
            // `origin` is attacker-controlled text.
            let origin: String = origin.chars().take(32).collect();
            self.server.agent().audit_refusal(&format!("swarm:{origin}"), "net.swarm", reason);
        }
    }

    fn receive(&mut self, text: &str) {
        // Not an envelope (hub control frame) or not for us: ignore.
        let Some((env, verified, pk)) = parse_and_verify_pk(text) else { return };
        if env.target.as_deref() != Some(self.my_id.as_str()) || env.origin == self.my_id {
            return;
        }
        let (Ok(_), Some(pk)) = (verified, pk) else {
            return self.refuse(&env.origin, "unsigned or bad signature");
        };
        if !self.paired().iter().any(|(k, _)| *k == pk) {
            return self.refuse(&env.origin, "unpaired peer");
        }
        // A paired peer's own gossip is not a request.
        if env.kind != Kind::Task {
            return;
        }
        let now = now_ms();
        if env.is_expired(now) || env.deadline > now + MAX_TTL_MS {
            return self.refuse(&env.origin, "expired or over-long deadline");
        }
        if env.root_id != self.session {
            return self.refuse(&env.origin, "stale session id");
        }
        self.seen.retain(|_, deadline| *deadline > now);
        let key = (env.origin.clone(), env.msg_id.clone());
        if self.seen.contains_key(&key) {
            return self.refuse(&env.origin, "replayed message");
        }
        if self.seen.len() >= MAX_SEEN {
            return self.refuse(&env.origin, "replay memory full");
        }
        let body = match crypto::open(&[&self.me], &pk, &env) {
            Ok(Payload::Raw { bytes, model_hint }) if model_hint.as_deref() == Some(MCP_HINT) => String::from_utf8(bytes).ok(),
            Ok(_) => return self.refuse(&env.origin, "not an MCP message"),
            Err(_) => return self.refuse(&env.origin, "payload not sealed to this agent"),
        };
        let Some(body) = body else { return self.refuse(&env.origin, "not UTF-8") };
        self.seen.insert(key, env.deadline);
        self.dispatch(pk, env.task_id, body);
    }

    fn dispatch(&mut self, from: PeerKey, task_id: String, body: String) {
        let replies = self.replies.clone();
        if self.in_flight >= MAX_IN_FLIGHT {
            self.in_flight += 1;
            if let Some(body) = error_reply(&body, "agent is busy") {
                let _ = replies.send(Reply { to: from, task_id, body });
            }
            return;
        }
        self.in_flight += 1;
        let server = self.server.clone();
        let hex = peer_to_hex(&from);
        let peer = Peer::new(format!("key:{hex}"), format!("swarm {}", peer_id_from_public_key(&from)));
        std::thread::spawn(move || {
            // A notification has no reply; an empty body still frees the slot.
            let body = server.handle_text(&peer, &body).unwrap_or_default();
            let _ = replies.send(Reply { to: from, task_id, body });
        });
    }

    fn seal_reply(&mut self, reply: &Reply) -> Option<String> {
        if reply.body.is_empty() {
            return None;
        }
        // Revoked while the call ran: send nothing.
        if !self.paired().iter().any(|(k, _)| *k == reply.to) {
            self.refuse(&peer_id_from_public_key(&reply.to), "reply withheld: grant gone");
            return None;
        }
        let to = peer_id_from_public_key(&reply.to);
        let frame = |body: &str| {
            let raw = Payload::Raw { bytes: body.as_bytes().to_vec(), model_hint: Some(MCP_HINT.into()) };
            let env = self.envelope(Kind::Result, Some(to.clone()), reply.task_id.clone(), raw);
            let env = crypto::seal(&self.me, env, &[(to.clone(), reply.to)]);
            sign_envelope(&self.me, env).to_json()
        };
        let full = frame(&reply.body);
        if full.len() <= MAX_FRAME_BYTES {
            return Some(full);
        }
        error_reply(&reply.body, "the call ran, but its result is too large for the swarm; narrow the output").map(|b| frame(&b))
    }
}

/// A JSON-RPC error carrying the request's (or reply's) id.
fn error_reply(message: &str, why: &str) -> Option<String> {
    let id = serde_json::from_str::<Value>(message).ok()?.get("id")?.clone();
    Some(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": why } }).to_string())
}
