//! Localhost WebSocket listener (one JSON-RPC message per text frame).
//!
//! Bound to loopback only: [`bind_loopback`] refuses anything else.
//!
//! **Seam for lane C4:** the [`ConnectionGate`] trait decides whether a
//! connection is admitted and who the peer is. C4 replaces [`StrictLocalGate`]
//! with one that checks `Origin == https://pocagi.com`, answers Chrome's
//! Private Network Access preflight (`Access-Control-Allow-Private-Network`)
//! and requires a pairing token. Until then the default gate admits only
//! clients that send **no `Origin` header** (i.e. not web pages), so a random
//! website cannot reach the agent through the user's browser.

use crate::mcp::McpServer;
use crate::proto::Peer;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::http::StatusCode;
use tungstenite::Message;

pub trait ConnectionGate: Send + Sync {
    /// Admit the connection (returning the peer) or refuse it with a reason.
    fn admit(&self, remote: SocketAddr, request: &Request) -> Result<Peer, String>;
}

/// Default gate: loopback remote address, and no `Origin` header.
pub struct StrictLocalGate;

impl ConnectionGate for StrictLocalGate {
    fn admit(&self, remote: SocketAddr, request: &Request) -> Result<Peer, String> {
        if !remote.ip().is_loopback() {
            return Err("non-loopback client".into());
        }
        if request.headers().contains_key("origin") {
            return Err("browser origins are not accepted until the C4 gate is installed".into());
        }
        Ok(Peer::new(format!("ws:{remote}"), format!("local websocket {remote}")))
    }
}

pub fn bind_loopback(addr: SocketAddr) -> std::io::Result<TcpListener> {
    if !addr.ip().is_loopback() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("refusing to bind non-loopback address {addr}"),
        ));
    }
    TcpListener::bind(addr)
}

const MAX_CONNECTIONS: usize = 8;

/// Accept connections forever (call from a dedicated thread).
pub fn serve(listener: TcpListener, server: McpServer, gate: Arc<dyn ConnectionGate>) {
    let live = Arc::new(AtomicUsize::new(0));
    for stream in listener.incoming().flatten() {
        if live.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
            live.fetch_sub(1, Ordering::SeqCst);
            continue;
        }
        let (server, gate, live) = (server.clone(), gate.clone(), live.clone());
        std::thread::spawn(move || {
            let _ = handle_conn(stream, &server, gate);
            live.fetch_sub(1, Ordering::SeqCst);
        });
    }
}

fn handle_conn(stream: TcpStream, server: &McpServer, gate: Arc<dyn ConnectionGate>) -> Result<(), Box<dyn std::error::Error>> {
    let remote = stream.peer_addr()?;
    let admitted: Arc<std::sync::Mutex<Option<Peer>>> = Arc::default();
    let slot = admitted.clone();
    let mut ws = tungstenite::accept_hdr(stream, move |req: &Request, resp: Response| {
        match gate.admit(remote, req) {
            Ok(p) => {
                *slot.lock().unwrap() = Some(p);
                Ok(resp)
            }
            Err(reason) => {
                let mut r = ErrorResponse::new(Some(reason));
                *r.status_mut() = StatusCode::FORBIDDEN;
                Err(r)
            }
        }
    })?;
    let peer = admitted.lock().unwrap().take().ok_or("not admitted")?;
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
