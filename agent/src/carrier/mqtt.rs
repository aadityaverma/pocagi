//! The signalling medium: Trystero's `mqtt` strategy is publish/subscribe at
//! QoS 0 on a public broker over a WebSocket, so this is that much of MQTT
//! 3.1.1. A message is opaque to the broker apart from its topic.

use crate::net::link::check_url;
use std::io::{Error, ErrorKind};
use std::net::{TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};
use tungstenite::client::IntoClientRequest;
use tungstenite::http::HeaderValue;
use tungstenite::protocol::WebSocketConfig;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

/// Somewhere peers meet: publish to a topic, hear what was published to the
/// topics subscribed to.
pub trait Rendezvous {
    fn publish(&mut self, topic: &str, payload: &str);
    /// What arrived, without blocking for long. Reconnects as needed.
    fn poll(&mut self) -> Vec<(String, String)>;
    /// Disconnect, until the next poll.
    fn close(&mut self) {}
}

/// `DEFAULT_URLS.mqtt` in `src/signal_trystero.js`.
pub const DEFAULT_BROKERS: [&str; 3] =
    ["wss://broker.hivemq.com:8884/mqtt", "wss://broker.emqx.io:8084/mqtt", "wss://test.mosquitto.org:8081/mqtt"];

const MAX_PACKET: usize = 256 * 1024;
const KEEP_ALIVE: Duration = Duration::from_secs(30);
const RETRY: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// One packet: type and flags, then a length of up to 4 base-128 bytes.
pub fn packet(first: u8, body: &[u8]) -> Vec<u8> {
    let mut out = vec![first];
    let mut n = body.len();
    loop {
        let more = n > 127;
        out.push((n % 128) as u8 | if more { 128 } else { 0 });
        n /= 128;
        if !more {
            break;
        }
    }
    out.extend_from_slice(body);
    out
}

/// Take one whole packet off the front of `buf`. `Err` means the stream is bad.
pub fn take_packet(buf: &mut Vec<u8>) -> Result<Option<(u8, Vec<u8>)>, ()> {
    let mut len = 0usize;
    for i in 0..4 {
        let Some(b) = buf.get(1 + i) else { return Ok(None) };
        len |= usize::from(b & 127) << (7 * i);
        if b & 128 == 0 {
            let start = 2 + i;
            if len > MAX_PACKET {
                return Err(());
            }
            if buf.len() < start + len {
                return Ok(None);
            }
            let body = buf[start..start + len].to_vec();
            let first = buf[0];
            buf.drain(..start + len);
            return Ok(Some((first, body)));
        }
    }
    Err(())
}

pub fn string(s: &str) -> Vec<u8> {
    [&(s.len() as u16).to_be_bytes()[..], s.as_bytes()].concat()
}

/// Topic and payload of a QoS 0 PUBLISH body.
pub fn parse_publish(body: &[u8]) -> Option<(String, String)> {
    let n = usize::from(u16::from_be_bytes([*body.first()?, *body.get(1)?]));
    let topic = std::str::from_utf8(body.get(2..2 + n)?).ok()?;
    let payload = std::str::from_utf8(&body[2 + n..]).ok()?;
    Some((topic.into(), payload.into()))
}

struct Session {
    ws: WebSocket<MaybeTlsStream<TcpStream>>,
    buf: Vec<u8>,
    pinged: Instant,
}

impl Session {
    fn connect(url: &str, topics: &[String]) -> std::io::Result<Session> {
        check_url(url).map_err(|e| Error::new(ErrorKind::InvalidInput, e))?;
        let mut request = url.into_client_request().map_err(Error::other)?;
        request.headers_mut().insert("Sec-WebSocket-Protocol", HeaderValue::from_static("mqtt"));
        let host = request.uri().host().ok_or_else(|| Error::other("broker url without a host"))?.to_string();
        let port = request.uri().port_u16().unwrap_or(if url.starts_with("wss:") { 443 } else { 80 });
        let host = host.trim_start_matches('[').trim_end_matches(']');
        let address = (host, port).to_socket_addrs()?.next().ok_or_else(|| Error::other("no address"))?;
        let tcp = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT)?;
        tcp.set_read_timeout(Some(CONNECT_TIMEOUT))?;
        tcp.set_write_timeout(Some(CONNECT_TIMEOUT))?;
        let cfg = WebSocketConfig::default().max_message_size(Some(MAX_PACKET)).max_frame_size(Some(MAX_PACKET));
        let (ws, _) = tungstenite::client_tls_with_config(request, tcp, Some(cfg), None).map_err(Error::other)?;
        let mut s = Session { ws, buf: Vec::new(), pinged: Instant::now() };
        // Clean session, keep-alive 60 s, a random client id.
        let id = format!("pocagi{:016x}", rand::random::<u64>());
        let connect = [&string("MQTT")[..], &[4, 2, 0, 60], &string(&id)].concat();
        s.send(packet(0x10, &connect))?;
        let ack = loop {
            if let Some(p) = take_packet(&mut s.buf).map_err(|()| Error::other("bad packet"))? {
                break p;
            }
            match s.ws.read().map_err(Error::other)? {
                Message::Binary(b) => s.buf.extend_from_slice(&b),
                Message::Close(_) => return Err(Error::other("broker closed")),
                _ => {}
            }
        };
        if ack.0 != 0x20 || ack.1.get(1) != Some(&0) {
            return Err(Error::other("broker refused the connection"));
        }
        let mut subscribe = vec![0, 1];
        for t in topics {
            subscribe.extend(string(t));
            subscribe.push(0);
        }
        s.send(packet(0x82, &subscribe))?;
        let tcp = match s.ws.get_ref() {
            MaybeTlsStream::Plain(t) => t,
            MaybeTlsStream::Rustls(t) => &t.sock,
            _ => return Err(Error::other("unsupported stream")),
        };
        tcp.set_read_timeout(Some(Duration::from_millis(1)))?;
        Ok(s)
    }

    fn send(&mut self, packet: Vec<u8>) -> std::io::Result<()> {
        self.ws.send(Message::binary(packet)).map_err(Error::other)
    }

    fn poll(&mut self) -> std::io::Result<Vec<(String, String)>> {
        if self.pinged.elapsed() >= KEEP_ALIVE {
            self.pinged = Instant::now();
            self.send(packet(0xc0, &[]))?;
        }
        let mut out = Vec::new();
        for _ in 0..64 {
            match self.ws.read() {
                Ok(Message::Binary(b)) => self.buf.extend_from_slice(&b),
                Ok(Message::Close(_)) => return Err(Error::other("broker closed")),
                Ok(_) => {}
                Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => break,
                Err(e) => return Err(Error::other(e)),
            }
            while let Some((first, body)) = take_packet(&mut self.buf).map_err(|()| Error::other("bad packet"))? {
                if first & 0xf6 == 0x30 {
                    out.extend(parse_publish(&body));
                }
            }
        }
        Ok(out)
    }
}

pub struct MqttBroker {
    url: String,
    topics: Vec<String>,
    session: Option<Session>,
    retry_at: Instant,
}

impl MqttBroker {
    /// Connects on the first [`poll`](Rendezvous::poll). `wss://`, or `ws://`
    /// to this machine.
    pub fn new(url: &str, topics: Vec<String>) -> Result<MqttBroker, String> {
        check_url(url)?;
        Ok(MqttBroker { url: url.into(), topics, session: None, retry_at: Instant::now() })
    }

    fn drop_session(&mut self, why: std::io::Error) {
        eprintln!("signalling {}: {why}", self.url);
        self.session = None;
        self.retry_at = Instant::now() + RETRY;
    }
}

impl Rendezvous for MqttBroker {
    fn close(&mut self) {
        self.session = None;
        self.retry_at = Instant::now();
    }

    fn publish(&mut self, topic: &str, payload: &str) {
        let Some(s) = self.session.as_mut() else { return };
        let body = [&string(topic)[..], payload.as_bytes()].concat();
        if let Err(e) = s.send(packet(0x30, &body)) {
            self.drop_session(e);
        }
    }

    fn poll(&mut self) -> Vec<(String, String)> {
        if self.session.is_none() {
            if Instant::now() < self.retry_at {
                return Vec::new();
            }
            match Session::connect(&self.url, &self.topics) {
                Ok(s) => self.session = Some(s),
                Err(e) => self.drop_session(e),
            }
        }
        match self.session.as_mut().map(Session::poll) {
            Some(Ok(messages)) => messages,
            Some(Err(e)) => {
                self.drop_session(e);
                Vec::new()
            }
            None => Vec::new(),
        }
    }
}
