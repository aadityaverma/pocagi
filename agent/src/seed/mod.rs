//! Seeding the signed release to browser peers with the tab closed (lane
//! R5-seed). Off unless the config enables it **and** the owner grants it;
//! "pause all" stops it. Every byte fetched or served goes to the audit log.
//!
//! * [`manifest`], [`canon`]: the Rust side of `src/release/manifest.js`.
//! * [`store`]: chunks by sha256, two builds.
//! * [`origin`]: fetching a build, over a pluggable [`origin::OriginClient`]
//!   ([`http::HttpsOrigin`] is the real one).
//! * [`Seeder`]: the channel-2 "bundle" server over a [`channel::BundleChannel`].

pub mod canon;
pub mod channel;
pub mod http;
pub mod manifest;
pub mod origin;
pub mod records;
mod seeder;
pub mod store;

pub use seeder::{FetchJob, FetchOutcome, Caps, SeedConfig, Seeder, Slot, Stats, UploadSlots};

#[cfg(test)]
pub(crate) mod tests;
