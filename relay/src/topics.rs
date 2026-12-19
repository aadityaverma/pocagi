//! Which gossipsub topics the relay will carry, and how many.
//!
//! The relay is an open public node, so it must not become a free pubsub
//! router for arbitrary topics. It forwards exactly two forms, both used by
//! Helia in the browser (src/helia_node.js, src/helia_shards.js):
//!
//!   * `pocagi/shards/v1`      the model-shard announcement topic (one, fixed);
//!   * `pocagi/signal/<room>`  one signalling topic per swarm room.
//!
//! The shard topic is always subscribed. Signal topics are subscribed on demand
//! when a browser subscribes, capped at [`MAX_SIGNAL_TOPICS`], and released
//! again once nobody is subscribed and the topic has been quiet for a while.

use std::collections::HashMap;
use std::time::{Duration, Instant};

pub const SHARDS_TOPIC: &str = "pocagi/shards/v1";
pub const SIGNAL_PREFIX: &str = "pocagi/signal/";

/// Distinct signal topics held at once.
pub const MAX_SIGNAL_TOPICS: usize = 256;
/// Longest topic string accepted (room names are short).
pub const MAX_TOPIC_LEN: usize = 128;
/// A signal topic with no subscribers is dropped after this much silence.
pub const IDLE_AFTER: Duration = Duration::from_secs(120);

/// Largest message forwarded on a signal topic (an SDP offer/answer plus the
/// signed envelope is a few KiB). Shard announcements may be larger; this is
/// the same 256 KiB bound helia_shards.js enforces on receive.
pub const MAX_SIGNAL_MSG: usize = 32 * 1024;
pub const MAX_SHARDS_MSG: usize = 256 * 1024;

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Kind {
    Shards,
    Signal,
}

/// Classify a topic string; `None` means "not ours, never relay".
pub fn classify(topic: &str) -> Option<Kind> {
    if topic.len() > MAX_TOPIC_LEN {
        return None;
    }
    if topic == SHARDS_TOPIC {
        return Some(Kind::Shards);
    }
    let room = topic.strip_prefix(SIGNAL_PREFIX)?;
    // Non-empty, printable ASCII, no whitespace or further path structure
    // beyond what a room name may contain.
    if room.is_empty() || !room.bytes().all(|b| b.is_ascii_graphic()) {
        return None;
    }
    Some(Kind::Signal)
}

pub fn max_message_len(kind: Kind) -> usize {
    match kind {
        Kind::Shards => MAX_SHARDS_MSG,
        Kind::Signal => MAX_SIGNAL_MSG,
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Admit {
    /// Already carried; nothing to do.
    Existing,
    /// Newly admitted: the caller must subscribe.
    New,
    /// Over the cap (or not an allowed topic).
    Rejected,
}

/// Bookkeeping for the signal topics the relay itself is subscribed to.
#[derive(Default)]
pub struct TopicBook {
    last_seen: HashMap<String, Instant>,
}

impl TopicBook {
    pub fn len(&self) -> usize {
        self.last_seen.len()
    }

    /// A browser subscribed to `topic`. `subscribers` reports the current
    /// subscriber count of a held topic, so a full book can first free the
    /// ones nobody uses.
    pub fn admit(&mut self, topic: &str, now: Instant, subscribers: impl Fn(&str) -> usize) -> (Admit, Vec<String>) {
        if classify(topic) != Some(Kind::Signal) {
            return (Admit::Rejected, vec![]);
        }
        if let Some(t) = self.last_seen.get_mut(topic) {
            *t = now;
            return (Admit::Existing, vec![]);
        }
        let mut freed = vec![];
        if self.last_seen.len() >= MAX_SIGNAL_TOPICS {
            // Full: reclaim abandoned topics regardless of idle time.
            freed = self.sweep(now, Duration::ZERO, &subscribers);
            if self.last_seen.len() >= MAX_SIGNAL_TOPICS {
                return (Admit::Rejected, freed);
            }
        }
        self.last_seen.insert(topic.to_string(), now);
        (Admit::New, freed)
    }

    /// Activity (a message or a subscription) on a held topic.
    pub fn touch(&mut self, topic: &str, now: Instant) {
        if let Some(t) = self.last_seen.get_mut(topic) {
            *t = now;
        }
    }

    /// Forget topics with no subscribers that were quiet for `idle`; returns them
    /// so the caller can unsubscribe.
    pub fn sweep(&mut self, now: Instant, idle: Duration, subscribers: &impl Fn(&str) -> usize) -> Vec<String> {
        let dead: Vec<String> = self
            .last_seen
            .iter()
            .filter(|(t, seen)| now.duration_since(**seen) >= idle && subscribers(t) == 0)
            .map(|(t, _)| t.clone())
            .collect();
        for t in &dead {
            self.last_seen.remove(t);
        }
        dead
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_accepts_only_the_two_forms() {
        assert_eq!(classify("pocagi/shards/v1"), Some(Kind::Shards));
        assert_eq!(classify("pocagi/signal/swarm"), Some(Kind::Signal));
        assert_eq!(classify("pocagi/signal/a-b_c.1:2"), Some(Kind::Signal));
        for bad in [
            "",
            "pocagi/signal/",
            "pocagi/signal",
            "pocagi/shards/v2",
            "pocagi/shards/v1/x",
            "pocagi-swarm",
            "_PEER_DISCOVERY",
            "other/pocagi/signal/x",
            "pocagi/signal/has space",
            "pocagi/signal/tab\t",
            "pocagi/signal/\u{e9}",
            "/pocagi/signal/x",
            "POCAGI/signal/x",
        ] {
            assert_eq!(classify(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn classify_bounds_length() {
        let ok = format!("{SIGNAL_PREFIX}{}", "a".repeat(MAX_TOPIC_LEN - SIGNAL_PREFIX.len()));
        assert_eq!(ok.len(), MAX_TOPIC_LEN);
        assert_eq!(classify(&ok), Some(Kind::Signal));
        assert_eq!(classify(&format!("{ok}a")), None);
    }

    #[test]
    fn message_limits() {
        assert!(max_message_len(Kind::Signal) < max_message_len(Kind::Shards));
    }

    #[test]
    fn admit_new_then_existing_and_rejects_foreign() {
        let mut b = TopicBook::default();
        let now = Instant::now();
        let subs = |_: &str| 1;
        assert_eq!(b.admit("pocagi/signal/x", now, subs).0, Admit::New);
        assert_eq!(b.admit("pocagi/signal/x", now, subs).0, Admit::Existing);
        assert_eq!(b.admit("pocagi/shards/v1", now, subs).0, Admit::Rejected);
        assert_eq!(b.admit("evil", now, subs).0, Admit::Rejected);
        assert_eq!(b.len(), 1);
    }

    #[test]
    fn cap_rejects_when_all_topics_are_in_use() {
        let mut b = TopicBook::default();
        let now = Instant::now();
        let busy = |_: &str| 1;
        for i in 0..MAX_SIGNAL_TOPICS {
            assert_eq!(b.admit(&format!("pocagi/signal/{i}"), now, busy).0, Admit::New);
        }
        assert_eq!(b.len(), MAX_SIGNAL_TOPICS);
        let (a, freed) = b.admit("pocagi/signal/one-too-many", now, busy);
        assert_eq!(a, Admit::Rejected);
        assert!(freed.is_empty());
        assert_eq!(b.len(), MAX_SIGNAL_TOPICS);
        // An existing topic is still fine at the cap.
        assert_eq!(b.admit("pocagi/signal/3", now, busy).0, Admit::Existing);
    }

    #[test]
    fn full_book_reclaims_abandoned_topics() {
        let mut b = TopicBook::default();
        let now = Instant::now();
        for i in 0..MAX_SIGNAL_TOPICS {
            b.admit(&format!("pocagi/signal/{i}"), now, |_| 1);
        }
        // Topic 7 lost its subscribers.
        let subs = |t: &str| usize::from(t != "pocagi/signal/7");
        let (a, freed) = b.admit("pocagi/signal/new", now, subs);
        assert_eq!(a, Admit::New);
        assert_eq!(freed, vec!["pocagi/signal/7".to_string()]);
        assert_eq!(b.len(), MAX_SIGNAL_TOPICS);
    }

    #[test]
    fn sweep_respects_subscribers_and_idle_time() {
        let mut b = TopicBook::default();
        let t0 = Instant::now();
        b.admit("pocagi/signal/a", t0, |_| 1);
        b.admit("pocagi/signal/b", t0, |_| 1);
        let later = t0 + IDLE_AFTER + Duration::from_secs(1);
        // a is still subscribed; b is empty and idle.
        let subs = |t: &str| usize::from(t == "pocagi/signal/a");
        assert_eq!(b.sweep(later, IDLE_AFTER, &subs), vec!["pocagi/signal/b".to_string()]);
        assert_eq!(b.len(), 1);
        // Recent activity keeps an empty topic.
        b.touch("pocagi/signal/a", later);
        assert!(b.sweep(later + Duration::from_secs(5), IDLE_AFTER, &|_| 0).is_empty());
    }
}
