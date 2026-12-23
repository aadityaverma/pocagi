//! Gate for the localhost WebSocket used by a web page on this machine.
//!
//! A connection needs all of: a loopback client, a loopback `Host` (against
//! DNS rebinding), an `Origin` on the allowlist, and the per-install bearer
//! token. Browsers cannot set headers on a WebSocket, so a page offers the
//! subprotocols `pocagi.v1` and `pocagi.token.<hex>`; native clients may send
//! `Authorization: Bearer <hex>` instead. The token is never put in the URL.

use crate::net::secret::Token;
use crate::policy::{peer_to_hex, PeerKey};
use crate::proto::Peer;
use crate::ws::ConnectionGate;
use std::net::SocketAddr;
use tungstenite::handshake::server::Request;

pub const DEFAULT_ORIGIN: &str = "https://pocagi.com";
pub const SUBPROTOCOL: &str = "pocagi.v1";
const TOKEN_PREFIX: &str = "pocagi.token.";

pub struct BrowserGate {
    origins: Vec<String>,
    token: Token,
    peer_key: Option<PeerKey>,
}

impl BrowserGate {
    /// Allows only [`DEFAULT_ORIGIN`] until dev origins are added.
    pub fn new(token: Token) -> BrowserGate {
        BrowserGate { origins: vec![DEFAULT_ORIGIN.into()], token, peer_key: None }
    }

    /// Add a development origin: exactly `scheme://host[:port]`.
    pub fn allow_origin(mut self, origin: &str) -> Result<BrowserGate, String> {
        let rest = origin.strip_prefix("https://").or_else(|| origin.strip_prefix("http://"));
        match rest {
            Some(r) if !r.is_empty() && !r.contains(['/', '*', '?', '#', '@', ' ', '\r', '\n']) => {
                self.origins.push(origin.to_string());
                Ok(self)
            }
            _ => Err(format!("not an origin (want scheme://host[:port]): {origin:?}")),
        }
    }

    /// The paired key whose grant token holders act under. Without one they are
    /// an unknown peer to `PolicyAuthorizer`, which refuses them.
    pub fn acting_as(mut self, key: PeerKey) -> BrowserGate {
        self.peer_key = Some(key);
        self
    }

    fn allowed(&self, origin: &str) -> bool {
        self.origins.iter().any(|o| o == origin)
    }
}

/// `127.0.0.1`, `[::1]` or `localhost`, with or without a port.
pub(crate) fn loopback_host(host: &str) -> bool {
    let name = match host.rsplit_once(':') {
        Some((n, port)) if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) => n,
        _ => host,
    };
    matches!(name, "127.0.0.1" | "[::1]" | "localhost")
}

/// Exactly one value of `name`, else `None`.
fn single<'a>(request: &'a Request, name: &str) -> Option<&'a str> {
    let mut it = request.headers().get_all(name).iter();
    match (it.next(), it.next()) {
        (Some(v), None) => v.to_str().ok(),
        _ => None,
    }
}

fn offered(request: &Request) -> impl Iterator<Item = &str> {
    request
        .headers()
        .get_all("sec-websocket-protocol")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
}

impl ConnectionGate for BrowserGate {
    // Reasons go to the audit log: they never contain header values other than
    // the (clipped) origin.
    fn admit(&self, remote: SocketAddr, request: &Request) -> Result<Peer, String> {
        if !remote.ip().is_loopback() {
            return Err("non-loopback client".into());
        }
        if !single(request, "host").is_some_and(loopback_host) {
            return Err("host header is not a loopback name".into());
        }
        let Some(origin) = single(request, "origin") else {
            return Err("missing or repeated origin".into());
        };
        if !self.allowed(origin) {
            return Err(format!("origin not allowed: {:?}", origin.chars().take(100).collect::<String>()));
        }
        let bearer = single(request, "authorization").and_then(|v| v.strip_prefix("Bearer "));
        let Some(token) = offered(request).find_map(|p| p.strip_prefix(TOKEN_PREFIX)).or(bearer) else {
            return Err("missing token".into());
        };
        if !self.token.matches(token) {
            return Err("wrong token".into());
        }
        let id = match &self.peer_key {
            Some(k) => format!("key:{}", peer_to_hex(k)),
            None => format!("ws-token:{remote}"),
        };
        Ok(Peer::new(id, format!("browser {origin}")))
    }

    fn preflight(&self, remote: SocketAddr, origin: &str, host: &str) -> bool {
        remote.ip().is_loopback() && loopback_host(host) && self.allowed(origin)
    }

    fn subprotocol(&self, request: &Request) -> Option<&'static str> {
        offered(request).any(|p| p == SUBPROTOCOL).then_some(SUBPROTOCOL)
    }
}
