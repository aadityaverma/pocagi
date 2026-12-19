# pocagi-relay

A libp2p node that browsers dial over WebSocket (TLS is terminated in front of it).
It carries two things:

1. **Transport A**: floodsub topic `pocagi-swarm` (opaque swarm envelopes).
2. **Helia**: gossipsub topics, so browsers running Helia (the fifth signalling
   backup, and the model-shard exchange) can reach each other over the public
   internet. Only these two topic forms are relayed:
   - `pocagi/shards/v1` (always carried);
   - `pocagi/signal/<room>` (carried on demand when a browser subscribes; at most
     256 at once; released after 120 s with no subscribers).
   Anything else is neither subscribed nor forwarded. Messages must be signed
   (StrictSign, as js-libp2p sends them); signal messages over 32 KiB and shard
   announcements over 256 KiB are rejected.

The relay does not run circuit-relay v2: it forwards pubsub only. Browser-to-browser
bitswap still needs Helia's own relays/WebRTC.

CLI, environment and identity are unchanged (new optional `RELAY_*` limit overrides are below): `RELAY_PORT` (default 9090), listens on
`/ip4/0.0.0.0/tcp/<port>/ws`, a fresh ed25519 key per start, `RUST_LOG`. The systemd unit
needs no change.

## Gossipsub settings

| Setting | Why |
| --- | --- |
| `ValidationMode::Strict`, signed | js StrictSign sends from/seqno/signature; unsigned junk is refused and signatures survive forwarding |
| message id = key protobuf + 8-byte BE seqno | identical to `@libp2p/gossipsub`'s `msgIdFnStrictSign`, so dedup and IHAVE/IWANT agree |
| `validate_messages` | lets the relay apply per-topic size limits and the topic filter before forwarding |
| `mesh_outbound_min = 0` | browsers connect inbound; the default (2) would be invalid with `mesh_n_low < 2` and stop grafting |
| `mesh_n_low 1 / mesh_n 32 / mesh_n_high 64` | rooms are tiny; keep every peer in the mesh instead of pruning to 6 and falling back to slow gossip |
| `flood_publish` on | irrelevant to forwarding but matches the browsers' `floodPublish: true` |
| subscription filter | peers cannot make the relay track or mesh any other topic |
| meshsub 1.1/1.0 only (no floodsub mode in gossipsub) | `/floodsub/1.0.0` stays with the existing floodsub behaviour |

## Abuse limits (public exposure)

All numbers live in `src/limits.rs`; the defaults are what runs with the stock systemd unit
(`RELAY_PORT` and `RUST_LOG` only). Each can be overridden by an environment variable
(invalid or non-positive values are ignored with a warning).

| Limit | Default | Env | Enforced by |
| --- | --- | --- | --- |
| established connections, total | 500 | `RELAY_MAX_CONNS` | `libp2p::connection_limits` (first behaviour) |
| established connections per peer id | 4 | `RELAY_MAX_CONNS_PER_PEER` | same |
| pending incoming (handshaking) | 64 | `RELAY_MAX_PENDING` | same |
| idle connection timeout | 600 s (unchanged; the connection limits bound resources) | `RELAY_IDLE_SECS` | swarm config |
| ping interval | 25 s (Cloudflare drops idle WebSockets at 100 s) | `RELAY_PING_SECS` | ping behaviour |
| floodsub payload | 64 KiB | `RELAY_MAX_MSG_BYTES` (max 120 KiB) | ingress filter |
| floodsub per peer | 20 msg/s, burst 100 | `RELAY_FLOOD_RATE`, `RELAY_FLOOD_BURST` | token bucket per propagation source |
| floodsub total | 5000 deliveries/s, burst 5000 (a message costs one per recipient) | `RELAY_FLOOD_GLOBAL_RATE`, `RELAY_FLOOD_GLOBAL_BURST` | one global bucket |
| gossipsub per peer | 20 msg/s, burst 100 | `RELAY_GOSSIP_RATE`, `RELAY_GOSSIP_BURST` | token bucket in the validation path: over-rate messages get `Reject` |
| unconfirmed floodsub sends per peer | 256 | - | in-flight counter (a peer that stops reading cannot grow the queue) |
| floodsub dedup memory | 50 000 ids, FIFO | - | keyed 64-bit hashes |

Counters are logged once a minute at info (`stats: ...`: connections, floodsub forwarded and
dropped by reason, gossipsub accepted and rejected by reason, sizes of the per-peer maps;
`RELAY_STATS_SECS` shortens the period for tests). Per-connection join/leave lines are debug now,
and nothing logs per message.

### Floodsub is vendored (`src/floodsub/`)

libp2p-floodsub 0.44 forwards every received message to all other peers inside
`on_connection_handler_event`, before the application sees anything, and its message event does
not say which peer relayed it, so neither filtering nor per-peer limiting is possible from outside.
The relay therefore carries a copy of the crate (MIT, unchanged `/floodsub/1.0.0` wire format) whose
only changes are:

- every RPC passes `handle_rpc` first: per-peer token bucket (charged for every message, valid or
  not), size cap, topic filter (at least one topic the relay carries; at most 8 topics, 64-byte seqno),
  dedup, then the global delivery budget; only then is it queued for the other peers;
- dedup is a bounded FIFO of keyed hashes of (source, seqno), so a message is never forwarded twice;
- a peer can only subscribe to topics the relay itself carries (per-peer state is a few bytes);
- per-peer state (topics, token bucket, in-flight count) is removed when the peer's last connection closes;
- the RPC frame cap is 128 KiB instead of upstream's hard-coded 2 KiB, which silently killed any
  envelope above about 2 KiB; the configurable per-message cap does the limiting now;
- no `target_peers`/redial logic: every connected peer is a target.

## Tests

    cd relay && cargo test                      # topic filter and cap, token bucket, floodsub filter, per-peer cleanup
    # load test: spawns the release binary, ~600 WS connections, one flooder, RSS via ps
    cargo build --release && cargo build --release --example loadtest
    ulimit -n 4096; target/release/examples/loadtest target/release/pocagi-relay 600 25
    target/release/examples/loadtest target/release/pocagi-relay idle   # idle-timeout probe
    # topic filter and cap
    # browser: two headless browsers meet through the real binary
    PW_PREFIX=... E2E_CHANNEL=chrome POCAGI_ROOT=<web_demo> bash test/e2e/run.sh test/e2e/helia_rust_relay.spec.cjs

## Build for the VPS (x86_64 Linux, glibc >= 2.31)

Cross-compiled on the Mac with zig as the linker (the VPS has 956 MB RAM and no toolchain):

    brew install zig
    rustup target add x86_64-unknown-linux-gnu
    cargo install cargo-zigbuild
    cd relay
    cargo zigbuild --release --target x86_64-unknown-linux-gnu.2.31
    mkdir -p dist
    cp "${CARGO_TARGET_DIR:-target}/x86_64-unknown-linux-gnu/release/pocagi-relay" dist/pocagi-relay-x86_64-linux
    shasum -a 256 dist/pocagi-relay-x86_64-linux

`.2.31` pins the glibc symbol versions to 2.31 (Ubuntu 20.04 and newer).
`dist/` is gitignored; the binary is not committed.

## Current artifact

    dist/pocagi-relay-x86_64-linux
    sha256  4d6a73d543d17022e6392d3a5d12f27b827c51951a6a1e0d9afd02165bc9809e
    size    5583128 bytes
    target  x86_64-unknown-linux-gnu, glibc 2.31 (highest GLIBC_ symbol used: 2.30)
    built with zig 0.17.0, cargo-zigbuild 0.25.1, libp2p 0.53.2 (Cargo.lock)

Not run on x86_64 hardware here (built on Apple silicon); smoke-test on the VPS with
`RELAY_PORT=9191 ./pocagi-relay` before swapping it in. Rollback: keep the previous
binary next to it and `systemctl restart pocagi-relay` after moving it back.

Load test on the Mac (aarch64 release build, 603 connections attempted, 25 s flood): 500
established and 103 closed by the limit, relay RSS 6 MB idle, 40 MB with 500 connections, 42 MB
peak under flood; a normal peer's latency stayed at p50 19 ms / max 150 ms during the flood
(27 ms / 39 ms without it); about 125 000 flood messages were offered and all but the allowed 20 per
second were dropped and counted.

A connection with no stream in use is closed at the idle timeout even though ping runs (ping does
not keep a connection alive in libp2p 0.53; checked with the `idle` probe), so a quiet
floodsub-only browser is dropped after the idle timeout (600 s by default, as before) and must reconnect.
