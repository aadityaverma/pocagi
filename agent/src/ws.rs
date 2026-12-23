//! Localhost WebSocket listener (one JSON-RPC message per text frame).
//!
//! Bound to `127.0.0.1` or `::1` only: [`bind_loopback`] refuses anything else.
//!
//! The [`ConnectionGate`] trait decides whether a connection is admitted and
//! who the peer is. [`crate::net::browser::BrowserGate`] is the one for web
//! pages (origin, token, Private Network Access preflight);
//! [`StrictLocalGate`] admits only local programs that send no `Origin`. Every
//! refusal is written to the audit log.

use crate::mcp::McpServer;
use crate::proto::Peer;
use std::io::{Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::{HeaderValue, StatusCode};
use tungstenite::Message;

pub trait ConnectionGate: Send + Sync {
    /// Admit the connection (returning the peer) or refuse it with a reason.
    fn admit(&self, remote: SocketAddr, request: &Request) -> Result<Peer, String>;

    /// May a page on `origin` make a Private Network Access / CORS preflight?
    fn preflight(&self, _remote: SocketAddr, _origin: &str, _host: &str) -> bool {
        false
    }

    /// Subprotocol to select for an admitted request.
    fn subprotocol(&self, _request: &Request) -> Option<&'static str> {
        None
    }
}

/// Loopback remote address, and no `Origin` header (so not a web page).
pub struct StrictLocalGate;

impl ConnectionGate for StrictLocalGate {
    fn admit(&self, remote: SocketAddr, request: &Request) -> Result<Peer, String> {
        if !remote.ip().is_loopback() {
            return Err("non-loopback client".into());
        }
        if request.headers().contains_key("origin") {
            return Err("browser origins are not accepted by this gate".into());
        }
        Ok(Peer::new(format!("ws:{remote}"), format!("local websocket {remote}")))
    }
}

pub fn bind_loopback(addr: SocketAddr) -> std::io::Result<TcpListener> {
    if addr.ip() != IpAddr::V4(Ipv4Addr::LOCALHOST) && addr.ip() != IpAddr::V6(Ipv6Addr::LOCALHOST) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("refusing to bind {addr}: only 127.0.0.1 and ::1 are allowed"),
        ));
    }
    TcpListener::bind(addr)
}

const MAX_CONNECTIONS: usize = 8;
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_PREFLIGHT_BYTES: usize = 8 * 1024;

/// Accept connections forever (call from a dedicated thread).
pub fn serve(listener: TcpListener, server: McpServer, gate: Arc<dyn ConnectionGate>) {
    let live = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming().flatten() {
        if live.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            live.fetch_sub(1, Ordering::SeqCst);
            refused(&server, stream.peer_addr().ok(), "too many connections");
            continue;
        }
        let (server, gate, live) = (server.clone(), gate.clone(), live.clone());
        std::thread::spawn(move || {
            let _ = handle_conn(stream, &server, gate);
            live.fetch_sub(1, Ordering::SeqCst);
        });
    }
}

fn refused(server: &McpServer, remote: Option<SocketAddr>, reason: &str) {
    let who = remote.map_or_else(|| "ws:unknown".to_string(), |r| format!("ws:{r}"));
    server.agent().audit_refusal(&who, "net.ws", reason);
}

/// Answer an `OPTIONS` preflight. Only an allowed origin gets any CORS header.
fn preflight(mut stream: TcpStream, remote: SocketAddr, server: &McpServer, gate: &dyn ConnectionGate) -> std::io::Result<()> {
    let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    let mut head = Vec::new();
    let mut buf = [0u8; 1024];
    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
        let n = stream.read(&mut buf)?;
        if n == 0 || head.len() + n > MAX_PREFLIGHT_BYTES || Instant::now() > deadline {
            refused(server, Some(remote), "malformed preflight");
            return Ok(());
        }
        head.extend_from_slice(&buf[..n]);
    }
    let head = String::from_utf8_lossy(&head);
    let header = |name: &str| {
        let mut it = head
            .split("\r\n")
            .skip(1)
            .filter_map(|l| l.split_once(':'))
            .filter(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.trim());
        match (it.next(), it.next()) {
            (Some(v), None) => Some(v),
            _ => None,
        }
    };
    let origin = header("origin").unwrap_or("");
    let response = if gate.preflight(remote, origin, header("host").unwrap_or("")) {
        let pna = match header("access-control-request-private-network") {
            Some("true") => "Access-Control-Allow-Private-Network: true\r\n",
            _ => "",
        };
        // `origin` equals an allowlist entry here, so echoing it is safe.
        format!(
            "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: {origin}\r\n{pna}\
             Access-Control-Allow-Methods: GET\r\nAccess-Control-Allow-Headers: authorization\r\n\
             Vary: Origin\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
    } else {
        let shown: String = origin.chars().take(100).collect();
        refused(server, Some(remote), &format!("preflight from a disallowed origin: {shown:?}"));
        "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
    };
    stream.write_all(response.as_bytes())
}

/// Look at the start of the request without consuming it.
fn is_preflight(stream: &TcpStream) -> std::io::Result<bool> {
    const METHOD: &[u8] = b"OPTIONS ";
    let deadline = Instant::now() + HANDSHAKE_TIMEOUT;
    let mut buf = [0u8; 8];
    loop {
        let n = stream.peek(&mut buf)?;
        if n == 0 || !METHOD.starts_with(&buf[..n]) {
            return Ok(false);
        }
        if n == METHOD.len() {
            return Ok(true);
        }
        if Instant::now() > deadline {
            return Ok(false);
        }
        std::thread::sleep(Duration::from_millis(5));
    }
}

// The `Err` type of the handshake callback is tungstenite's.
#[allow(clippy::result_large_err)]
fn handle_conn(stream: TcpStream, server: &McpServer, gate: Arc<dyn ConnectionGate>) -> Result<(), Box<dyn std::error::Error>> {
    let remote = stream.peer_addr()?;
    stream.set_read_timeout(Some(HANDSHAKE_TIMEOUT))?;
    match is_preflight(&stream) {
        Ok(true) => return Ok(preflight(stream, remote, server, gate.as_ref())?),
        Ok(false) => {}
        Err(_) => {
            refused(server, Some(remote), "no request before the handshake timeout");
            return Ok(());
        }
    }
    let outcome: Arc<Mutex<Option<Result<Peer, String>>>> = Arc::default();
    let slot = outcome.clone();
    let accepted = tungstenite::accept_hdr(stream, move |req: &Request, mut resp: Response| {
        match gate.admit(remote, req) {
            Ok(p) => {
                if let Some(s) = gate.subprotocol(req) {
                    resp.headers_mut().insert("sec-websocket-protocol", HeaderValue::from_static(s));
                }
                *slot.lock().unwrap() = Some(Ok(p));
                Ok(resp)
            }
            Err(reason) => {
                *slot.lock().unwrap() = Some(Err(reason));
                // The client learns nothing about why.
                let mut r = ErrorResponse::new(Some("forbidden".into()));
                *r.status_mut() = StatusCode::FORBIDDEN;
                Err(r)
            }
        }
    });
    let peer = match outcome.lock().unwrap().take() {
        Some(Ok(p)) => p,
        Some(Err(reason)) => {
            refused(server, Some(remote), &reason);
            return Ok(());
        }
        None => {
            refused(server, Some(remote), "malformed handshake");
            return Ok(());
        }
    };
    let mut ws = accepted.map_err(|e| e.to_string())?;
    ws.get_ref().set_read_timeout(None)?;
    loop {
        match ws.read()? {
            Message::Text(t) => {
                if let Some(reply) = server.handle_text(&peer, t.as_str()) {
                    ws.send(Message::text(reply))?;
                }
            }
            Message::Close(_) => return Ok(()),
            _ => {}
        }
    }
}
