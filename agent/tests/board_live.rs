//! The board's live view over real WebRTC on 127.0.0.1, with a broker on 127.0.0.1.
//! The attacker here knows everything but a machine key: the public keys, so the room too.

mod common;

use common::broker;
use pocagi_agent::board::{new_id, now_ms, room, topics, Allowlist, Node, BOARD_CHANNEL};
use pocagi_agent::carrier::mqtt::{MqttBroker, Rendezvous};
use pocagi_agent::carrier::rtc::{Conn, ConnEvent};
use pocagi_agent::carrier::trystero::Room;
use pocagi_agent::seed::channel::BundleChannel;
use pocagi_swarm_core::identity::{hex_encode, Identity};
use serde_json::{json, Map, Value};
use std::net::{IpAddr, Ipv4Addr};
use std::time::{Duration, Instant};

const LOCAL: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

fn key(n: u8) -> Identity {
    Identity::from_bytes(&[n; 32])
}

fn public(k: &Identity) -> String {
    hex_encode(&k.public_key_bytes())
}

/// main has key 1, mac key 2.
fn list() -> Allowlist {
    [("main", 1), ("mac", 2)].map(|(m, n)| (m.to_string(), public(&key(n)))).into()
}

fn link(url: &str, room: &Room, id: &str) -> Box<dyn Rendezvous> {
    Box::new(MqttBroker::new(url, topics(room, id)).unwrap())
}

fn node(url: &str, name: &str, n: u8) -> Node {
    let id = new_id();
    let mut node = Node::new(name, key(n), list(), LOCAL, id.clone(), vec![link(url, &room(&list()), &id)]).unwrap();
    node.set_status(status(&format!("{name}-head")));
    node
}

fn status(head: &str) -> Option<Map<String, Value>> {
    json!({ "head": head }).as_object().cloned()
}

fn head<'a>(n: &'a Node, of: &str) -> Option<&'a str> {
    n.seen.get(of)?.body.get("head")?.as_str()
}

fn run(secs: u64, what: &str, mut turn: impl FnMut() -> bool) {
    let end = Instant::now() + Duration::from_secs(secs);
    while !turn() {
        assert!(Instant::now() < end, "timed out: {what}");
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn run_for(millis: u64, mut turn: impl FnMut()) {
    let end = Instant::now() + Duration::from_millis(millis);
    while Instant::now() < end {
        turn();
        std::thread::sleep(Duration::from_millis(2));
    }
}

fn met(a: &mut Node, b: &mut Node) {
    run(20, "both see each other", || {
        a.step();
        b.step();
        head(a, "mac").is_some() && head(b, "main").is_some()
    });
}

#[test]
fn two_machines_meet_and_a_change_arrives_at_once() {
    let url = broker();
    let (mut a, mut b) = (node(&url, "main", 1), node(&url, "mac", 2));
    met(&mut a, &mut b);
    assert_eq!((head(&a, "mac"), head(&b, "main")), (Some("mac-head"), Some("main-head")));
    a.set_status(status("newer"));
    let sent = Instant::now();
    run(3, "the new head", || {
        a.step();
        b.step();
        head(&b, "main") == Some("newer")
    });
    assert!(sent.elapsed() < Duration::from_secs(2), "{:?}", sent.elapsed());
    let view = b.view();
    assert_eq!(view["machines"]["main"]["connected"], true);
    assert_eq!(view["machines"]["main"]["beat"]["machine"], "main");
    assert!(view["machines"].get("mac").is_none(), "a view lists the others");
}

#[test]
fn no_status_means_no_beats() {
    let url = broker();
    let (mut a, mut b) = (node(&url, "main", 1), node(&url, "mac", 2));
    a.set_status(None);
    run(20, "connected", || {
        a.step();
        b.step();
        a.connected("mac") && b.connected("main")
    });
    run_for(500, || {
        a.step();
        b.step();
    });
    assert!(head(&b, "main").is_none());
}

#[test]
fn a_restarted_machine_takes_over_from_its_old_run() {
    let url = broker();
    let (mut a, mut b) = (node(&url, "main", 1), node(&url, "mac", 2));
    met(&mut a, &mut b);
    drop(b);
    let before = now_ms();
    let mut b = node(&url, "mac", 2);
    b.set_status(status("after restart"));
    run(20, "the new run", || {
        a.step();
        b.step();
        head(&a, "mac") == Some("after restart")
    });
    assert!(a.seen["mac"].received_ms >= before);
    run(5, "one connection", || {
        a.step();
        b.step();
        a.connections() == 1
    });
}

#[test]
fn a_machine_off_the_list_or_with_another_key_cannot_start() {
    let start = |name: &str, n| Node::new(name, key(n), list(), LOCAL, new_id(), Vec::new()).err();
    assert!(start("phone", 1).unwrap().contains("not on the allowlist"));
    assert!(start("main", 3).unwrap().contains("different key"));
    let mut twice = list();
    twice.insert("copy".into(), public(&key(1)));
    assert!(Node::new("main", key(1), twice, LOCAL, new_id(), Vec::new()).err().unwrap().contains("twice"));
}

// ---- attackers ----

/// Offers to one node and exposes the raw frames of channel 3.
struct Attacker {
    room: Room,
    me: String,
    link: Box<dyn Rendezvous>,
    conn: Conn,
    offer: Option<String>,
    pending: Option<str0m::change::SdpPendingOffer>,
    open: bool,
    got: Vec<Value>,
}

impl Attacker {
    fn new(url: &str, target: &str) -> Attacker {
        let room = room(&list());
        // The lower id offers.
        let me = std::iter::repeat_with(new_id).find(|id| id.as_str() < target).unwrap();
        let (conn, sdp, pending) = Conn::offer_on(BOARD_CHANNEL, LOCAL).unwrap();
        let link = link(url, &room, &me);
        Attacker { room, me, link, conn, offer: Some(sdp), pending: Some(pending), open: false, got: Vec::new() }
    }

    fn step(&mut self, target: &str) {
        for (_, text) in self.link.poll() {
            let m: Value = serde_json::from_str(&text).unwrap();
            if m["peerId"] != target {
                continue;
            }
            if let Some(sealed) = m["answer"].as_str() {
                let answer = self.room.open("answer", target, "offer1", sealed).unwrap();
                if let Some(p) = self.pending.take() {
                    self.conn.accept_answer(p, &answer).unwrap();
                }
            } else if let Some(sdp) = self.offer.take() {
                let sealed = self.room.seal("offer", &self.me, "offer1", &sdp).unwrap();
                let message = json!({ "peerId": self.me, "offerId": "offer1", "offer": sealed });
                self.link.publish(&self.room.peer_topic(target), &message.to_string());
            }
        }
        for event in self.conn.drive() {
            match event {
                ConnEvent::Open => self.open = true,
                ConnEvent::Bundle { data, .. } => self.got.push(serde_json::from_slice(&data).unwrap()),
                _ => {}
            }
        }
    }

    fn send(&mut self, v: &Value) {
        let _ = self.conn.channel().send_text(&v.to_string());
    }

    fn saw(&self, kind: &str) -> bool {
        self.got.iter().any(|m| m["t"] == kind)
    }
}

/// An id with room below it, so an attacker can offer.
fn high_node(url: &str, name: &str, n: u8) -> Node {
    std::iter::repeat_with(|| node(url, name, n)).find(|n| n.id.as_str() > "5").unwrap()
}

#[test]
fn a_stranger_in_the_room_gets_no_board_data_and_is_not_believed() {
    let url = broker();
    let forged = Identity::from_bytes(&[9; 32]).sign_hex(b"anything");
    let body = json!({ "machine": "mac", "boot": now_ms(), "seq": 1, "head": "forged" }).to_string();
    let hi = json!({ "t": "hi", "m": "mac", "n": "0".repeat(32) });
    let beat = json!({ "t": "beat", "b": body, "s": forged });
    let tries = [
        vec![hi.clone(), json!({ "t": "prove", "s": forged })],
        vec![hi.clone(), beat.clone()],
        vec![beat],
        vec![json!({ "t": "hi", "m": "main", "n": "0".repeat(32) })],
        vec![json!({ "t": "hi", "m": "phone", "n": "0".repeat(32) })],
        vec![json!({ "t": "prove", "s": forged })],
    ];
    for frames in tries {
        let mut a = high_node(&url, "main", 1);
        let target = a.id.clone();
        let mut x = Attacker::new(&url, &target);
        run(20, "the attacker connects", || {
            a.step();
            x.step(&target);
            x.open && x.saw("hi")
        });
        frames.iter().for_each(|f| x.send(f));
        run(10, "it is dropped", || {
            a.step();
            x.step(&target);
            a.connections() == 0
        });
        assert!(!x.saw("beat"), "{frames:?}");
        assert!(a.seen.is_empty() && !a.connected("mac"), "{frames:?}");
    }
}

#[test]
fn a_silent_stranger_gets_nothing_and_times_out() {
    let url = broker();
    let mut a = high_node(&url, "main", 1);
    let target = a.id.clone();
    let mut x = Attacker::new(&url, &target);
    run(20, "the attacker connects", || {
        a.step();
        x.step(&target);
        x.saw("hi")
    });
    run(20, "it is dropped", || {
        a.step();
        x.step(&target);
        a.connections() == 0
    });
    assert!(!x.saw("beat") && !x.saw("prove"));
}

#[test]
fn a_relay_between_two_real_machines_is_caught() {
    // Each machine is on its own broker, so they can only meet through the attacker, who passes every frame on.
    let (url_a, url_b) = (broker(), broker());
    let (mut a, mut b) = (high_node(&url_a, "main", 1), high_node(&url_b, "mac", 2));
    let (ta, tb) = (a.id.clone(), b.id.clone());
    let (mut xa, mut xb) = (Attacker::new(&url_a, &ta), Attacker::new(&url_b, &tb));
    let (mut to_b, mut to_a) = (0, 0);
    run(20, "a relayed proof is refused", || {
        a.step();
        b.step();
        xa.step(&ta);
        xb.step(&tb);
        if xa.open && xb.open {
            xa.got[to_b..].iter().for_each(|m| xb.send(m));
            to_b = xa.got.len();
            xb.got[to_a..].iter().for_each(|m| xa.send(m));
            to_a = xb.got.len();
        }
        assert!(!a.connected("mac") && !b.connected("main"));
        // The attacker stays, so only a refused proof ends a connection this soon after it.
        (xa.saw("prove") || xb.saw("prove")) && a.connections() + b.connections() < 2
    });
    assert!(a.seen.is_empty() && b.seen.is_empty());
    assert!(!xa.saw("beat") && !xb.saw("beat"));
}
