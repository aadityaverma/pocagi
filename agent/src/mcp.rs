//! Minimal MCP (Model Context Protocol) server core: JSON-RPC 2.0 handling,
//! independent of the carrying transport (stdio, WebSocket, later the swarm).

use crate::agent::{tool_definitions, Agent};
use crate::proto::Peer;
use serde_json::{json, Value};
use std::sync::Arc;

pub const PROTOCOL_VERSION: &str = "2025-03-26";

#[derive(Clone)]
pub struct McpServer {
    agent: Arc<Agent>,
}

impl McpServer {
    pub fn new(agent: Arc<Agent>) -> Self {
        McpServer { agent }
    }

    pub fn agent(&self) -> &Arc<Agent> {
        &self.agent
    }

    /// Handle one JSON-RPC message from `peer`. Returns the response, or
    /// `None` for notifications.
    pub fn handle(&self, peer: &Peer, msg: &Value) -> Option<Value> {
        let id = msg.get("id").cloned();
        let method = msg.get("method").and_then(Value::as_str);
        let Some(method) = method else {
            return id.map(|id| error(id, -32600, "invalid request"));
        };
        let Some(id) = id else { return None }; // notification
        let params = msg.get("params").cloned().unwrap_or(Value::Null);
        Some(match method {
            "initialize" => ok(id, json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": { "tools": { "listChanged": false } },
                "serverInfo": { "name": "pocagi-agent", "version": env!("CARGO_PKG_VERSION") },
            })),
            "ping" => ok(id, json!({})),
            "tools/list" => ok(id, json!({ "tools": tool_definitions() })),
            "tools/call" => {
                let Some(name) = params.get("name").and_then(Value::as_str) else {
                    return Some(error(id, -32602, "missing tool name"));
                };
                let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
                let r = self.agent.call(peer, name, &args);
                let text = if r.is_error {
                    r.content.get("error").and_then(Value::as_str).map(str::to_string).unwrap_or_else(|| r.content.to_string())
                } else {
                    r.content.to_string()
                };
                ok(id, json!({
                    "content": [{ "type": "text", "text": text }],
                    "structuredContent": if r.is_error { Value::Null } else { r.content },
                    "isError": r.is_error,
                }))
            }
            _ => error(id, -32601, "method not found"),
        })
    }

    /// Parse a raw text frame and handle it.
    pub fn handle_text(&self, peer: &Peer, text: &str) -> Option<String> {
        match serde_json::from_str::<Value>(text) {
            Ok(v) => self.handle(peer, &v).map(|r| r.to_string()),
            Err(_) => Some(error(Value::Null, -32700, "parse error").to_string()),
        }
    }
}

fn ok(id: Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}
fn error(id: Value, code: i32, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}
