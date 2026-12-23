# pocagi-agent

Core of the pocagi companion agent: an [MCP](https://modelcontextprotocol.io) server that lets an
authorised peer (a browser LLM, Claude Desktop, ...) use shells and files on this machine.
Core (lane C1), policy/pairing (C2) and transports (C4). The tray and approval UI (C3) come in
another lane.

## Layout and toolchain

The wire protocol, identity and sealing come from `pocagi-swarm-core`, which lives in the egui repo.
The dependency is the relative path `../../egui/crates/pocagi-swarm-core`, so **the pocagi and egui
checkouts must sit side by side** (`<dir>/pocagi`, `<dir>/egui`; for a worktree, put an `egui`
symlink next to it). That crate needs rustc 1.92, which the repo's `rust-toolchain.toml` pins.

## Run

```
cargo build
target/debug/pocagi-agent --root ~/work [--root DIR ...] [--audit-log FILE] [--ws 127.0.0.1:PORT]
                          [--allow-origin ORIGIN ...] [--state-dir DIR]
target/debug/pocagi-agent --show-token [--state-dir DIR]
```

- MCP over **stdio** (newline-delimited JSON-RPC) unless `--no-stdio`.
- Optional WebSocket on **127.0.0.1 or ::1 only**; any other bind is refused.
- No autostart, no installer. It runs only when you start it, and exits when stdin closes (and no `--ws`).
- Until grants can be created and stored (approval UI lane) the binary uses `DenyAll`: every call is refused and audited.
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
6. **Transports** (below) authenticate a caller; they never approve anything. They hold at most a
   `PolicyEngine`, never an `OwnerConsole`. Every refusal is audited (swarm refusals are capped at
   60 entries a minute, because the hub is public).

## Localhost WebSocket (`net::browser`, `ws`)

A connection needs a loopback client and `Host`, an `Origin` on the allowlist (`https://pocagi.com`
plus each `--allow-origin`) and the per-install token. The token is in `<state-dir>/ws-token`
(mode 0600) and is printed only by `--show-token`. A page offers the subprotocols `pocagi.v1` and
`pocagi.token.<token>`; native clients may send `Authorization: Bearer <token>`. Private Network
Access preflights get CORS and `Access-Control-Allow-Private-Network` headers for allowed origins
only. With `PolicyAuthorizer`, `BrowserGate::acting_as(key)` says whose grant token holders use;
without it they are refused.

## Swarm peer (`net::swarm`)

Library only for now: the binary has no stored grants, so it does not join a hub.
`swarm::spawn(config, server, grants, connect)` runs one thread that owns the identity and the link;
tool calls run on worker threads (at most 8).

- **Carrier:** `net::link::SwarmLink`; `HubLink` is the hub WebSocket (`wss://`, or `ws://` to
  loopback). A libp2p relay link can implement the same trait.
- **Hello:** sent to each paired key, `root_id` = this run's session id; `models` holds
  `exec:mcp/1` only when the grant allows `run_command` and the agent is not paused.
- **Requests:** `Kind::Task`, `target` = agent peer id, `root_id` = session id, `deadline` at most
  5 minutes ahead, payload `Raw { model_hint: "mcp-jsonrpc/1", bytes: <JSON-RPC> }` sealed to the
  agent and then signed. Replies are `Kind::Result` with the same `task_id`, sealed to the sender.
- **Refused:** unsigned or tampered, no grant, expired, old session id, replayed, unsealed.
- **Limits:** a sealed frame must fit the hub's 256 KiB; a larger result comes back as an error.

The hub still sees who talks to whom, sizes, timing, the agent's nickname and whether a key has
`exec`. Identity keys double as sealing keys and there is no forward secrecy (see the shared
crate's `crypto.rs`).

## Test

```
cargo test
```

Tests use temp dirs, loopback sockets and harmless commands (`echo`, `sleep`, `cat`, `head`) only.

`src/proto.rs` re-exports the shared wire types and keeps the agent-only MCP and audit types.
