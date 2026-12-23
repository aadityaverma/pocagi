//! Transport-neutral message types.
//!
//! The swarm wire types come from the shared `pocagi-swarm-core` crate and are
//! re-exported here. The types defined below are agent-only (MCP tool calls,
//! authorization and audit); the swarm protocol has no equivalent.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(feature = "desktop")]
pub use pocagi_swarm_core::identity::Identity;
#[cfg(feature = "desktop")]
pub use pocagi_swarm_core::proto::{Cap, Envelope, Kind, Lane, Payload, PeerId, RoomCaps, SealedKey};

/// Who is asking. For stdio this is the local process; for a WebSocket it is
/// whatever the connection gate admitted; for the swarm it will be a peer key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Peer {
    /// Stable identifier (e.g. `stdio`, `ws:127.0.0.1:5555`, later a public key).
    pub id: String,
    /// Human-readable label for audit viewers.
    pub label: String,
}

impl Peer {
    pub fn new(id: impl Into<String>, label: impl Into<String>) -> Self {
        Peer { id: id.into(), label: label.into() }
    }
}

/// Outcome of an authorization check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "snake_case")]
pub enum Decision {
    Allow,
    Deny { reason: String },
}

impl Decision {
    pub fn deny(reason: impl Into<String>) -> Self {
        Decision::Deny { reason: reason.into() }
    }
    pub fn is_allow(&self) -> bool {
        matches!(self, Decision::Allow)
    }
}

/// A tool invocation, independent of the carrying protocol.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolCall {
    pub tool: String,
    #[serde(default)]
    pub args: Value,
}

/// Result of a tool call. `is_error` mirrors MCP's `isError`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolResult {
    pub is_error: bool,
    pub content: Value,
}

impl ToolResult {
    pub fn ok(content: Value) -> Self {
        ToolResult { is_error: false, content }
    }
    pub fn err(message: impl Into<String>) -> Self {
        ToolResult { is_error: true, content: serde_json::json!({ "error": message.into() }) }
    }
}

/// One line of the append-only audit log (JSON Lines).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AuditEntry {
    /// Milliseconds since the Unix epoch.
    pub ts_ms: u64,
    /// Who (peer id and label).
    pub peer: Peer,
    /// What: the tool name.
    pub tool: String,
    /// A bounded, human-readable summary of the arguments (never file bodies).
    pub summary: String,
    /// Working directory (resolved) if the call had one.
    pub cwd: Option<String>,
    pub decision: Decision,
    /// Process exit code when the call ran a process.
    pub exit_code: Option<i32>,
    pub duration_ms: u64,
}

/// Result of `run_command`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommandOutput {
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    /// Output hit the cap; the command was killed and output is cut.
    pub truncated: bool,
    pub output: String,
    pub duration_ms: u64,
}

/// Result of `shell.read`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShellRead {
    pub data: String,
    /// Bytes discarded because the reader fell behind the output cap.
    pub dropped_bytes: u64,
    /// `Some(code)` once the shell has exited.
    pub exited: Option<i32>,
}
