//! pocagi companion agent core.
//!
//! An MCP server (stdio, a loopback-only WebSocket and the swarm, see [`net`]) that gives an
//! authorised peer PTY shells, one-shot commands and file tools, with limits,
//! a kill switch and an audit log.
//!
//! **Security model.** Every call passes through an [`authorizer::Authorizer`]
//! (approval happens outside the browser); [`PolicyAuthorizer`] plugs in the
//! role and grant policy of [`policy`]. The
//! folder jail ([`jail`]) guards against *mistakes* by structured tools and
//! sets the starting directory of shells; it is **not a security boundary**
//! for a full shell. There is no autostart and no install step.
//!
//! The `desktop` feature (default) holds the PTY shells, the MCP server and the
//! transports. Without it the crate is the library the Android app builds on; it runs no programs.

#[cfg(feature = "desktop")]
pub mod agent;
pub mod approval;
pub mod audit;
pub mod authorizer;
#[cfg(feature = "desktop")]
pub mod board;
#[cfg(feature = "desktop")]
pub mod carrier;
#[cfg(feature = "desktop")]
pub mod exec;
pub mod jail;
pub mod keyguard;
pub mod mobile;
#[cfg(feature = "desktop")]
pub mod mcp;
#[cfg(feature = "desktop")]
pub mod net;
pub mod pairing;
pub mod policy;
pub mod policy_authorizer;
pub mod proto;
#[cfg(feature = "desktop")]
pub mod registry;
pub mod seed;
#[cfg(feature = "desktop")]
pub mod shell;
#[cfg(feature = "desktop")]
pub mod stdio;
#[cfg(feature = "desktop")]
pub mod ws;

#[cfg(feature = "desktop")]
pub use agent::{Agent, Config};
pub use authorizer::{Authorizer, DenyAll};
pub use policy_authorizer::PolicyAuthorizer;
#[cfg(any(test, feature = "test-util"))]
pub use authorizer::AllowAll;
pub use proto::{Decision, Peer};

#[cfg(all(test, feature = "desktop"))]
mod tests;
