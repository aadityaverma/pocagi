//! The real shell, when the separate "pocagi Shell" app is there. It has its
//! own Android user, so what it runs cannot reach this app's files. Everything
//! that decides or records stays here; nothing the shell answers is trusted
//! beyond being shown and counted.

use crate::proto::CommandOutput;

pub trait CommandShell: Send + Sync {
    /// Bound and able to take a command now.
    fn connected(&self) -> bool;
    /// Run one command with stdin closed. Blocks until it ends or is killed.
    fn run(&self, command: &str, timeout_ms: u64, max_output: usize) -> Result<CommandOutput, String>;
    /// End every process of the shell. `false` if it did not confirm.
    fn kill_all(&self) -> bool;
}

/// The wire form of a result: `exit timed_out truncated` (exit `-` when there
/// is none, the others `0` or `1`), a newline, then the output. `!` and a
/// reason is a failure.
pub fn parse_result(reply: &str) -> Result<CommandOutput, String> {
    if let Some(why) = reply.strip_prefix('!') {
        return Err(why.to_string());
    }
    let bad = || "the shell's reply was not understood".to_string();
    let (head, output) = reply.split_once('\n').ok_or_else(bad)?;
    let mut fields = head.split(' ');
    let exit = fields.next().ok_or_else(bad)?;
    let exit_code = match exit {
        "-" => None,
        n => Some(n.parse().map_err(|_| bad())?),
    };
    let mut flag = || match fields.next() {
        Some("0") => Ok(false),
        Some("1") => Ok(true),
        _ => Err(bad()),
    };
    let (timed_out, truncated) = (flag()?, flag()?);
    Ok(CommandOutput { exit_code, timed_out, truncated, output: output.to_string(), duration_ms: 0 })
}
