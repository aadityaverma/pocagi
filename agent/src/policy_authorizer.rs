//! Glue between the core's [`Authorizer`] seam (lane C1) and the policy
//! engine (lane C2).
//!
//! The core identifies a caller by [`Peer::id`]; the policy by an Ed25519
//! public key. A peer id that is 64 hex characters (optionally prefixed
//! `key:`) is that key. The stdio transport (`stdio`) is the local process the
//! owner started, so it maps to `local_owner` when one is configured. Any other
//! id is refused.
//!
//! When the policy answers `NeedsApproval`, this waits (blocking the request
//! thread, as the seam allows) until the owner decides outside the browser,
//! or until `approval_timeout` passes, and then redeems the approval. The
//! approval itself never happens here: only an `OwnerConsole` held by the
//! local approval window or the owner's paired device can grant it.

use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::authorizer::Authorizer;
use crate::policy::{self, ApprovalStatus, PeerKey, PolicyEngine, Tool, ToolArgs};
use crate::proto::{Decision, Peer};

pub struct PolicyAuthorizer {
    engine: PolicyEngine,
    local_owner: Option<PeerKey>,
    approval_timeout: Duration,
    poll: Duration,
}

impl PolicyAuthorizer {
    pub fn new(engine: PolicyEngine, local_owner: Option<PeerKey>) -> Self {
        PolicyAuthorizer {
            engine,
            local_owner,
            approval_timeout: Duration::from_secs(120),
            poll: Duration::from_millis(100),
        }
    }

    /// How long a call may wait for the owner before it is refused.
    pub fn with_approval_timeout(mut self, timeout: Duration) -> Self {
        self.approval_timeout = timeout;
        self
    }

    fn key_of(&self, peer: &Peer) -> Option<PeerKey> {
        if peer.id == "stdio" {
            return self.local_owner;
        }
        parse_key(peer.id.strip_prefix("key:").unwrap_or(&peer.id))
    }

    fn wait_and_redeem(&self, id: &str, key: &PeerKey, tool: Tool, args: &ToolArgs) -> Decision {
        let deadline = Instant::now() + self.approval_timeout;
        loop {
            match self.engine.status(id) {
                ApprovalStatus::Approved => {
                    return from_policy(self.engine.redeem(id, key, tool, args));
                }
                ApprovalStatus::Pending if Instant::now() < deadline => std::thread::sleep(self.poll),
                ApprovalStatus::Pending => return Decision::deny("approval timed out"),
                ApprovalStatus::Denied(reason) => return Decision::deny(format!("owner denied: {reason}")),
                ApprovalStatus::TimedOut => return Decision::deny("approval timed out"),
                other => return Decision::deny(format!("approval not usable: {other:?}")),
            }
        }
    }
}

impl Authorizer for PolicyAuthorizer {
    fn check(&self, peer: &Peer, tool: &str, args: &Value) -> Decision {
        let Some(key) = self.key_of(peer) else {
            return Decision::deny("unknown peer: no paired key");
        };
        let Some(tool) = Tool::from_name(tool) else {
            return Decision::deny(format!("unknown tool: {tool}"));
        };
        let targs = tool_args(tool, args);
        match self.engine.check(&key, tool, &targs) {
            policy::Decision::NeedsApproval(id) => self.wait_and_redeem(&id, &key, tool, &targs),
            d => from_policy(d),
        }
    }
}

fn from_policy(d: policy::Decision) -> Decision {
    match d {
        policy::Decision::Allow => Decision::Allow,
        policy::Decision::Deny(reason) => Decision::deny(reason),
        policy::Decision::NeedsApproval(_) => Decision::deny("approval still required"),
    }
}

/// The policy's view of a call. `path` and `cwd` arrive already jail-resolved
/// by the core, so they are absolute.
fn tool_args(tool: Tool, args: &Value) -> ToolArgs {
    let s = |k: &str| args.get(k).and_then(Value::as_str).map(str::to_owned);
    let command = match tool {
        Tool::ShellWrite => s("data"),
        _ => s("command"),
    };
    ToolArgs {
        cwd: s("cwd").map(PathBuf::from),
        paths: s("path").map(PathBuf::from).into_iter().collect(),
        command,
        why: s("why"),
    }
}

fn parse_key(hex: &str) -> Option<PeerKey> {
    if hex.len() != 64 {
        return None;
    }
    let mut key = [0u8; 32];
    for (i, byte) in key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(hex.get(2 * i..2 * i + 2)?, 16).ok()?;
    }
    Some(key)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::{Approver, GrantSpec, ManualClock, Policy, PolicyConfig, Role};
    use serde_json::json;
    use std::sync::Arc;

    const OWNER: PeerKey = [1; 32];
    const OPERATOR: PeerKey = [2; 32];

    fn hex(k: &PeerKey) -> String {
        k.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn setup() -> (PolicyAuthorizer, crate::policy::OwnerConsole) {
        let (engine, console) = Policy::new(PolicyConfig::default(), Arc::new(ManualClock::new(1_000)));
        console.add_grant(GrantSpec::new(OWNER, Role::Owner), "test").unwrap();
        let mut op = GrantSpec::new(OPERATOR, Role::Operator);
        op.folders = vec![PathBuf::from("/tmp/pocagi-jail")];
        console.add_grant(op, "test").unwrap();
        let authz = PolicyAuthorizer::new(engine, Some(OWNER)).with_approval_timeout(Duration::from_secs(5));
        (authz, console)
    }

    #[test]
    fn parses_hex_keys_and_refuses_others() {
        assert_eq!(parse_key(&hex(&OWNER)), Some(OWNER));
        assert_eq!(parse_key("zz"), None);
        assert_eq!(parse_key(&"g".repeat(64)), None);
    }

    #[test]
    fn unknown_peer_and_unknown_tool_are_denied() {
        let (authz, _c) = setup();
        let stranger = Peer::new("ws:127.0.0.1:5555", "stranger");
        assert!(!authz.check(&stranger, "system_info", &json!({})).is_allow());
        let owner = Peer::new(hex(&OWNER), "owner");
        assert!(!authz.check(&owner, "rm_everything", &json!({})).is_allow());
    }

    #[test]
    fn stdio_is_the_local_owner_only_when_configured() {
        let (authz, _c) = setup();
        let stdio = Peer::new("stdio", "local");
        assert!(authz.check(&stdio, "system_info", &json!({})).is_allow());

        let (engine, _c2) = Policy::new(PolicyConfig::default(), Arc::new(ManualClock::new(1_000)));
        let no_owner = PolicyAuthorizer::new(engine, None);
        assert!(!no_owner.check(&stdio, "system_info", &json!({})).is_allow());
    }

    #[test]
    fn a_command_waits_for_the_owner_then_runs_once_approved() {
        let (authz, console) = setup();
        let op = Peer::new(format!("key:{}", hex(&OPERATOR)), "operator");
        let args = json!({"command": "echo hi", "cwd": "/tmp/pocagi-jail"});
        let console = Arc::new(console);
        let approver = {
            let console = console.clone();
            std::thread::spawn(move || {
                for _ in 0..50 {
                    if let Some(p) = console.pending().first() {
                        console.approve(&p.id, Approver::LocalWindow).unwrap();
                        return true;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                false
            })
        };
        let d = authz.check(&op, "run_command", &args);
        assert!(approver.join().unwrap(), "the request reached the owner's queue");
        assert!(d.is_allow(), "approved command is allowed: {d:?}");
    }

    #[test]
    fn a_denied_or_unanswered_command_is_refused() {
        let (authz, console) = setup();
        let authz = authz.with_approval_timeout(Duration::from_millis(300));
        let op = Peer::new(hex(&OPERATOR), "operator");
        let args = json!({"command": "echo hi", "cwd": "/tmp/pocagi-jail"});
        assert!(!authz.check(&op, "run_command", &args).is_allow(), "no answer times out");

        let console = Arc::new(console);
        let denier = {
            let console = console.clone();
            std::thread::spawn(move || {
                for _ in 0..50 {
                    if let Some(p) = console.pending().first() {
                        console.deny(&p.id, Approver::LocalWindow, "no").unwrap();
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
            })
        };
        let authz = authz.with_approval_timeout(Duration::from_secs(5));
        let d = authz.check(&op, "run_command", &args);
        denier.join().unwrap();
        assert!(!d.is_allow(), "owner denial is a refusal: {d:?}");
    }
}
