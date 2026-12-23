//! The WebRTC carrier for seeding (lane R5-seed-carrier). The agent joins the
//! page's Trystero room through an MQTT broker, answers the offers pages send,
//! completes Trystero's handshake and feeds channel 2 to the [`Seeder`].
//!
//! Nothing here runs unless seeding is enabled and granted: while it is off or
//! paused the agent announces nothing, answers nothing and drops its peers.

pub mod mqtt;
pub mod rtc;
pub mod switches;
pub mod trystero;

use crate::seed::channel::Frame;
use crate::seed::origin::OriginClient;
use crate::seed::{FetchOutcome, Seeder};
use mqtt::Rendezvous;
use rtc::{Conn, ConnEvent};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};
use trystero::{decode_action, encode_action, Body, Identity, Responder, Room};

/// `STUN` in `src/signal_trystero.js`.
pub const DEFAULT_STUN: &str = "stun.l.google.com:19302";
const ANNOUNCE: Duration = Duration::from_millis(5333);
const FETCH_EVERY: Duration = Duration::from_secs(5 * 60);
/// A peer's record can ask for an early fetch, no oftener than this.
const FETCH_GAP: Duration = Duration::from_secs(30);
/// From the offer to a finished handshake.
const SETUP_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_CONNS: usize = 32;
const MAX_CANDIDATES: u32 = 64;

struct Peer {
    conn: Conn,
    offer_id: String,
    answer: String,
    handshake: Responder,
    verified: bool,
    /// Handed to the seeder, on the first message on channel 2: only then is
    /// the page's side of it known to exist.
    seeding: bool,
    candidates: u32,
    since: Instant,
}

pub struct CarrierConfig {
    pub room: Room,
    /// The interface WebRTC binds to.
    pub ip: IpAddr,
    /// `host:port`, to learn the public address behind a NAT.
    pub stun: Option<String>,
}

pub struct Carrier {
    cfg: CarrierConfig,
    me: Identity,
    rendezvous: Vec<Box<dyn Rendezvous>>,
    pub seeder: Seeder,
    peers: HashMap<String, Peer>,
    /// Peers we pinged recently.
    pinged: HashMap<String, Instant>,
    announced: Option<Instant>,
    origin: Option<Arc<dyn OriginClient + Send + Sync>>,
    fetching: Option<JoinHandle<FetchOutcome>>,
    fetched: Option<Instant>,
}

impl Carrier {
    /// `rendezvous` must be subscribed to the root topic and to the topic of
    /// `me`.
    pub fn new(cfg: CarrierConfig, me: Identity, rendezvous: Vec<Box<dyn Rendezvous>>, seeder: Seeder) -> Carrier {
        Carrier {
            cfg,
            me,
            rendezvous,
            seeder,
            peers: HashMap::new(),
            pinged: HashMap::new(),
            announced: None,
            origin: None,
            fetching: None,
            fetched: None,
        }
    }

    /// Fetch new builds and records from here, on another thread.
    pub fn with_origin(mut self, origin: Arc<dyn OriginClient + Send + Sync>) -> Carrier {
        self.origin = Some(origin);
        self
    }

    pub fn connections(&self) -> usize {
        self.peers.len()
    }

    fn publish(&mut self, topic: &str, message: &Value) {
        let text = message.to_string();
        for r in &mut self.rendezvous {
            r.publish(topic, &text);
        }
    }

    fn fetch(&mut self) {
        if let Some(job) = self.fetching.take() {
            if !job.is_finished() {
                self.fetching = Some(job);
                return;
            }
            if let Ok(outcome) = job.join() {
                let _ = self.seeder.finish_fetch(outcome);
            }
        }
        let Some(origin) = self.origin.clone() else { return };
        let gap = if self.seeder.wants_fetch() { FETCH_GAP } else { FETCH_EVERY };
        if self.fetched.is_some_and(|t| t.elapsed() < gap) {
            return;
        }
        if let Some(job) = self.seeder.fetch_job() {
            self.fetched = Some(Instant::now());
            self.fetching = Some(std::thread::spawn(move || job.run(origin.as_ref())));
        }
    }

    fn drop_peer(&mut self, id: &str) {
        self.peers.remove(id);
        self.seeder.remove_peer(id);
    }

    /// One turn of the loop. True while there is data to move.
    pub fn step(&mut self) -> bool {
        let on = self.seeder.allowed();
        if on {
            let messages: Vec<_> = self.rendezvous.iter_mut().flat_map(|r| r.poll()).collect();
            if self.announced.is_none_or(|t| t.elapsed() >= ANNOUNCE) {
                self.announced = Some(Instant::now());
                let root = self.cfg.room.root_topic();
                self.publish(&root, &json!({ "peerId": self.me.peer_id }));
            }
            for (topic, text) in messages {
                self.on_signal(&topic, &text);
            }
        }
        if !on {
            // Off means no connection to any broker.
            self.rendezvous.iter_mut().for_each(|r| r.close());
        }
        self.fetch();
        self.drive();
        let busy = self.seeder.pump();
        self.drive();
        if !on {
            // Pause all: the seeder has ended its uploads, now hang up.
            let ids: Vec<String> = self.peers.keys().cloned().collect();
            ids.iter().for_each(|id| self.drop_peer(id));
            self.announced = None;
        }
        let gone: Vec<String> = self
            .peers
            .iter()
            .filter(|(_, p)| p.conn.is_dead() || (!p.verified && p.since.elapsed() > SETUP_TIMEOUT))
            .map(|(id, _)| id.clone())
            .collect();
        gone.iter().for_each(|id| self.drop_peer(id));
        busy
    }

    /// Everything here comes from a public broker.
    fn on_signal(&mut self, topic: &str, text: &str) {
        let mine = topic == self.cfg.room.peer_topic(&self.me.peer_id);
        if text.len() > trystero::MAX_SIGNAL_CHARS || (!mine && topic != self.cfg.room.root_topic()) {
            return;
        }
        let Ok(m) = serde_json::from_str::<Value>(text) else { return };
        let field = |k: &str| m.get(k).and_then(Value::as_str);
        let Some(id) = field("peerId").filter(|p| trystero::valid_peer_id(p) && *p != self.me.peer_id) else { return };
        let id = id.to_string();
        let offer_id = field("offerId").filter(|o| !o.is_empty() && o.len() <= 64);
        match (field("offer"), field("candidate"), offer_id) {
            (Some(offer), _, Some(offer_id)) if mine => self.on_offer(&id, offer_id, offer),
            (None, Some(candidate), Some(offer_id)) if mine => self.on_candidate(&id, offer_id, candidate),
            (None, None, None) if field("answer").is_none() => self.ping(&id),
            _ => {}
        }
    }

    /// Someone announced themselves: tell them we are here, so the offer comes
    /// now rather than at our next announcement.
    fn ping(&mut self, id: &str) {
        if self.peers.contains_key(id) {
            return;
        }
        self.pinged.retain(|_, t| t.elapsed() < Duration::from_secs(1));
        if self.pinged.len() >= MAX_CONNS || self.pinged.contains_key(id) {
            return;
        }
        self.pinged.insert(id.to_string(), Instant::now());
        let topic = self.cfg.room.peer_topic(id);
        self.publish(&topic, &json!({ "peerId": self.me.peer_id }));
    }

    fn on_offer(&mut self, id: &str, offer_id: &str, sealed: &str) {
        if let Some(p) = self.peers.get(id) {
            if p.offer_id == offer_id {
                // Sent again, or through a second broker.
                let answer = p.answer.clone();
                return self.send_answer(id, offer_id, &answer);
            }
            if p.verified {
                return;
            }
            self.drop_peer(id);
        }
        if self.peers.len() >= MAX_CONNS {
            return;
        }
        let Some(offer) = self.cfg.room.open("offer", id, offer_id, sealed) else { return };
        let Ok((conn, answer)) = Conn::answer(&offer, self.cfg.ip, self.cfg.stun.as_deref()) else { return };
        let handshake = Responder::new(id, &answer, &offer);
        let peer = Peer {
            conn,
            offer_id: offer_id.into(),
            answer: answer.clone(),
            handshake,
            verified: false,
            seeding: false,
            candidates: 0,
            since: Instant::now(),
        };
        self.peers.insert(id.into(), peer);
        self.send_answer(id, offer_id, &answer);
    }

    fn send_answer(&mut self, id: &str, offer_id: &str, answer: &str) {
        let Some(sealed) = self.cfg.room.seal("answer", &self.me.peer_id, offer_id, answer) else { return };
        let topic = self.cfg.room.peer_topic(id);
        self.publish(&topic, &json!({ "peerId": self.me.peer_id, "offerId": offer_id, "answer": sealed }));
    }

    fn on_candidate(&mut self, id: &str, offer_id: &str, sealed: &str) {
        let Some(p) = self.peers.get_mut(id).filter(|p| p.offer_id == offer_id && p.candidates < MAX_CANDIDATES) else {
            return;
        };
        p.candidates += 1;
        let plain = self.cfg.room.open("candidate", id, offer_id, sealed);
        let value = plain.and_then(|t| serde_json::from_str::<Value>(&t).ok());
        if let Some(line) = value.as_ref().and_then(|v| v.get("candidate")).and_then(Value::as_str) {
            p.conn.add_candidate(line);
        }
    }

    fn drive(&mut self) {
        let ids: Vec<String> = self.peers.keys().cloned().collect();
        for id in ids {
            let Some(p) = self.peers.get_mut(&id) else { continue };
            for event in p.conn.drive() {
                let Some(p) = self.peers.get_mut(&id) else { break };
                match event {
                    ConnEvent::Open => {}
                    ConnEvent::Data(frame) => self.on_data(&id, &frame),
                    ConnEvent::Bundle { binary, data } => {
                        if p.conn.bundle_closed() {
                            continue;
                        }
                        if !p.seeding {
                            p.seeding = true;
                            let channel = Box::new(p.conn.channel());
                            self.seeder.add_peer(&id, channel);
                        }
                        let text = String::from_utf8_lossy(&data);
                        let frame = if binary { Frame::Binary(&data) } else { Frame::Text(&text) };
                        self.seeder.on_frame(&id, frame);
                    }
                    ConnEvent::Candidate(line) => {
                        let offer_id = p.offer_id.clone();
                        let text = json!({ "candidate": line, "sdpMid": "0", "sdpMLineIndex": 0 }).to_string();
                        if let Some(sealed) = self.cfg.room.seal("candidate", &self.me.peer_id, &offer_id, &text) {
                            let topic = self.cfg.room.peer_topic(&id);
                            self.publish(&topic, &json!({ "peerId": self.me.peer_id, "offerId": offer_id, "candidate": sealed }));
                        }
                    }
                }
            }
        }
    }

    /// Trystero's channel: only the handshake is answered. The page's swarm
    /// messages are for swarm peers, which the agent is not.
    fn on_data(&mut self, id: &str, frame: &[u8]) {
        let Some((kind, Body::Json(msg))) = decode_action(frame) else { return };
        let Some(p) = self.peers.get_mut(id) else { return };
        if kind != trystero::HANDSHAKE_DATA || p.verified {
            return;
        }
        if let Some(reply) = p.handshake.step1(&self.me, &self.cfg.room, &msg) {
            if let Some(f) = encode_action(trystero::HANDSHAKE_DATA, &Body::Json(reply)) {
                p.conn.send_data(&f);
            }
        } else if p.handshake.step3(&msg) {
            p.verified = true;
            if let Some(f) = encode_action(trystero::HANDSHAKE_READY, &Body::Text(String::new())) {
                p.conn.send_data(&f);
            }
        }
    }

    /// Run until `tick` says stop; it is called about once a second, to apply
    /// the owner's switches.
    pub fn run(&mut self, mut tick: impl FnMut() -> bool) {
        let mut ticked: Option<Instant> = None;
        loop {
            if ticked.is_none_or(|t| t.elapsed() >= Duration::from_secs(1)) {
                ticked = Some(Instant::now());
                if !tick() {
                    return;
                }
            }
            let busy = self.step();
            let idle = if self.peers.is_empty() { 100 } else { 10 };
            std::thread::sleep(Duration::from_millis(if busy { 1 } else { idle }));
        }
    }
}
