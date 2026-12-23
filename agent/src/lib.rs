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

pub mod agent;
pub mod audit;
pub mod authorizer;
pub mod carrier;
pub mod exec;
pub mod jail;
pub mod mcp;
pub mod net;
pub mod pairing;
pub mod policy;
pub mod policy_authorizer;
pub mod proto;
pub mod registry;
pub mod seed;
pub mod shell;
pub mod stdio;
pub mod ws;

pub use agent::{Agent, Config};
pub use authorizer::{Authorizer, DenyAll};
pub use policy_authorizer::PolicyAuthorizer;
#[cfg(any(test, feature = "test-util"))]
pub use authorizer::AllowAll;
pub use proto::{Decision, Peer};

#[cfg(test)]
mod tests;
