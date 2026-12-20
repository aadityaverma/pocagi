// Derived from libp2p-floodsub 0.44.0 `layer.rs` (MIT, (c) 2018 Parity Technologies).
//
// Changes against upstream:
//  * every RPC from a peer passes `handle_rpc` *before* anything is forwarded:
//    per-peer token bucket, global bucket, payload size cap, topic filter, dedup;
//  * dedup is a bounded FIFO of keyed 64-bit hashes (upstream: a cuckoo filter that
//    evicts at random, 1M slots, and whose hash an attacker can predict);
//  * all connected peers are forwarding targets (no `target_peers`, no redials);
//  * a peer may only subscribe to topics the relay itself carries, so per-peer
//    state is bounded by the (tiny) set of local topics;
//  * in-flight sends per peer are capped, so a peer that stops reading cannot
//    make the handler queue grow without bound;
//  * per-peer state is removed when the peer's last connection closes;
//  * no local publishing, no events to the application, counters instead.

use super::protocol::{
    FloodsubMessage, FloodsubProtocol, FloodsubRpc, FloodsubSubscription,
    FloodsubSubscriptionAction,
};
use super::topic::Topic;
use crate::limits::{KeyedLimiter, Limits, TokenBucket};
use libp2p::core::{Endpoint, Multiaddr};
use libp2p::swarm::behaviour::{ConnectionClosed, ConnectionEstablished, FromSwarm};
use libp2p::swarm::{
    CloseConnection, ConnectionDenied, ConnectionId, NetworkBehaviour, NotifyHandler,
    OneShotHandler, THandler, THandlerInEvent, THandlerOutEvent, ToSwarm,
};
use libp2p::PeerId;
use std::collections::hash_map::RandomState;
use std::collections::{HashMap, HashSet, VecDeque};
use std::convert::Infallible;
use std::hash::{BuildHasher, Hash, Hasher};
use std::task::{Context, Poll};
use std::time::Instant;

/// Message ids remembered for dedup (FIFO). ~2 MB.
const DEDUP_CAP: usize = 50_000;
/// RPCs handed to a peer's handler and not yet confirmed sent.
const MAX_INFLIGHT_PER_PEER: usize = 256;
/// Topics on one message / bytes of seqno we are willing to look at.
const MAX_TOPICS_PER_MSG: usize = 8;
const MAX_SEQNO_LEN: usize = 64;

#[derive(Debug, Clone)]
pub struct FloodsubLimits {
    pub max_msg: usize,
    pub rate: f64,
    pub burst: f64,
    pub global_rate: f64,
    pub global_burst: f64,
    /// Upper bound on tracked peers (limiter table); connected peers are far fewer.
    pub max_peers: usize,
}

impl From<&Limits> for FloodsubLimits {
    fn from(l: &Limits) -> Self {
        FloodsubLimits {
            max_msg: l.max_flood_msg,
            rate: l.flood_rate,
            burst: l.flood_burst,
            global_rate: l.flood_global_rate,
            global_burst: l.flood_global_burst,
            max_peers: l.max_conns as usize * 2,
        }
    }
}

/// Counters, drained by `Floodsub::take_stats`.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct FloodsubStats {
    /// Messages forwarded (once per message, however many recipients).
    pub forwarded: u64,
    pub dropped_oversize: u64,
    pub dropped_rate: u64,
    pub dropped_global_rate: u64,
    /// Not a topic we carry, or malformed (too many topics, huge seqno).
    pub dropped_invalid: u64,
    pub dropped_dup: u64,
    /// Recipient had too many unconfirmed sends queued.
    pub dropped_backpressure: u64,
    /// Peers that refused the floodsub protocol (kept connected, not forwarded to).
    pub not_floodsub: u64,
}

impl FloodsubStats {
    pub fn dropped(&self) -> u64 {
        self.dropped_oversize
            + self.dropped_rate
            + self.dropped_global_rate
            + self.dropped_invalid
            + self.dropped_backpressure
    }
}

pub struct Floodsub {
    events: VecDeque<ToSwarm<Infallible, FloodsubRpc>>,
    local_peer_id: PeerId,
    limits: FloodsubLimits,
    /// Connected peers and the (relay-carried) topics each subscribed to.
    connected_peers: HashMap<PeerId, Vec<Topic>>,
    subscribed_topics: Vec<Topic>,
    limiter: KeyedLimiter<PeerId>,
    global: TokenBucket,
    inflight: HashMap<PeerId, usize>,
    hasher: RandomState,
    seen: HashSet<u64>,
    seen_order: VecDeque<u64>,
    stats: FloodsubStats,
}

impl Floodsub {
    pub fn new(local_peer_id: PeerId, limits: FloodsubLimits) -> Self {
        Floodsub {
            events: VecDeque::new(),
            local_peer_id,
            limiter: KeyedLimiter::new(limits.rate, limits.burst, limits.max_peers),
            global: TokenBucket::new(limits.global_burst, Instant::now()),
            limits,
            connected_peers: HashMap::new(),
            subscribed_topics: Vec::new(),
            inflight: HashMap::new(),
            hasher: RandomState::new(),
            seen: HashSet::new(),
            seen_order: VecDeque::new(),
            stats: FloodsubStats::default(),
        }
    }

    pub fn subscribe(&mut self, topic: Topic) -> bool {
        if self.subscribed_topics.iter().any(|t| t.id() == topic.id()) {
            return false;
        }
        let peers: Vec<PeerId> = self.connected_peers.keys().copied().collect();
        for peer in peers {
            self.send(peer, FloodsubRpc::subscribe(topic.clone()));
        }
        self.subscribed_topics.push(topic);
        true
    }

    pub fn take_stats(&mut self) -> FloodsubStats {
        std::mem::take(&mut self.stats)
    }

    /// (connected peers, limiter entries, in-flight entries, dedup entries): the
    /// per-peer maps must all track the connected set; used for logs and tests.
    pub fn state_sizes(&self) -> (usize, usize, usize, usize) {
        (
            self.connected_peers.len(),
            self.limiter.len(),
            self.inflight.len(),
            self.seen.len(),
        )
    }

    fn send(&mut self, peer_id: PeerId, rpc: FloodsubRpc) {
        *self.inflight.entry(peer_id).or_insert(0) += 1;
        self.events.push_back(ToSwarm::NotifyHandler {
            peer_id,
            handler: NotifyHandler::Any,
            event: rpc,
        });
    }

    fn key(&self, m: &FloodsubMessage) -> u64 {
        let mut h = self.hasher.build_hasher();
        m.source.hash(&mut h);
        m.sequence_number.hash(&mut h);
        h.finish()
    }

    /// True if new. Bounded FIFO.
    fn mark_seen(&mut self, key: u64) -> bool {
        if !self.seen.insert(key) {
            return false;
        }
        self.seen_order.push_back(key);
        if self.seen_order.len() > DEDUP_CAP {
            if let Some(old) = self.seen_order.pop_front() {
                self.seen.remove(&old);
            }
        }
        true
    }

    /// The ingress filter. Everything a peer sends goes through here; nothing is
    /// queued for forwarding unless it passes every check.
    pub(crate) fn handle_rpc(&mut self, from: PeerId, rpc: FloodsubRpc, now: Instant) {
        let Some(topics) = self.connected_peers.get_mut(&from) else {
            return;
        };

        for sub in rpc.subscriptions {
            match sub.action {
                FloodsubSubscriptionAction::Subscribe => {
                    // Only topics we carry; this bounds `topics` to a handful.
                    if self.subscribed_topics.contains(&sub.topic) && !topics.contains(&sub.topic) {
                        topics.push(sub.topic);
                    }
                }
                FloodsubSubscriptionAction::Unsubscribe => topics.retain(|t| t != &sub.topic),
            }
        }

        let mut to_send: Vec<(PeerId, FloodsubMessage)> = Vec::new();
        for message in rpc.messages {
            // Charged for everything, valid or not, so junk is throttled too.
            if !self.limiter.allow(from, now) {
                self.stats.dropped_rate += 1;
                continue;
            }
            if message.data.len() > self.limits.max_msg {
                self.stats.dropped_oversize += 1;
                continue;
            }
            if message.topics.len() > MAX_TOPICS_PER_MSG
                || message.sequence_number.len() > MAX_SEQNO_LEN
                || !message.topics.iter().any(|t| self.subscribed_topics.contains(t))
            {
                self.stats.dropped_invalid += 1;
                continue;
            }
            let key = self.key(&message);
            if !self.mark_seen(key) {
                self.stats.dropped_dup += 1;
                continue;
            }
            let mut recipients: Vec<PeerId> = Vec::new();
            for (peer, subscr) in self.connected_peers.iter() {
                if *peer == from || *peer == message.source {
                    continue;
                }
                if !subscr.iter().any(|t| message.topics.contains(t)) {
                    continue;
                }
                if self.inflight.get(peer).copied().unwrap_or(0) >= MAX_INFLIGHT_PER_PEER {
                    self.stats.dropped_backpressure += 1;
                    continue;
                }
                recipients.push(*peer);
            }
            if recipients.is_empty() {
                continue;
            }
            // Budget is in deliveries: one token per recipient.
            if !self.global.allow_n(recipients.len() as f64, self.limits.global_rate, self.limits.global_burst, now) {
                self.stats.dropped_global_rate += 1;
                continue;
            }
            self.stats.forwarded += 1;
            for peer in recipients {
                to_send.push((peer, message.clone()));
            }
        }

        // One RPC per recipient, batching this RPC's messages.
        let mut batched: HashMap<PeerId, Vec<FloodsubMessage>> = HashMap::new();
        for (peer, m) in to_send {
            batched.entry(peer).or_default().push(m);
        }
        for (peer, messages) in batched {
            self.send(peer, FloodsubRpc { messages, subscriptions: Vec::new() });
        }
    }

    fn peer_connected(&mut self, peer_id: PeerId) {
        let topics = self.subscribed_topics.clone();
        self.connected_peers.insert(peer_id, Vec::new());
        for topic in topics {
            self.send(peer_id, FloodsubRpc::subscribe(topic));
        }
    }

    /// `peer_id` refused the floodsub protocol: it gets no more floodsub sends and
    /// anything it might send is ignored (it is not in `connected_peers`).
    fn not_floodsub(&mut self, peer_id: &PeerId) {
        self.connected_peers.remove(peer_id);
        self.inflight.remove(peer_id);
        self.stats.not_floodsub += 1;
    }

    /// Last connection of `peer_id` closed: drop every per-peer entry.
    pub(crate) fn peer_gone(&mut self, peer_id: &PeerId) {
        self.connected_peers.remove(peer_id);
        self.limiter.remove(peer_id);
        self.inflight.remove(peer_id);
    }

    fn on_connection_established(&mut self, e: ConnectionEstablished) {
        if e.other_established > 0 {
            return;
        }
        self.peer_connected(e.peer_id);
    }

    fn on_connection_closed(&mut self, e: ConnectionClosed) {
        if e.remaining_established > 0 {
            return;
        }
        self.peer_gone(&e.peer_id);
    }

    #[cfg(test)]
    pub(crate) fn test_refuse(&mut self, peer: PeerId) {
        self.on_connection_handler_event(peer, ConnectionId::new_unchecked(7), Err(libp2p::swarm::StreamUpgradeError::NegotiationFailed));
    }

    #[cfg(test)]
    pub(crate) fn test_connect(&mut self, peer: PeerId) {
        self.peer_connected(peer);
        // Pretend the remote subscribed to everything we carry.
        let all = self.subscribed_topics.clone();
        self.connected_peers.insert(peer, all);
        self.events.clear();
        self.inflight.clear();
    }

    #[cfg(test)]
    pub(crate) fn test_sent_count(&self) -> usize {
        self.events.len()
    }

    #[cfg(test)]
    pub(crate) fn test_drain_targets(&mut self) -> Vec<(PeerId, usize)> {
        let mut out = vec![];
        while let Some(ev) = self.events.pop_front() {
            if let ToSwarm::NotifyHandler { peer_id, event, .. } = ev {
                out.push((peer_id, event.messages.len()));
            }
        }
        out
    }

    #[cfg(test)]
    pub(crate) fn local(&self) -> PeerId {
        self.local_peer_id
    }
}

impl FloodsubRpc {
    fn subscribe(topic: Topic) -> FloodsubRpc {
        FloodsubRpc {
            messages: Vec::new(),
            subscriptions: vec![FloodsubSubscription {
                topic,
                action: FloodsubSubscriptionAction::Subscribe,
            }],
        }
    }
}

impl NetworkBehaviour for Floodsub {
    type ConnectionHandler = OneShotHandler<FloodsubProtocol, FloodsubRpc, InnerMessage>;
    type ToSwarm = Infallible;

    fn handle_established_inbound_connection(
        &mut self,
        _: ConnectionId,
        _: PeerId,
        _: &Multiaddr,
        _: &Multiaddr,
    ) -> Result<THandler<Self>, ConnectionDenied> {
        Ok(Default::default())
    }

    fn handle_established_outbound_connection(
        &mut self,
        _: ConnectionId,
        _: PeerId,
        _: &Multiaddr,
        _: Endpoint,
    ) -> Result<THandler<Self>, ConnectionDenied> {
        Ok(Default::default())
    }

    fn on_connection_handler_event(
        &mut self,
        propagation_source: PeerId,
        connection_id: ConnectionId,
        event: THandlerOutEvent<Self>,
    ) {
        let rpc = match event {
            Ok(InnerMessage::Rx(rpc)) => rpc,
            Ok(InnerMessage::Sent) => {
                if let Some(n) = self.inflight.get_mut(&propagation_source) {
                    *n = n.saturating_sub(1);
                    if *n == 0 {
                        self.inflight.remove(&propagation_source);
                    }
                }
                return;
            }
            // The peer doesn't speak floodsub (a Helia browser here only for its gossipsub
            // topics). It is not an error: stop sending it floodsub and keep the connection,
            // which its other protocols are using. Closing it, as upstream floodsub does,
            // dropped every Helia browser about 10-20 s after it joined.
            Err(libp2p::swarm::StreamUpgradeError::NegotiationFailed) => {
                log::debug!("floodsub not supported by {propagation_source}; not forwarding to it");
                self.not_floodsub(&propagation_source);
                return;
            }
            Err(e) => {
                log::debug!("floodsub stream failed: {e}");
                self.events.push_back(ToSwarm::CloseConnection {
                    peer_id: propagation_source,
                    connection: CloseConnection::One(connection_id),
                });
                return;
            }
        };
        self.handle_rpc(propagation_source, rpc, Instant::now());
    }

    fn poll(&mut self, _: &mut Context<'_>) -> Poll<ToSwarm<Self::ToSwarm, THandlerInEvent<Self>>> {
        match self.events.pop_front() {
            Some(e) => Poll::Ready(e),
            None => Poll::Pending,
        }
    }

    fn on_swarm_event(&mut self, event: FromSwarm) {
        match event {
            FromSwarm::ConnectionEstablished(e) => self.on_connection_established(e),
            FromSwarm::ConnectionClosed(e) => self.on_connection_closed(e),
            _ => {}
        }
    }
}

/// Transmission between the `OneShotHandler` and the behaviour.
#[derive(Debug)]
pub enum InnerMessage {
    Rx(FloodsubRpc),
    Sent,
}

impl From<FloodsubRpc> for InnerMessage {
    fn from(rpc: FloodsubRpc) -> InnerMessage {
        InnerMessage::Rx(rpc)
    }
}

impl From<()> for InnerMessage {
    fn from(_: ()) -> InnerMessage {
        InnerMessage::Sent
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use std::time::Duration;

    const T: &str = "pocagi-swarm";

    fn limits() -> FloodsubLimits {
        FloodsubLimits { max_msg: 1024, rate: 20.0, burst: 100.0, global_rate: 1000.0, global_burst: 1000.0, max_peers: 10 }
    }

    fn msg(source: PeerId, seq: u8, len: usize, topic: &str) -> FloodsubMessage {
        FloodsubMessage { source, data: Bytes::from(vec![0u8; len]), sequence_number: vec![seq], topics: vec![Topic::new(topic)] }
    }

    fn rpc(messages: Vec<FloodsubMessage>) -> FloodsubRpc {
        FloodsubRpc { messages, subscriptions: vec![] }
    }

    fn setup(n: usize) -> (Floodsub, Vec<PeerId>) {
        let mut f = Floodsub::new(PeerId::random(), limits());
        f.subscribe(Topic::new(T));
        let peers: Vec<PeerId> = (0..n).map(|_| PeerId::random()).collect();
        for p in &peers {
            f.test_connect(*p);
        }
        (f, peers)
    }

    #[test]
    fn forwards_to_everyone_but_sender_once() {
        let (mut f, p) = setup(3);
        let now = Instant::now();
        f.handle_rpc(p[0], rpc(vec![msg(p[0], 1, 10, T)]), now);
        let mut targets: Vec<PeerId> = f.test_drain_targets().into_iter().map(|t| t.0).collect();
        targets.sort();
        let mut want = vec![p[1], p[2]];
        want.sort();
        assert_eq!(targets, want);
        // The same message again (even via another peer) is never forwarded twice.
        f.handle_rpc(p[1], rpc(vec![msg(p[0], 1, 10, T)]), now);
        assert!(f.test_drain_targets().is_empty());
        assert_eq!(f.take_stats().dropped_dup, 1);
    }

    #[test]
    fn size_cap_drops_and_counts() {
        let (mut f, p) = setup(2);
        let now = Instant::now();
        f.handle_rpc(p[0], rpc(vec![msg(p[0], 1, 1024, T), msg(p[0], 2, 1025, T)]), now);
        assert_eq!(f.test_drain_targets(), vec![(p[1], 1)]);
        let s = f.take_stats();
        assert_eq!((s.forwarded, s.dropped_oversize), (1, 1));
    }

    #[test]
    fn per_peer_rate_limit_burst_then_drop_then_refill() {
        let (mut f, p) = setup(2);
        let t0 = Instant::now();
        let flood: Vec<_> = (0..150u8).map(|i| msg(p[0], i, 1, T)).collect();
        f.handle_rpc(p[0], rpc(flood), t0);
        let s = f.take_stats();
        assert_eq!(s.forwarded, 100);
        assert_eq!(s.dropped_rate, 50);
        // A well-behaved peer is unaffected by the flooder.
        f.handle_rpc(p[1], rpc(vec![msg(p[1], 200, 1, T)]), t0);
        assert_eq!(f.take_stats().forwarded, 1);
        // One second later the flooder has 20 tokens again.
        let t1 = t0 + Duration::from_secs(1);
        let more: Vec<_> = (0..30u8).map(|i| msg(p[0], 100 + i, 1, T)).collect();
        f.handle_rpc(p[0], rpc(more), t1);
        assert_eq!(f.take_stats().forwarded, 20);
    }

    #[test]
    fn global_budget_counts_deliveries() {
        let mut l = limits();
        l.global_rate = 1.0;
        l.global_burst = 5.0;
        let mut f = Floodsub::new(PeerId::random(), l);
        f.subscribe(Topic::new(T));
        let p: Vec<PeerId> = (0..3).map(|_| PeerId::random()).collect();
        for x in &p {
            f.test_connect(*x);
        }
        let now = Instant::now();
        f.handle_rpc(p[0], rpc((0..4u8).map(|i| msg(p[0], i, 1, T)).collect()), now);
        f.handle_rpc(p[1], rpc((0..4u8).map(|i| msg(p[1], i, 1, T)).collect()), now);
        let s = f.take_stats();
        // Each message has two recipients (cost 2): 2 fit in burst 5, the rest are dropped.
        assert_eq!((s.forwarded, s.dropped_global_rate), (2, 6));
    }

    #[test]
    fn foreign_topics_and_junk_are_dropped() {
        let (mut f, p) = setup(2);
        let now = Instant::now();
        let mut many = msg(p[0], 3, 1, T);
        many.topics = (0..9).map(|i| Topic::new(format!("{T}{i}"))).collect();
        let mut long_seq = msg(p[0], 4, 1, T);
        long_seq.sequence_number = vec![0; 65];
        f.handle_rpc(p[0], rpc(vec![msg(p[0], 1, 1, "other"), many, long_seq]), now);
        assert!(f.test_drain_targets().is_empty());
        assert_eq!(f.take_stats().dropped_invalid, 3);
    }

    #[test]
    fn peers_only_subscribe_to_carried_topics() {
        let (mut f, p) = setup(1);
        let subs = (0..1000)
            .map(|i| FloodsubSubscription { topic: Topic::new(format!("t{i}")), action: FloodsubSubscriptionAction::Subscribe })
            .collect();
        f.handle_rpc(p[0], FloodsubRpc { messages: vec![], subscriptions: subs }, Instant::now());
        assert!(f.connected_peers[&p[0]].len() <= 1);
    }

    #[test]
    fn dedup_is_bounded() {
        let (mut f, p) = setup(2);
        let now = Instant::now();
        for i in 0..(DEDUP_CAP + 100) as u32 {
            let m = FloodsubMessage { source: p[0], data: Bytes::new(), sequence_number: i.to_be_bytes().to_vec(), topics: vec![Topic::new(T)] };
            f.handle_rpc(p[0], rpc(vec![m]), now + Duration::from_secs(i as u64));
            f.events.clear();
            f.inflight.clear();
        }
        assert_eq!(f.seen.len(), DEDUP_CAP);
        assert_eq!(f.seen_order.len(), DEDUP_CAP);
    }

    #[test]
    fn per_peer_state_is_cleaned_on_disconnect_and_capped() {
        let (mut f, p) = setup(3);
        let now = Instant::now();
        for x in &p {
            f.handle_rpc(*x, rpc(vec![msg(*x, 1, 1, T)]), now);
        }
        let (conn, lim, infl, _) = f.state_sizes();
        assert_eq!((conn, lim), (3, 3));
        assert!(infl > 0);
        f.peer_gone(&p[0]);
        f.peer_gone(&p[1]);
        let (conn, lim, infl_after, _) = f.state_sizes();
        assert_eq!((conn, lim), (1, 1));
        assert!(infl_after <= 1);
        f.peer_gone(&p[2]);
        let (c, l, i, _) = f.state_sizes();
        assert_eq!((c, l, i), (0, 0, 0));
        // Messages from a peer we no longer know are ignored and allocate nothing.
        f.handle_rpc(p[0], rpc(vec![msg(p[0], 9, 1, T)]), now);
        assert_eq!(f.state_sizes().1, 0);
        // Limiter table cap (10) holds even if peers kept connecting.
        for _ in 0..30 {
            let q = PeerId::random();
            f.test_connect(q);
            f.handle_rpc(q, rpc(vec![msg(q, 1, 1, T)]), now);
        }
        assert!(f.state_sizes().1 <= 10);
        let _ = f.local();
        let _ = f.test_sent_count();
    }

    #[test]
    fn backpressure_caps_unconfirmed_sends() {
        let mut l = limits();
        l.burst = 100_000.0;
        l.rate = 100_000.0;
        l.global_burst = 100_000.0;
        l.global_rate = 100_000.0;
        let mut f = Floodsub::new(PeerId::random(), l);
        f.subscribe(Topic::new(T));
        let (a, b) = (PeerId::random(), PeerId::random());
        f.test_connect(a);
        f.test_connect(b);
        let now = Instant::now();
        for i in 0..(MAX_INFLIGHT_PER_PEER as u32 + 50) {
            let m = FloodsubMessage { source: a, data: Bytes::new(), sequence_number: i.to_be_bytes().to_vec(), topics: vec![Topic::new(T)] };
            f.handle_rpc(a, rpc(vec![m]), now);
        }
        assert_eq!(f.inflight[&b], MAX_INFLIGHT_PER_PEER);
        assert_eq!(f.take_stats().dropped_backpressure, 50);
    }

    #[test]
    fn a_peer_without_floodsub_is_kept_connected_and_skipped() {
        let mut l = limits();
        l.burst = 1000.0;
        l.rate = 1000.0;
        let mut f = Floodsub::new(PeerId::random(), l);
        f.subscribe(Topic::new(T));
        let (a, b, helia) = (PeerId::random(), PeerId::random(), PeerId::random());
        for p in [a, b, helia] {
            f.test_connect(p);
        }
        f.events.clear();
        f.test_refuse(helia);
        // No CloseConnection: its gossipsub (Helia) keeps using the connection.
        assert!(f.events.iter().all(|e| !matches!(e, ToSwarm::CloseConnection { .. })), "connection kept");
        assert!(!f.connected_peers.contains_key(&helia) && !f.inflight.contains_key(&helia));
        assert_eq!(f.take_stats().not_floodsub, 1);
        // Real floodsub peers still get forwarded messages.
        f.handle_rpc(a, rpc(vec![msg(a, 1, 1, T)]), Instant::now());
        assert_eq!(f.inflight.get(&b).copied(), Some(1));
        // Anything the refusing peer might send is ignored.
        f.handle_rpc(helia, rpc(vec![msg(helia, 2, 1, T)]), Instant::now());
        assert_eq!(f.take_stats().forwarded, 1);
    }
}
