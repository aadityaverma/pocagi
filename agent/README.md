# pocagi-agent

Core of the pocagi companion agent: an [MCP](https://modelcontextprotocol.io) server that lets an
authorised peer (a browser LLM, Claude Desktop, ...) use shells and files on this machine.
Core (lane C1), policy/pairing (C2), transports (C4), release seeding (R5-seed) and its WebRTC
carrier (R5-seed-carrier). The tray and approval UI (C3) come in another lane.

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
- No autostart, no installer. It runs only when you start it, and exits when stdin closes (and no `--ws`
  or `--seed`).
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

## Seeding releases to browsers

Off by default. It needs the config flag **and** the owner's grant, given at a local terminal:

```
pocagi-agent --seed --release-key HEX [--rotation-key HEX] [--state-dir DIR] \
             [--min-build STAMP] [--origin URL] [--room NAME] [--broker URL ...] [--stun HOST:PORT|none]
pocagi-agent --grant-seeding      # and --revoke-seeding, --pause-all, --resume (same --state-dir)
```

The keys are the pinned public keys of `release/keys.json`; there are no built-in ones. `--root` may be
left out, and then the process only seeds. While it is off or paused it connects to no broker and fetches
nothing. A running agent follows the switches within a second. Served uploads, fetches, records and
protocol violations go to the audit log. Seeding shows your IP address to the peers you serve, to the
public MQTT brokers and to the STUN server.

The seeder accepts rotation and revoke records (from the origin, or from a peer) under the rules of
`src/release/manifest.js`: a revoked build stops being served at once, a properly rotated key is
accepted. They are kept in `<state-dir>/seed/records.json` and verified again on load.

### Carrier choice

| | crates | runtime | data channels | fit |
|---|---|---|---|---|
| **str0m 0.26** (chosen) | 109 | none (sans-IO) | yes, negotiated ids | we own the socket and the loop, like the rest of the agent |
| webrtc (webrtc-rs) 0.17 | 225 | tokio | yes | full browser-style API, but brings an async runtime into a threaded program |
| libp2p-webrtc 0.9-alpha | 251 | tokio | only libp2p streams | browser-to-server with its own handshake; cannot answer a Trystero offer |

Crate counts are from `cargo tree` for each dependency alone; only str0m was built. str0m has no STUN
gathering, so `carrier/rtc.rs` does the one Binding request. There is no TURN: a peer behind a symmetric
NAT on the other side of the agent's NAT will not connect.

Size, release build: 2.1 MB before, 14.1 MB with the carrier and the seeding stack linked in, 9.6 MB
with the `lto` + `strip` release profile now set (the code before this lane under that profile: 1.3 MB).
str0m's `rust-crypto` feature still pulls in aws-lc (through `dimpl`'s certificate generation), so a
build needs a C compiler.

### Signalling

One of the page's three Trystero strategies, `mqtt`, on the brokers of `DEFAULT_URLS` in
`src/signal_trystero.js`: it needs only publish/subscribe (`carrier/mqtt.rs`, behind the `Rendezvous`
trait), where Nostr would need signed events. Room, topics and SDP key are derived as the page does
(app id `pocagi-swarm-v1`, room `swarm`, no password). The agent picks a peer id starting `zz`, so that
pages (lower id) send the offer; it answers, completes Trystero's P-256 identity handshake and opens
channel 2 `bundle` (negotiated). It sends no swarm hello, so a page never counts it as a swarm peer.

`carrier/trystero.rs` follows Trystero **0.27** internals. `tests/trystero_interop.rs` runs it against the
installed package; run it after every upgrade.

A page only connects to the agent if its `signal=` includes `mqtt` (the default does). The `?room=` and
team rooms need `--room`; team rooms derive their name in the page.

## Session board live view (`board.rs`, `pocagi-board`)

A separate small program, for machines without a browser: they show each other who is online, their load, busy
sessions and board commit, over data channel 3 "board". `board live run` (the session board's own repo) starts it.

- **A view only.** Claims, owners and the coordinator are settled by the board's git server. A received commit id only
  makes `board` fetch from git. Nothing received is written to the board, and the board works without this program.
- **Who may see it.** Each machine has an Ed25519 key (0600) and the same local list of names and public keys. Both sides
  sign both names, both nonces and both DTLS fingerprints, so a stranger or a relay in the middle gets no board data.
  Changing the list changes the meeting room: update every machine.
- **What a broker sees:** hashed topic names, random ids, encrypted connection details, timing and your IP address. There is no default
  broker. No STUN or TURN: `--ip` must be reachable by the other machines (a Tailscale address works).
- **Limits:** 8 connections, 15 s to prove a key, 16 KiB frames, about 1 frame a second with a burst of 20. Someone who
  knows every public key can find the room and keep its connection slots busy; that stops the view, not the board.
- Beats go out every 10 s and on any change. If the status file is over 60 s old they stop, so a stuck machine
  reads as offline. A restart gets a higher `boot` number, and an older (boot, seq) is ignored.
- It stops when its stdin closes and opens no TCP port; WebRTC uses one UDP socket per connection.

## Test

```
cargo test
```

Tests use temp dirs, loopback sockets and harmless commands (`echo`, `sleep`, `cat`, `head`) only.
`tests/board_live.rs` runs the live view the same way, with strangers and a relay in the middle; `tests/seed_webrtc.rs` runs a fake MQTT broker and real WebRTC on 127.0.0.1; `tests/trystero_interop.rs`
needs `node` and `npm install`.

`src/proto.rs` re-exports the shared wire types and keeps the agent-only MCP and audit types.
