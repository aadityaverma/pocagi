//! Network transports (lane C4 / plan lane S4).
//!
//! * [`browser`]: the gate for the localhost WebSocket used by a page on the
//!   same machine (origin allowlist, bearer token, Private Network Access).
//! * [`swarm`]: the agent as a native swarm peer; every message signed and
//!   sealed end to end.
//! * [`link`]: what the swarm peer needs from a carrier (the hub WebSocket
//!   today; a libp2p relay can implement the same trait later).
//! * [`secret`]: the per-install token and identity seed.
//!
//! Nothing here can approve a request: transports hand calls to the
//! [`crate::Authorizer`] and only ever hold a `PolicyEngine`, never an
//! `OwnerConsole`.

pub mod browser;
pub mod link;
pub mod secret;
pub mod swarm;
