//! The agent's Trystero code against the installed Trystero itself, over stdio:
//! peer ids, topics, SDP encryption, action frames and the identity handshake.
//! Skipped where `npm install` has not been run.

use pocagi_agent::carrier::trystero::{self, decode_action, encode_action, Body, Identity, Responder, Room};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Command, Stdio};

fn hex(bytes: &[u8]) -> String {
    pocagi_agent::policy::hex_encode(bytes)
}

#[test]
fn the_installed_trystero_accepts_the_agent() {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    if !root.join("../node_modules/@trystero-p2p/core/dist").is_dir() {
        eprintln!("skipped: no node_modules/@trystero-p2p");
        return;
    }
    let mut child = Command::new("node")
        .arg(root.join("tests/trystero_peer.mjs"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("node");
    let mut to = child.stdin.take().unwrap();
    let mut from = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut read = || -> Value { serde_json::from_str(&from.next().expect("node closed").unwrap()).unwrap() };
    let mut write = |v: Value| writeln!(to, "{v}").unwrap();

    let me = Identity::random();
    // Ids start high only so that pages offer; any id must work here.
    let room = Room::new(trystero::APP_ID, "interop");
    let offer = "v=0\r\na=fingerprint:sha-256 AA:BB\r\n";
    let answer = "v=0\r\na=fingerprint:sha-256 CC:DD\r\n";
    write(json!({ "appId": room.app_id, "roomId": room.room_id, "agentId": me.peer_id, "localSdp": offer, "remoteSdp": answer }));
    let hello = read();
    let page = hello["peerId"].as_str().unwrap().to_string();
    assert!(trystero::valid_peer_id(&page) && page < me.peer_id);
    assert_eq!(hello["root"], room.root_topic());
    assert_eq!(hello["self"], room.peer_topic(&page));
    assert_eq!(hello["agentTopic"], room.peer_topic(&me.peer_id));
    assert_eq!(room.open("offer", &page, "oid1", hello["sealedOffer"].as_str().unwrap()).as_deref(), Some(offer));
    assert_eq!(room.open("offer", &page, "oid2", hello["sealedOffer"].as_str().unwrap()), None);
    write(json!({ "sealedAnswer": room.seal("answer", &me.peer_id, "oid1", answer).unwrap() }));
    assert_eq!(read()["answer"], answer);

    let mut responder = Responder::new(&page, answer, offer);
    let mut verified = false;
    let mut said = None;
    while !verified || said.is_none() {
        let message = read();
        if let Some(user) = message["verified"].as_str() {
            said = Some(user.to_string());
            continue;
        }
        let frame = pocagi_agent::policy::hex_decode(message["frame"].as_str().unwrap_or_else(|| panic!("{message}"))).unwrap();
        let (kind, body) = decode_action(&frame).expect("a one-frame action");
        if kind != trystero::HANDSHAKE_DATA {
            continue;
        }
        let Body::Json(msg) = body else { panic!("handshake data is JSON") };
        if let Some(reply) = responder.step1(&me, &room, &msg) {
            let f = encode_action(trystero::HANDSHAKE_DATA, &Body::Json(reply)).unwrap();
            write(json!({ "frame": hex(&f) }));
        } else {
            assert!(responder.step3(&msg), "step 3 verifies");
            verified = true;
        }
    }
    assert_eq!(said.as_deref(), Some(me.user_id.as_str()));
    let f = encode_action(trystero::HANDSHAKE_READY, &Body::Text(String::new())).unwrap();
    write(json!({ "frame": hex(&f) }));
    assert_eq!(read(), json!({ "ready": "" }));
    assert!(child.wait().unwrap().success());
}
