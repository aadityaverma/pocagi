# libp2p-floodsub 0.44.0, one constant changed

Copied from crates.io (MIT, Parity Technologies; notices are in the source files). The only change is
`MAX_MESSAGE_LEN_BYTES` in `src/protocol.rs`: 2048 upstream, 128 KiB here.

Upstream's value is not configurable in this version. A browser that publishes anything larger closes its own relay
connection, and one that receives it loses the message. The relay has its own copy with the same limit
(`relay/src/floodsub`). Wired in through `[patch.crates-io]` in the root `Cargo.toml`.
