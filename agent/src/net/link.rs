//! Carriers for the swarm peer.
//!
//! A carrier moves opaque text frames; it sees only signed envelopes whose
//! payloads are sealed. [`HubLink`] is the hub WebSocket. A libp2p relay link
//! can be added by implementing [`SwarmLink`]; nothing else changes.

use std::io::{Error, ErrorKind};
use std::net::TcpStream;
use std::time::Duration;
use tungstenite::protocol::WebSocketConfig;
use tungstenite::stream::MaybeTlsStream;
use tungstenite::{Message, WebSocket};

/// Largest frame the hub relays (`server/app.ts`).
pub const MAX_FRAME_BYTES: usize = 256 * 1024;

/// How long [`SwarmLink::recv`] may block.
pub const POLL: Duration = Duration::from_millis(20);

pub trait SwarmLink {
    fn send(&mut self, frame: &str) -> std::io::Result<()>;
    /// The next frame, or `None` if nothing arrived within about [`POLL`].
    /// An error means the link is dead and should be replaced.
    fn recv(&mut self) -> std::io::Result<Option<String>>;
}

pub struct HubLink(WebSocket<MaybeTlsStream<TcpStream>>);

/// `wss://` anywhere; plain `ws://` only to this machine.
pub fn check_url(url: &str) -> Result<(), String> {
    if url.starts_with("wss://") {
        return Ok(());
    }
    let host = url.strip_prefix("ws://").and_then(|r| r.split(['/', '?']).next());
    match host {
        Some(h) if crate::net::browser::loopback_host(h) => Ok(()),
        _ => Err("hub url must be wss:// (ws:// is allowed to loopback only)".into()),
    }
}

impl HubLink {
    pub fn connect(url: &str) -> std::io::Result<HubLink> {
        check_url(url).map_err(|e| Error::new(ErrorKind::InvalidInput, e))?;
        let cfg = WebSocketConfig::default().max_message_size(Some(MAX_FRAME_BYTES)).max_frame_size(Some(MAX_FRAME_BYTES));
        // No redirects: a redirect could downgrade to plain ws.
        let (ws, _) = tungstenite::client::connect_with_config(url, Some(cfg), 0).map_err(Error::other)?;
        let tcp = match ws.get_ref() {
            MaybeTlsStream::Plain(s) => s,
            MaybeTlsStream::Rustls(s) => &s.sock,
            _ => return Err(Error::other("unsupported stream")),
        };
        tcp.set_read_timeout(Some(POLL))?;
        tcp.set_write_timeout(Some(Duration::from_secs(10)))?;
        Ok(HubLink(ws))
    }
}

impl SwarmLink for HubLink {
    fn send(&mut self, frame: &str) -> std::io::Result<()> {
        self.0.send(Message::text(frame)).map_err(Error::other)
    }

    fn recv(&mut self) -> std::io::Result<Option<String>> {
        match self.0.read() {
            Ok(Message::Text(t)) => Ok(Some(t.as_str().to_owned())),
            Ok(Message::Close(_)) => Err(Error::new(ErrorKind::ConnectionAborted, "hub closed")),
            Ok(_) => Ok(None),
            Err(tungstenite::Error::Io(e)) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => Ok(None),
            Err(e) => Err(Error::other(e)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_ws_is_loopback_only() {
        for ok in ["wss://pocagi.com/swarm", "ws://127.0.0.1:8787/swarm", "ws://[::1]:1/swarm", "ws://localhost/swarm"] {
            assert!(check_url(ok).is_ok(), "{ok}");
        }
        for bad in ["ws://pocagi.com/swarm", "ws://127.0.0.1.evil.example/swarm", "ws://127.0.0.1@evil.example/", "http://127.0.0.1/", "ws://10.0.0.1/"] {
            assert!(check_url(bad).is_err(), "{bad}");
        }
    }
}
