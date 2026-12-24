//! The session board's live view (lane K2): machines tell each other who is
//! online, their load and which board commit they have, over data channel 3
//! "board". It is a view only. Claims, owners and the coordinator are decided by
//! git alone, and nothing received here is ever written to the board.
//!
//! Peers meet like the seeding carrier does (sealed SDP through an MQTT broker)
//! but in a room of their own, named by a hash of the machines' public keys.
//! The room only helps them meet. Before any board data is sent, both sides sign
//! both nonces and both DTLS fingerprints with their machine key, and the key
//! must be on the allowlist. Frames are JSON text:
//!
//!   {t:"hi", m, n}      machine name and a nonce
//!   {t:"prove", s}      signature over the handshake
//!   {t:"beat", b, s}    b is JSON text with machine, boot, seq and status; s signs b

use crate::carrier::mqtt::Rendezvous;
use crate::carrier::rtc::{Conn, ConnEvent, Negotiated};
use crate::carrier::trystero::{self, fingerprints, valid_peer_id, Room};
use crate::seed::channel::BundleChannel;
use pocagi_swarm_core::identity::{hex_decode, hex_encode, verify_hex, Identity};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::net::IpAddr;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use str0m::change::SdpPendingOffer;

pub const BOARD_CHANNEL: Negotiated = ("board", 3);
pub const APP_ID: &str = "pocagi-board-v1";
/// The largest status a machine may publish, and the largest frame accepted.
pub const MAX_STATUS: usize = 6 * 1024;
const MAX_FRAME: usize = 16 * 1024;
pub const BEAT_EVERY: Duration = Duration::from_secs(10);
const PROVE: &str = "pocagi.board/v1 prove\n";
const BEAT: &str = "pocagi.board/v1 beat\n";
const MAX_CONNS: usize = 8;
const SETUP_TIMEOUT: Duration = Duration::from_secs(15);
/// Frames allowed in a burst; one more is earned each second.
const BURST: f64 = 20.0;
/// Announce often at first, then rarely: a newcomer's own announcement is answered at once.
const ANNOUNCE_FAST: Duration = Duration::from_secs(5);
const ANNOUNCE_SLOW: Duration = Duration::from_secs(30);
const FAST_FOR: Duration = Duration::from_secs(120);

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// Machine name to public key (hex). Every machine needs the same list, this one included.
pub type Allowlist = BTreeMap<String, String>;

/// Checks the list and that `name` is on it with `key`.
pub fn check_allowlist(list: &Allowlist, name: &str, key: &Identity) -> Result<(), String> {
    for (m, pk) in list {
        if hex_decode(pk).is_none_or(|b| b.len() != 32) || pk.bytes().any(|b| b.is_ascii_uppercase()) {
            return Err(format!("the key of {m} is not 64 lowercase hex digits"));
        }
        if list.iter().any(|(other, k)| other != m && k == pk) {
            return Err(format!("the key of {m} is listed twice"));
        }
    }
    match list.get(name) {
        None => Err(format!("{name} is not on the allowlist")),
        Some(pk) if *pk != hex_encode(&key.public_key_bytes()) => Err(format!("the allowlist has a different key for {name}")),
        Some(_) => Ok(()),
    }
}

/// The meeting room of these machines. A different list gives a different room.
pub fn room(list: &Allowlist) -> Room {
    Room::new(APP_ID, &hex_encode(&Sha256::digest(json!(list).to_string())))
}

struct Peer {
    conn: Conn,
    offer_id: String,
    /// We offered: waiting for the answer.
    pending: Option<SdpPendingOffer>,
    /// We answered: kept to send again.
    answer: Option<String>,
    mine: Vec<String>,
    theirs: Vec<String>,
    nonce: String,
    /// Name and nonce the peer claims.
    hi: Option<(String, String)>,
    proven: bool,
    since: Instant,
    tokens: f64,
    counted: Instant,
}

/// The newest beat of one machine.
pub struct Seen {
    boot: u64,
    seq: u64,
    pub received_ms: u64,
    pub body: Map<String, Value>,
}

pub struct Node {
    name: String,
    key: Identity,
    list: Allowlist,
    room: Room,
    ip: IpAddr,
    /// This run's address in the room.
    pub id: String,
    rendezvous: Vec<Box<dyn Rendezvous>>,
    peers: HashMap<String, Peer>,
    pinged: HashMap<String, Instant>,
    announced: Option<Instant>,
    started: Instant,
    boot: u64,
    seq: u64,
    status: Option<Map<String, Value>>,
    beat_at: Option<Instant>,
    pub seen: BTreeMap<String, Seen>,
}

impl Node {
    /// `id` comes from [`new_id`]; `rendezvous` must be subscribed to [`topics`].
    pub fn new(name: &str, key: Identity, list: Allowlist, ip: IpAddr, id: String, rendezvous: Vec<Box<dyn Rendezvous>>) -> Result<Node, String> {
        check_allowlist(&list, name, &key)?;
        Ok(Node {
            name: name.into(),
            key,
            room: room(&list),
            list,
            ip,
            id,
            rendezvous,
            peers: HashMap::new(),
            pinged: HashMap::new(),
            announced: None,
            started: Instant::now(),
            boot: now_ms(),
            seq: 0,
            status: None,
            beat_at: None,
            seen: BTreeMap::new(),
        })
    }

    /// What this machine tells the others; `None` stops its beats, so a stuck
    /// status source reads as offline rather than as healthy.
    pub fn set_status(&mut self, status: Option<Map<String, Value>>) {
        if status != self.status {
            self.status = status;
            self.beat_at = None;
        }
    }

    pub fn connected(&self, machine: &str) -> bool {
        self.peers.values().any(|p| p.proven && p.hi.as_ref().is_some_and(|h| h.0 == machine))
    }

    /// Connections, including ones that have proven nothing yet.
    pub fn connections(&self) -> usize {
        self.peers.len()
    }

    /// For the view file: what each other machine last said, and when.
    pub fn view(&self) -> Value {
        let machines: Map<String, Value> = self
            .list
            .keys()
            .filter(|m| **m != self.name)
            .map(|m| {
                let seen = self.seen.get(m);
                let entry = json!({
                    "connected": self.connected(m),
                    "received_ms": seen.map(|s| s.received_ms),
                    "beat": seen.map(|s| &s.body),
                });
                (m.clone(), entry)
            })
            .collect();
        json!({ "written_ms": now_ms(), "machine": self.name, "machines": machines })
    }

    fn publish(&mut self, topic: &str, message: &Value) {
        let text = message.to_string();
        self.rendezvous.iter_mut().for_each(|r| r.publish(topic, &text));
    }

    /// One turn of the loop.
    pub fn step(&mut self) {
        let messages: Vec<_> = self.rendezvous.iter_mut().flat_map(|r| r.poll()).collect();
        let every = if self.started.elapsed() < FAST_FOR { ANNOUNCE_FAST } else { ANNOUNCE_SLOW };
        if self.announced.is_none_or(|t| t.elapsed() >= every) {
            self.announced = Some(Instant::now());
            let root = self.room.root_topic();
            self.publish(&root, &json!({ "peerId": self.id }));
        }
        for (topic, text) in messages {
            self.on_signal(&topic, &text);
        }
        let ids: Vec<String> = self.peers.keys().cloned().collect();
        for id in ids {
            self.drive(&id);
        }
        if self.beat_at.is_none_or(|t| t.elapsed() >= BEAT_EVERY) {
            self.beat_at = Some(Instant::now());
            self.beat();
        }
        self.peers.retain(|_, p| !p.conn.is_dead() && !p.conn.bundle_closed() && (p.proven || p.since.elapsed() < SETUP_TIMEOUT));
    }

    // ---- meeting; everything here comes from a public broker ----

    fn on_signal(&mut self, topic: &str, text: &str) {
        let mine = topic == self.room.peer_topic(&self.id);
        if text.len() > trystero::MAX_SIGNAL_CHARS || (!mine && topic != self.room.root_topic()) {
            return;
        }
        let Ok(m) = serde_json::from_str::<Value>(text) else { return };
        let field = |k: &str| m.get(k).and_then(Value::as_str);
        let Some(id) = field("peerId").filter(|p| valid_peer_id(p) && *p != self.id) else { return };
        match (field("offer"), field("answer"), field("offerId").filter(|o| !o.is_empty() && o.len() <= 64)) {
            (Some(sealed), None, Some(offer_id)) if mine => self.on_offer(id, offer_id, sealed),
            (None, Some(sealed), Some(offer_id)) if mine => self.on_answer(id, offer_id, sealed),
            (None, None, None) => self.on_presence(id),
            _ => {}
        }
    }

    /// The lower id offers; the higher one says it is here, so the offer comes now.
    fn on_presence(&mut self, id: &str) {
        if self.peers.contains_key(id) || self.peers.len() >= MAX_CONNS {
            return;
        }
        if self.id.as_str() < id {
            let Ok((conn, sdp, pending)) = Conn::offer_on(BOARD_CHANNEL, self.ip) else { return };
            let offer_id = nonce();
            let Some(sealed) = self.room.seal("offer", &self.id, &offer_id, &sdp) else { return };
            let topic = self.room.peer_topic(id);
            self.publish(&topic, &json!({ "peerId": self.id, "offerId": offer_id, "offer": sealed }));
            let mut p = Peer::new(conn, offer_id, &sdp);
            p.pending = Some(pending);
            self.peers.insert(id.into(), p);
            return;
        }
        self.pinged.retain(|_, t| t.elapsed() < Duration::from_secs(1));
        if self.pinged.len() < MAX_CONNS && !self.pinged.contains_key(id) {
            self.pinged.insert(id.into(), Instant::now());
            let topic = self.room.peer_topic(id);
            self.publish(&topic, &json!({ "peerId": self.id }));
        }
    }

    fn on_offer(&mut self, id: &str, offer_id: &str, sealed: &str) {
        if id > self.id.as_str() {
            return;
        }
        if let Some(p) = self.peers.get(id) {
            if p.offer_id == offer_id {
                // Sent again, or through a second broker.
                let answer = p.answer.clone();
                return answer.into_iter().for_each(|a| self.send_answer(id, offer_id, &a));
            }
            if p.proven {
                return;
            }
        } else if self.peers.len() >= MAX_CONNS {
            return;
        }
        let Some(offer) = self.room.open("offer", id, offer_id, sealed) else { return };
        let Ok((conn, answer)) = Conn::answer_on(BOARD_CHANNEL, &offer, self.ip, None) else { return };
        let mut p = Peer::new(conn, offer_id.into(), &answer);
        p.theirs = fingerprints(&offer);
        p.answer = Some(answer.clone());
        self.peers.insert(id.into(), p);
        self.send_answer(id, offer_id, &answer);
    }

    fn send_answer(&mut self, id: &str, offer_id: &str, answer: &str) {
        let Some(sealed) = self.room.seal("answer", &self.id, offer_id, answer) else { return };
        let topic = self.room.peer_topic(id);
        self.publish(&topic, &json!({ "peerId": self.id, "offerId": offer_id, "answer": sealed }));
    }

    fn on_answer(&mut self, id: &str, offer_id: &str, sealed: &str) {
        let Some(answer) = self.room.open("answer", id, offer_id, sealed) else { return };
        let Some(p) = self.peers.get_mut(id).filter(|p| p.offer_id == offer_id) else { return };
        let Some(pending) = p.pending.take() else { return };
        p.theirs = fingerprints(&answer);
        if p.conn.accept_answer(pending, &answer).is_err() {
            self.peers.remove(id);
        }
    }

    // ---- channel 3 ----

    fn drive(&mut self, id: &str) {
        let Some(p) = self.peers.get_mut(id) else { return };
        for event in p.conn.drive() {
            match event {
                ConnEvent::Open => {
                    let Some(p) = self.peers.get_mut(id) else { return };
                    let hi = json!({ "t": "hi", "m": self.name, "n": p.nonce });
                    p.send(&hi);
                }
                ConnEvent::Bundle { binary, data } => {
                    if binary || self.on_frame(id, &data).is_none() {
                        // Not a peer of ours, or a broken one.
                        self.peers.remove(id);
                        return;
                    }
                }
                ConnEvent::Data(_) | ConnEvent::Candidate(_) => {}
            }
        }
        // Send now what was queued above.
        if let Some(p) = self.peers.get_mut(id) {
            p.conn.flush_channel();
        }
    }

    /// `None` ends the connection.
    fn on_frame(&mut self, id: &str, data: &[u8]) -> Option<()> {
        let p = self.peers.get_mut(id)?;
        p.tokens = (p.tokens + p.counted.elapsed().as_secs_f64()).min(BURST) - 1.0;
        p.counted = Instant::now();
        if data.len() > MAX_FRAME || p.tokens < 0.0 {
            return None;
        }
        let m: Value = serde_json::from_slice(data).ok()?;
        let text = |k: &str| m.get(k).and_then(Value::as_str);
        match text("t")? {
            "hi" if p.hi.is_none() => {
                let (name, nonce) = (text("m")?, text("n").filter(|n| n.len() == 32)?);
                if name == self.name || !self.list.contains_key(name) || p.mine.is_empty() || p.theirs.is_empty() {
                    return None;
                }
                let said = transcript(&self.room, [&self.name, name], [&p.nonce, nonce], [&p.mine, &p.theirs]);
                let proof = json!({ "t": "prove", "s": self.key.sign_hex(said.as_bytes()) });
                p.hi = Some((name.into(), nonce.into()));
                p.send(&proof);
            }
            "prove" if !p.proven => {
                let (name, nonce) = p.hi.clone()?;
                let said = transcript(&self.room, [&name, &self.name], [&nonce, &p.nonce], [&p.theirs, &p.mine]);
                if !verify_hex(self.list.get(&name)?, text("s")?, said.as_bytes()) {
                    return None;
                }
                p.proven = true;
                // A machine has one connection: the newest one it proved.
                self.peers.retain(|other, q| other == id || !q.proven || q.hi.as_ref().is_none_or(|h| h.0 != name));
                self.beat_at = None;
            }
            "beat" if p.proven => {
                let name = p.hi.clone()?.0;
                self.on_beat(&name, text("b")?, text("s")?)?;
            }
            _ => return None,
        }
        Some(())
    }

    fn on_beat(&mut self, name: &str, body: &str, sig: &str) -> Option<()> {
        if !verify_hex(self.list.get(name)?, sig, format!("{BEAT}{body}").as_bytes()) {
            return None;
        }
        let Value::Object(body) = serde_json::from_str(body).ok()? else { return None };
        if body.get("machine")?.as_str()? != name {
            return None;
        }
        let (boot, seq) = (body.get("boot")?.as_u64()?, body.get("seq")?.as_u64()?);
        // An old beat is ignored, not an offence: a restart can overlap the old connection.
        if self.seen.get(name).is_none_or(|s| (boot, seq) > (s.boot, s.seq)) {
            self.seen.insert(name.into(), Seen { boot, seq, received_ms: now_ms(), body });
        }
        Some(())
    }

    fn beat(&mut self) {
        let Some(mut body) = self.status.clone() else { return };
        self.seq += 1;
        body.insert("machine".into(), self.name.clone().into());
        body.insert("boot".into(), self.boot.into());
        body.insert("seq".into(), self.seq.into());
        let body = Value::Object(body).to_string();
        let frame = json!({ "t": "beat", "s": self.key.sign_hex(format!("{BEAT}{body}").as_bytes()), "b": body });
        for p in self.peers.values_mut().filter(|p| p.proven) {
            p.send(&frame);
            p.conn.flush_channel();
        }
    }
}

impl Peer {
    fn new(conn: Conn, offer_id: String, local_sdp: &str) -> Peer {
        Peer {
            conn,
            offer_id,
            pending: None,
            answer: None,
            mine: fingerprints(local_sdp),
            theirs: Vec::new(),
            nonce: nonce(),
            hi: None,
            proven: false,
            since: Instant::now(),
            tokens: BURST,
            counted: Instant::now(),
        }
    }

    /// A peer that stopped reading misses beats; nothing piles up for it.
    fn send(&mut self, frame: &Value) {
        let mut ch = self.conn.channel();
        if ch.writable() {
            let _ = ch.send_text(&frame.to_string());
        }
    }
}

fn nonce() -> String {
    hex_encode(&rand::random::<[u8; 16]>())
}

/// What one side signs: who it is to whom, both nonces and both ends of the encrypted connection, signer first.
fn transcript(room: &Room, names: [&str; 2], nonces: [&str; 2], dtls: [&[String]; 2]) -> String {
    format!("{PROVE}{}", json!([room.room_id, names, nonces, dtls]))
}

/// A fresh address in the room.
pub fn new_id() -> String {
    trystero::Identity::random().peer_id
}

/// What a broker connection for `id` must subscribe to.
pub fn topics(room: &Room, id: &str) -> Vec<String> {
    vec![room.root_topic(), room.peer_topic(id)]
}
