//! Abuse limits: every number the relay enforces, in one place, with env overrides.
//!
//! The defaults are what the systemd unit gets (it sets only `RELAY_PORT` and
//! `RUST_LOG`). Overrides exist for tests and for tuning without a rebuild.

use std::collections::HashMap;
use std::hash::Hash;
use std::time::{Duration, Instant};

/// Established connections in total.
pub const MAX_CONNS: u32 = 500;
/// Established connections per remote peer id.
pub const MAX_CONNS_PER_PEER: u32 = 4;
/// Incoming connections still in the transport/noise/yamux handshake.
pub const MAX_PENDING_INCOMING: u32 = 64;
/// A connection with no protocol using it is closed after this long (was 600 s).
pub const IDLE_SECS: u64 = 600;
/// Ping interval. Cloudflare closes a WebSocket idle for 100 s, so keep this well under.
pub const PING_SECS: u64 = 25;
/// Largest floodsub message payload forwarded.
pub const MAX_FLOOD_MSG: usize = 64 * 1024;
/// Floodsub messages per peer: refill rate per second and burst size.
pub const FLOOD_RATE: f64 = 20.0;
pub const FLOOD_BURST: f64 = 100.0;
/// Floodsub *deliveries* per second across all peers. A message costs one token per
/// recipient it is forwarded to, so this bounds the relay's total send work (and the
/// queueing delay a flood can inflict on everyone else) however many peers are connected.
pub const FLOOD_GLOBAL_RATE: f64 = 5000.0;
pub const FLOOD_GLOBAL_BURST: f64 = 5000.0;
/// Gossipsub messages per peer, applied through the validation path.
pub const GOSSIP_RATE: f64 = 20.0;
pub const GOSSIP_BURST: f64 = 100.0;

/// Never accept an RPC frame cap above this (the codec limit in floodsub/protocol.rs).
pub const HARD_MSG_CEILING: usize = 120 * 1024;

#[derive(Debug, Clone, PartialEq)]
pub struct Limits {
    pub max_conns: u32,
    pub max_conns_per_peer: u32,
    pub max_pending_incoming: u32,
    pub idle: Duration,
    pub ping: Duration,
    pub max_flood_msg: usize,
    pub flood_rate: f64,
    pub flood_burst: f64,
    pub flood_global_rate: f64,
    pub flood_global_burst: f64,
    pub gossip_rate: f64,
    pub gossip_burst: f64,
}

impl Default for Limits {
    fn default() -> Self {
        Self::from_lookup(|_| None)
    }
}

impl Limits {
    pub fn from_env() -> Self {
        Self::from_lookup(|k| std::env::var(k).ok())
    }

    /// `get` maps a variable name to its value; unparsable or non-positive values
    /// fall back to the default (and are reported by the caller via `log`).
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Self {
        fn pick<T: std::str::FromStr + PartialOrd + Default>(
            get: &impl Fn(&str) -> Option<String>,
            name: &str,
            default: T,
        ) -> T {
            match get(name) {
                None => default,
                Some(s) => match s.trim().parse::<T>() {
                    Ok(v) if v > T::default() => v,
                    _ => {
                        log::warn!("ignoring invalid {name}={s:?}");
                        default
                    }
                },
            }
        }
        Limits {
            max_conns: pick(&get, "RELAY_MAX_CONNS", MAX_CONNS),
            max_conns_per_peer: pick(&get, "RELAY_MAX_CONNS_PER_PEER", MAX_CONNS_PER_PEER),
            max_pending_incoming: pick(&get, "RELAY_MAX_PENDING", MAX_PENDING_INCOMING),
            idle: Duration::from_secs(pick(&get, "RELAY_IDLE_SECS", IDLE_SECS)),
            ping: Duration::from_secs(pick(&get, "RELAY_PING_SECS", PING_SECS)),
            max_flood_msg: pick(&get, "RELAY_MAX_MSG_BYTES", MAX_FLOOD_MSG).min(HARD_MSG_CEILING),
            flood_rate: pick(&get, "RELAY_FLOOD_RATE", FLOOD_RATE),
            flood_burst: pick(&get, "RELAY_FLOOD_BURST", FLOOD_BURST),
            flood_global_rate: pick(&get, "RELAY_FLOOD_GLOBAL_RATE", FLOOD_GLOBAL_RATE),
            flood_global_burst: pick(&get, "RELAY_FLOOD_GLOBAL_BURST", FLOOD_GLOBAL_BURST),
            gossip_rate: pick(&get, "RELAY_GOSSIP_RATE", GOSSIP_RATE),
            gossip_burst: pick(&get, "RELAY_GOSSIP_BURST", GOSSIP_BURST),
        }
    }
}

/// Classic token bucket: `burst` tokens, refilled at `rate` per second.
#[derive(Debug, Clone)]
pub struct TokenBucket {
    tokens: f64,
    last: Instant,
}

impl TokenBucket {
    pub fn new(burst: f64, now: Instant) -> Self {
        TokenBucket { tokens: burst, last: now }
    }

    /// Take one token if available.
    pub fn allow(&mut self, rate: f64, burst: f64, now: Instant) -> bool {
        self.allow_n(1.0, rate, burst, now)
    }

    /// Take `cost` tokens if available (all or nothing).
    pub fn allow_n(&mut self, cost: f64, rate: f64, burst: f64, now: Instant) -> bool {
        let dt = now.saturating_duration_since(self.last).as_secs_f64();
        self.last = now;
        self.tokens = (self.tokens + dt * rate).min(burst);
        if self.tokens >= cost {
            self.tokens -= cost;
            true
        } else {
            false
        }
    }
}

/// One bucket per key (peer), with a hard cap on the number of keys so the map can
/// never grow without bound even if the caller forgets to `remove`.
#[derive(Debug)]
pub struct KeyedLimiter<K: Hash + Eq> {
    rate: f64,
    burst: f64,
    cap: usize,
    buckets: HashMap<K, TokenBucket>,
}

impl<K: Hash + Eq> KeyedLimiter<K> {
    pub fn new(rate: f64, burst: f64, cap: usize) -> Self {
        KeyedLimiter { rate, burst, cap, buckets: HashMap::new() }
    }

    /// False means: over the limit (or table full for a new key) -> drop.
    pub fn allow(&mut self, key: K, now: Instant) -> bool {
        if let Some(b) = self.buckets.get_mut(&key) {
            return b.allow(self.rate, self.burst, now);
        }
        if self.buckets.len() >= self.cap {
            return false;
        }
        let mut b = TokenBucket::new(self.burst, now);
        let ok = b.allow(self.rate, self.burst, now);
        self.buckets.insert(key, b);
        ok
    }

    pub fn remove(&mut self, key: &K) {
        self.buckets.remove(key);
    }

    pub fn len(&self) -> usize {
        self.buckets.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bucket_allows_burst_then_refills() {
        let t0 = Instant::now();
        let mut b = TokenBucket::new(100.0, t0);
        let ok = (0..150).filter(|_| b.allow(20.0, 100.0, t0)).count();
        assert_eq!(ok, 100);
        // 0.5 s later: 10 tokens.
        let t1 = t0 + Duration::from_millis(500);
        let ok = (0..50).filter(|_| b.allow(20.0, 100.0, t1)).count();
        assert_eq!(ok, 10);
        let mut c = TokenBucket::new(10.0, t0);
        assert!(c.allow_n(7.0, 1.0, 10.0, t0));
        assert!(!c.allow_n(7.0, 1.0, 10.0, t0), "all or nothing");
        assert!(c.allow_n(3.0, 1.0, 10.0, t0));
        // Long idle never exceeds the burst.
        let t2 = t1 + Duration::from_secs(3600);
        let ok = (0..500).filter(|_| b.allow(20.0, 100.0, t2)).count();
        assert_eq!(ok, 100);
    }

    #[test]
    fn keyed_limiter_isolates_keys_caps_and_cleans_up() {
        let t0 = Instant::now();
        let mut l = KeyedLimiter::new(1.0, 2.0, 3);
        assert!(l.allow("a", t0) && l.allow("a", t0) && !l.allow("a", t0));
        assert!(l.allow("b", t0)); // unaffected by a
        assert!(l.allow("c", t0));
        assert_eq!(l.len(), 3);
        assert!(!l.allow("d", t0), "table full: new keys refused");
        assert_eq!(l.len(), 3);
        l.remove(&"a");
        assert_eq!(l.len(), 2);
        assert!(l.allow("d", t0));
        // a returns with a fresh bucket.
        l.remove(&"d");
        assert!(l.allow("a", t0) && l.allow("a", t0));
    }

    #[test]
    fn defaults_and_env_overrides() {
        let d = Limits::default();
        assert_eq!(d.max_conns, 500);
        assert_eq!(d.max_conns_per_peer, 4);
        assert_eq!(d.max_pending_incoming, 64);
        assert_eq!(d.idle, Duration::from_secs(600));
        assert!(d.ping <= Duration::from_secs(30));
        assert_eq!(d.max_flood_msg, 64 * 1024);
        let l = Limits::from_lookup(|k| match k {
            "RELAY_MAX_CONNS" => Some("7".into()),
            "RELAY_FLOOD_RATE" => Some("nope".into()),
            "RELAY_MAX_PENDING" => Some("0".into()),
            "RELAY_MAX_MSG_BYTES" => Some("99999999".into()),
            _ => None,
        });
        assert_eq!(l.max_conns, 7);
        assert_eq!(l.flood_rate, FLOOD_RATE);
        assert_eq!(l.max_pending_incoming, MAX_PENDING_INCOMING);
        assert_eq!(l.max_flood_msg, HARD_MSG_CEILING);
    }
}
