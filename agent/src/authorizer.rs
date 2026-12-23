//! The authorization seam.
//!
//! Every tool call goes through [`Authorizer::check`] before it runs. Lane C2
//! (`policy.rs`, `pairing.rs`) supplies the real implementation: roles, grants
//! bound to a peer key, approval queue. `check` may block while it waits for
//! the owner to approve on the machine itself (rule 1: approval happens
//! outside the browser); the agent calls it from the request thread.
//!
//! `args` is the tool's argument object with `path` / `cwd` already replaced
//! by the jail-resolved absolute path, so a folder-scoped policy can compare
//! against grants without re-resolving symlinks.

use crate::proto::{Decision, Peer};
use serde_json::Value;

pub trait Authorizer: Send + Sync {
    fn check(&self, peer: &Peer, tool: &str, args: &Value) -> Decision;
}

/// Refuses everything. This is what the binary uses until C2's policy is wired in.
pub struct DenyAll;

impl Authorizer for DenyAll {
    fn check(&self, _peer: &Peer, _tool: &str, _args: &Value) -> Decision {
        Decision::deny("no policy configured: all tool calls are refused")
    }
}

/// Allows everything. Tests and local development only; compiled out of
/// release builds unless the `test-util` feature is enabled.
#[cfg(any(test, feature = "test-util"))]
pub struct AllowAll;

#[cfg(any(test, feature = "test-util"))]
impl Authorizer for AllowAll {
    fn check(&self, _peer: &Peer, _tool: &str, _args: &Value) -> Decision {
        Decision::Allow
    }
}
