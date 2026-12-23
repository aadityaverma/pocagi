//! Loopback only: a small MQTT broker on 127.0.0.1, the agent's carrier and a
//! test peer doing what a page does (Trystero offerer and initiator, then the
//! "bundle" protocol), over real WebRTC on 127.0.0.1.

use pocagi_agent::audit::AuditLog;
use pocagi_agent::carrier::mqtt::{packet, parse_publish, string, take_packet, MqttBroker, Rendezvous};
use pocagi_agent::carrier::rtc::{Conn, ConnEvent};
use pocagi_agent::carrier::trystero::{self, decode_action, encode_action, initiator, Body, Identity, Room, HANDSHAKE_DATA, HANDSHAKE_READY};
use pocagi_agent::carrier::{Carrier, CarrierConfig};
use pocagi_agent::policy::{ManualClock, OwnerConsole, Policy, PolicyConfig, PolicyEngine};
use pocagi_agent::seed::channel::BundleChannel;
use pocagi_agent::seed::manifest::{sha256_hex, ReleaseKey, CHUNK_SIZE};
use pocagi_agent::seed::origin::OriginClient;
use pocagi_agent::seed::store::ChunkStore;
use pocagi_agent::seed::{SeedConfig, Seeder, UploadSlots};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::net::{IpAddr, Ipv4Addr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::{Message, WebSocket};

const LOCAL: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);
/// The clock of the JS vectors: 2026-12-23T12:00:00Z.
const NOW: u64 = 1_798_027_200_000;

// ---- broker ----

type Subscribers = Arc<Mutex<Vec<(HashSet<String>, Sender<Vec<u8>>)>>>;

fn broker() -> String {
    counting_broker().0
}

/// Also counts who connects.
fn counting_broker() -> (String, Arc<AtomicUsize>) {
    let connections = Arc::new(AtomicUsize::new(0));
    let count = connections.clone();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("ws://{}/mqtt", listener.local_addr().unwrap());
    let subs = Subscribers::default();
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let subs = subs.clone();
            count.fetch_add(1, Ordering::SeqCst);
            std::thread::spawn(move || serve(stream, subs));
        }
    });
    (url, connections)
}

#[allow(clippy::result_large_err)]
fn accept(stream: TcpStream) -> Option<WebSocket<TcpStream>> {
    use tungstenite::handshake::server::{Request, Response};
    tungstenite::accept_hdr(stream, |_: &Request, mut response: Response| {
        response.headers_mut().insert("Sec-WebSocket-Protocol", "mqtt".parse().unwrap());
        Ok(response)
    })
    .ok()
}

fn serve(stream: TcpStream, subs: Subscribers) {
    let Some(mut ws) = accept(stream) else { return };
    ws.get_ref().set_read_timeout(Some(Duration::from_millis(2))).unwrap();
    let (tx, rx) = channel();
    let index = {
        let mut s = subs.lock().unwrap();
        s.push((HashSet::new(), tx));
        s.len() - 1
    };
    let mut buf = Vec::new();
    loop {
        while let Ok(out) = rx.try_recv() {
            if ws.send(Message::binary(out)).is_err() {
                return;
            }
        }
        match ws.read() {
            Ok(Message::Binary(b)) => buf.extend_from_slice(&b),
            Ok(Message::Close(_)) => return,
            Ok(_) => {}
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
            Err(_) => return,
        }
        while let Ok(Some((first, body))) = take_packet(&mut buf) {
            let mut s = subs.lock().unwrap();
            match first >> 4 {
                1 => drop(s[index].1.send(vec![0x20, 2, 0, 0])),
                3 => {
                    let (topic, payload) = parse_publish(&body).unwrap();
                    let again = [&string(&topic)[..], payload.as_bytes()].concat();
                    for (topics, to) in s.iter() {
                        if topics.contains(&topic) {
                            let _ = to.send(packet(0x30, &again));
                        }
                    }
                }
                8 => {
                    let mut at = 2;
                    while at + 2 < body.len() {
                        let n = usize::from(u16::from_be_bytes([body[at], body[at + 1]]));
                        s[index].0.insert(String::from_utf8(body[at + 2..at + 2 + n].to_vec()).unwrap());
                        at += 3 + n;
                    }
                    let _ = s[index].1.send(vec![0x90, 3, body[0], body[1], 0]);
                }
                _ => {}
            }
        }
    }
}

// ---- the agent ----

struct FixtureOrigin(HashMap<String, Vec<u8>>);

impl OriginClient for FixtureOrigin {
    fn get(&self, path: &str, _max: usize) -> std::io::Result<Vec<u8>> {
        self.0.get(path).cloned().ok_or_else(|| std::io::Error::other("404"))
    }
}

fn fixture(name: &str) -> Value {
    let path = concat!(env!("CARGO_MANIFEST_DIR"), "/../test/fixtures/release/");
    serde_json::from_str(&std::fs::read_to_string(format!("{path}{name}")).unwrap()).unwrap()
}

fn key(name: &str) -> ReleaseKey {
    ReleaseKey::from_hex(fixture("keys.json")["keys"][name]["pk"].as_str().unwrap()).unwrap()
}

/// The release of the JS vectors: a two-chunk file and a small page.
fn chunks() -> Vec<Vec<u8>> {
    let v = fixture("vectors.json");
    let len = v["bigLen"].as_u64().unwrap() as usize;
    let big: Vec<u8> = (0..len).map(|i| ((i * 31 + 7) & 255) as u8).collect();
    let page = pocagi_agent::policy::hex_decode(v["pageHex"].as_str().unwrap()).unwrap();
    vec![big[..CHUNK_SIZE].to_vec(), big[CHUNK_SIZE..].to_vec(), page]
}

fn origin() -> FixtureOrigin {
    let v = fixture("vectors.json");
    let manifest = v["release"]["text"].as_str().unwrap();
    let build = serde_json::from_str::<Value>(manifest).unwrap()["build"].as_str().unwrap().to_string();
    let mut files = HashMap::new();
    files.insert("release/latest.json".to_string(), v["latest"]["text"].as_str().unwrap().into());
    files.insert(format!("release/manifest-{build}.json"), manifest.into());
    for c in chunks() {
        files.insert(format!("release/chunk/{}", sha256_hex(&c)), c);
    }
    FixtureOrigin(files)
}

struct Agent {
    carrier: Carrier,
    owner: OwnerConsole,
    engine: PolicyEngine,
    peer_id: String,
    dir: tempfile::TempDir,
}

/// Holding the fixture release; `granted` and `enabled` are the two switches.
fn agent(url: &str, room: &Room, enabled: bool, granted: bool) -> Agent {
    let dir = tempfile::tempdir().unwrap();
    let (engine, owner) = Policy::new(PolicyConfig::default(), Arc::new(ManualClock::new(NOW / 1000)));
    let audit = Arc::new(AuditLog::open(dir.path().join("audit.jsonl")).unwrap());
    let store = ChunkStore::open(dir.path().join("seed")).unwrap();
    let mut cfg = SeedConfig::new(vec![key("release_A")]);
    cfg.rotation_keys = vec![key("rotation_A")];
    cfg.enabled = true;
    // Fill the store with everything on, then set the switches under test.
    owner.set_seeding(true, "test");
    let mut seeder = Seeder::new(cfg, store, engine.clone(), audit.clone(), UploadSlots::default()).with_clock(|| NOW);
    seeder.sync(&origin()).unwrap();
    if !enabled {
        let mut off = SeedConfig::new(vec![key("release_A")]);
        off.enabled = false;
        let store = ChunkStore::open(dir.path().join("seed")).unwrap();
        seeder = Seeder::new(off, store, engine.clone(), audit, UploadSlots::default()).with_clock(|| NOW);
    }
    owner.set_seeding(granted, "test");
    let me = Identity::random();
    let peer_id = me.peer_id.clone();
    let topics = vec![room.root_topic(), room.peer_topic(&peer_id)];
    let broker: Box<dyn Rendezvous> = Box::new(MqttBroker::new(url, topics).unwrap());
    let cfg = CarrierConfig { room: room.clone(), ip: LOCAL, stun: None };
    Agent { carrier: Carrier::new(cfg, me, vec![broker], seeder), owner, engine, peer_id, dir }
}

impl Agent {
    fn audit(&self) -> String {
        std::fs::read_to_string(self.dir.path().join("audit.jsonl")).unwrap()
    }
}

// ---- the test peer ----

struct Page {
    room: Room,
    me: Identity,
    broker: MqttBroker,
    conn: Option<Conn>,
    pending: Option<str0m::change::SdpPendingOffer>,
    offer: String,
    offer_sent: Option<Instant>,
    step1: Value,
    answer: String,
    open: bool,
    /// The agent's hsready arrived.
    ready: bool,
    announcements_heard: u32,
    texts: VecDeque<Value>,
    frames: Vec<Vec<u8>>,
}

impl Page {
    fn new(url: &str, room: &Room, agent_id: &str) -> Page {
        // The lower id offers.
        let me = loop {
            let id = Identity::random();
            if id.peer_id.as_str() < agent_id {
                break id;
            }
        };
        let topics = vec![room.root_topic(), room.peer_topic(&me.peer_id)];
        Page {
            room: room.clone(),
            me,
            broker: MqttBroker::new(url, topics).unwrap(),
            conn: None,
            pending: None,
            offer: String::new(),
            offer_sent: None,
            step1: Value::Null,
            answer: String::new(),
            open: false,
            ready: false,
            announcements_heard: 0,
            texts: VecDeque::new(),
            frames: Vec::new(),
        }
    }

    fn step(&mut self, agent_id: &str) {
        for (topic, text) in self.broker.poll() {
            let m: Value = serde_json::from_str(&text).unwrap();
            if m["peerId"] != agent_id {
                continue;
            }
            if let Some(sealed) = m["answer"].as_str() {
                let offer_id = m["offerId"].as_str().unwrap();
                let answer = self.room.open("answer", agent_id, offer_id, sealed).expect("the answer decrypts");
                if let Some(pending) = self.pending.take() {
                    self.conn.as_mut().unwrap().accept_answer(pending, &answer).unwrap();
                    self.answer = answer;
                }
            } else {
                if topic == self.room.root_topic() {
                    self.announcements_heard += 1;
                }
                if self.offer_sent.is_none_or(|t| t.elapsed() > Duration::from_secs(2)) && self.answer.is_empty() {
                    self.send_offer(agent_id);
                }
            }
        }
        let Some(conn) = self.conn.as_mut() else { return };
        for event in conn.drive() {
            match event {
                ConnEvent::Open if !self.open => {
                    self.open = true;
                    self.step1 = initiator::step1(&self.me, &self.offer);
                    let frame = encode_action(HANDSHAKE_DATA, &Body::Json(self.step1.clone())).unwrap();
                    conn.send_data(&frame);
                }
                ConnEvent::Data(frame) => match decode_action(&frame) {
                    Some((k, Body::Json(step2))) if k == HANDSHAKE_DATA => {
                        let step3 = initiator::step3(&self.me, &self.room, &self.step1, &step2).expect("step 2 verifies");
                        assert_eq!(step2["dtls"], json!(trystero::fingerprints(&self.answer)));
                        conn.send_data(&encode_action(HANDSHAKE_DATA, &Body::Json(step3)).unwrap());
                        conn.send_data(&encode_action(HANDSHAKE_READY, &Body::Text(String::new())).unwrap());
                    }
                    Some((k, _)) if k == HANDSHAKE_READY => {
                        self.ready = true;
                        // peer.js sends `have` as soon as its channel is open.
                        conn.channel().send_text(r#"{"t":"have","builds":[]}"#).unwrap();
                    }
                    _ => {}
                },
                ConnEvent::Bundle { binary: true, data } => self.frames.push(data),
                ConnEvent::Bundle { data, .. } => self.texts.push_back(serde_json::from_slice(&data).unwrap()),
                _ => {}
            }
        }
    }

    fn send_offer(&mut self, agent_id: &str) {
        let (conn, offer, pending) = Conn::offer(LOCAL).unwrap();
        self.conn = Some(conn);
        self.pending = Some(pending);
        self.offer = offer;
        self.offer_sent = Some(Instant::now());
        let sealed = self.room.seal("offer", &self.me.peer_id, "offer1234567", &self.offer).unwrap();
        let message = json!({ "peerId": self.me.peer_id, "offerId": "offer1234567", "offer": sealed });
        self.broker.publish(&self.room.peer_topic(agent_id), &message.to_string());
    }

    fn send(&mut self, v: Value) {
        self.conn.as_ref().unwrap().channel().send_text(&v.to_string()).unwrap();
    }
}

/// Run both until `done`, or fail after `secs`.
fn run(a: &mut Agent, p: &mut Page, secs: u64, what: &str, mut done: impl FnMut(&Agent, &Page) -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !done(a, p) {
        assert!(Instant::now() < end, "timed out: {what}; heard {} offered {} answered {} open {} ready {} conns {} data-dead {:?}\n{}", p.announcements_heard, p.offer_sent.is_some(), !p.answer.is_empty(), p.open, p.ready, a.carrier.connections(), p.conn.as_ref().map(|c| c.is_dead()), a.audit());
        a.carrier.step();
        p.step(&a.peer_id);
        std::thread::sleep(Duration::from_millis(1));
    }
}

fn connected(url: &str, room: &Room) -> (Agent, Page) {
    let mut a = agent(url, room, true, true);
    let mut p = Page::new(url, room, &a.peer_id);
    run(&mut a, &mut p, 30, "have", |_, p| p.ready && p.texts.iter().any(|m| m["t"] == "have"));
    (a, p)
}

fn text<'a>(p: &'a Page, kind: &str, id: u64) -> Option<&'a Value> {
    p.texts.iter().find(|m| m["t"] == kind && m["id"] == id)
}

#[test]
fn a_page_fetches_a_chunk_over_a_real_data_channel() {
    let url = broker();
    let room = Room::new(trystero::APP_ID, "test-room");
    let (mut a, mut p) = connected(&url, &room);
    let builds = p.texts.iter().find(|m| m["t"] == "have").unwrap()["builds"].clone();
    assert_eq!(builds[0]["build"], "20261223120000");

    let chunk = chunks().remove(0);
    p.send(json!({ "t": "want", "id": 1, "k": "c", "h": sha256_hex(&chunk) }));
    run(&mut a, &mut p, 30, "end", |_, p| text(p, "end", 1).is_some());
    assert_eq!(text(&p, "meta", 1).unwrap()["size"], CHUNK_SIZE);
    assert_eq!(text(&p, "end", 1).unwrap()["n"], 16);
    let mut got = Vec::new();
    for (seq, f) in p.frames.iter().enumerate() {
        assert_eq!(&f[..8], &[[0, 0, 0, 1], (seq as u32).to_be_bytes()].concat()[..]);
        got.extend_from_slice(&f[8..]);
    }
    assert_eq!(got, chunk);
    assert!(a.audit().contains("262144 of 262144 bytes, done"));
}

#[test]
fn pause_all_hangs_up_and_stops_uploads() {
    let url = broker();
    let room = Room::new(trystero::APP_ID, "test-pause");
    let (mut a, mut p) = connected(&url, &room);
    a.owner.pause_all();
    assert!(!a.engine.seeding_allowed());
    p.send(json!({ "t": "want", "id": 1, "k": "c", "h": sha256_hex(&chunks()[0]) }));
    let until = Instant::now() + Duration::from_secs(1);
    run(&mut a, &mut p, 10, "a second of pause", |_, _| Instant::now() > until);
    assert_eq!(a.carrier.connections(), 0);
    assert_eq!(a.carrier.seeder.stats.sent_bytes, 0);
    assert!(p.frames.is_empty());
}

#[test]
fn a_revoke_from_the_page_stops_the_build_being_served() {
    let url = broker();
    let room = Room::new(trystero::APP_ID, "test-revoke");
    let (mut a, mut p) = connected(&url, &room);
    let records = fixture("records.json");
    // Record 2 skips number 1, which this agent has no origin to fetch from.
    p.send(json!({ "t": "announce", "msg": records["keyrot"] }));
    p.send(json!({ "t": "announce", "msg": records["revoke"] }));
    p.texts.clear();
    run(&mut a, &mut p, 20, "withdrawn", |_, p| p.texts.iter().any(|m| m["t"] == "have" && m["builds"] == json!([])));
    p.send(json!({ "t": "want", "id": 7, "k": "c", "h": sha256_hex(&chunks()[0]) }));
    run(&mut a, &mut p, 20, "none", |_, p| text(p, "none", 7).is_some());
    assert!(p.frames.is_empty());
}

#[test]
fn seeding_off_answers_nobody() {
    for (enabled, granted) in [(false, true), (true, false), (false, false)] {
        let (url, connections) = counting_broker();
        let room = Room::new(trystero::APP_ID, "test-off");
        let mut a = agent(&url, &room, enabled, granted);
        let mut p = Page::new(&url, &room, &a.peer_id);
        let until = Instant::now() + Duration::from_millis(300);
        run(&mut a, &mut p, 10, "subscribe", |_, _| Instant::now() > until);
        p.send_offer(&a.peer_id);
        let until = Instant::now() + Duration::from_millis(700);
        run(&mut a, &mut p, 10, "quiet", |_, _| Instant::now() > until);
        assert_eq!((p.announcements_heard, a.carrier.connections()), (0, 0), "enabled {enabled}, granted {granted}");
        assert!(p.answer.is_empty());
        assert_eq!(connections.load(Ordering::SeqCst), 1, "only the test peer reached the broker");
    }
}
