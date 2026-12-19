//! Floodsub, vendored from libp2p-floodsub 0.44.0 (MIT, (c) 2018 Parity Technologies).
//!
//! Why vendored: upstream forwards every received message to all other peers
//! inside `on_connection_handler_event`, before the application sees it, and the
//! `FloodsubEvent::Message` it emits does not even say which peer relayed it. A
//! public relay needs to size-check and rate-limit per *connected peer* before
//! anything is forwarded, so the ingress filter lives in `layer.rs`. Wire
//! protocol (`/floodsub/1.0.0`) is unchanged.

#[allow(dead_code)]
mod layer;
pub mod protocol;
mod topic;

mod proto {
    #![allow(unreachable_pub)]
    include!("generated/mod.rs");
    pub(crate) use self::floodsub::pb::{mod_RPC::SubOpts, Message, RPC};
}

pub use self::layer::{Floodsub, FloodsubLimits};
pub use self::topic::Topic;
