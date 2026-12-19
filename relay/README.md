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

CLI, environment and identity are unchanged: `RELAY_PORT` (default 9090), listens on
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

## Tests

    cd relay && cargo test                      # topic filter and cap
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
    sha256  de84fd969f6fc957bfd2761a5aa96d75e4a278bd20df48c8b18bb8c30f9b4579
    size    5569328 bytes
    target  x86_64-unknown-linux-gnu, glibc 2.31 (highest GLIBC_ symbol used: 2.30)
    built with zig 0.17.0, cargo-zigbuild 0.25.1, libp2p 0.53.2 (Cargo.lock)

Not run on x86_64 hardware here (built on Apple silicon); smoke-test on the VPS with
`RELAY_PORT=9191 ./pocagi-relay` before swapping it in. Rollback: keep the previous
binary next to it and `systemctl restart pocagi-relay` after moving it back.
