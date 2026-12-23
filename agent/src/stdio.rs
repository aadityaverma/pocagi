//! MCP over stdio: newline-delimited JSON-RPC on stdin/stdout.
//! The peer is the local process that launched the agent.

use crate::mcp::McpServer;
use crate::proto::Peer;
use std::io::{BufRead, Write};

pub fn serve<R: BufRead, W: Write>(server: &McpServer, input: R, mut output: W) -> std::io::Result<()> {
    let peer = Peer::new("stdio", "local stdio client");
    for line in input.lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        if let Some(resp) = server.handle_text(&peer, &line) {
            writeln!(output, "{resp}")?;
            output.flush()?;
        }
    }
    Ok(())
}
