# pocagi-agent

Core of the pocagi companion agent: an [MCP](https://modelcontextprotocol.io) server that lets an
authorised peer (a browser LLM, Claude Desktop, ...) use shells and files on this machine.
Lane C1. Policy/pairing (C2), transports with origin/PNA/token checks (C4), tray and approval UI (C3)
come in other lanes.

## Run

```
cargo build
target/debug/pocagi-agent --root ~/work [--root DIR ...] [--audit-log FILE] [--ws 127.0.0.1:PORT]
```

- MCP over **stdio** (newline-delimited JSON-RPC) unless `--no-stdio`.
- Optional WebSocket on **127.0.0.1 only**; any non-loopback bind is refused.
- No autostart, no installer. It runs only when you start it, and exits when stdin closes (and no `--ws`).
- Until C2's policy is plugged in the binary uses `DenyAll`: every call is refused and audited.
  For local development build with `--features test-util` and pass `--dev-allow-all`. Never ship that.

## Tools

`system_info`, `list_dir`, `read_file`, `write_file`, `run_command` (timeout, output cap, kills the
process tree), `shell.open` / `shell.write` / `shell.read` / `shell.kill` (PTY via `portable-pty`;
`shell.read` long-polls, so output streams as it is produced).

## Safety model

1. **Authorizer seam.** Every call goes through `Authorizer::check(peer, tool, args) -> Decision`
   (`src/authorizer.rs`). `args.path` / `args.cwd` are already jail-resolved. Approval must happen
   outside the browser; `check` may block while waiting for the owner. `AllowAll` exists only under
   `cfg(test)` or the `test-util` feature.
2. **Folder jail: guards against mistakes, not a security boundary for full shell.** `read_file`,
   `write_file`, `list_dir` and the *starting directory* of shells and commands are confined to the
   allowed folders: `..` is refused, absolute paths outside are refused, symlinks that resolve
   outside are refused. But a shell or `run_command` can run any program and `cd` anywhere the OS
   account can. If you need confinement, use an OS sandbox or a separate account. There is also a
   small check-then-use race between resolving a path and opening it.
3. **Limits.** Per-command timeout (default 30 s, max 300 s), output cap (1 MiB; exceeding it kills
   the command), per-shell unread buffer cap (oldest bytes dropped and counted), concurrent session
   limit (default 4, shells plus running commands).
4. **Kill switch.** `Agent::pause_all(who)` kills every shell and running command (whole process
   trees) and refuses new work until `Agent::resume(who)`. The tray button is a later lane.
5. **Audit log.** Append-only JSON Lines: who (peer id and label), tool, argument summary (never file
   bodies), cwd, decision (allow/deny + reason), exit code, duration. Shell exits, pause and resume
   are logged too. Denied calls are logged. If the log cannot be written the call reports an error.
   Local file permissions can still edit it; hash chaining is future work.
6. **WebSocket gate seam.** `ws::ConnectionGate` decides who may connect. The default
   `StrictLocalGate` admits only loopback clients that send *no* `Origin` header, so a web page
   cannot reach the agent through the browser. Lane C4 replaces it with the real origin, Private
   Network Access and pairing-token checks.

## Test

```
cargo test
```

Tests use temp dirs and harmless commands (`echo`, `sleep`, `cat`, `head`) only.

`src/proto.rs` holds transport-neutral message types; C0 moves shared parts into `pocagi-swarm-core`.
