//! A small MQTT broker on 127.0.0.1.
#![allow(dead_code)]

use pocagi_agent::carrier::mqtt::{packet, parse_publish, string, take_packet};
use std::collections::HashSet;
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tungstenite::{Message, WebSocket};

type Subscribers = Arc<Mutex<Vec<(HashSet<String>, Sender<Vec<u8>>)>>>;

pub fn broker() -> String {
    counting_broker().0
}

/// Also counts who connects.
pub fn counting_broker() -> (String, Arc<AtomicUsize>) {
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
