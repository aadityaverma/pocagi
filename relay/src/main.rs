//! Transport A's server half.
//!
//! Browsers cannot dial each other over libp2p WebSockets, so they all dial this
//! node and its floodsub forwards between them. It carries the same opaque
//! `Envelope` JSON as the WebSocket hub and never parses it: the swarm protocol
//! stays entirely in the browser.
//!
//! It also carries Helia's two gossipsub topics (`pocagi/shards/v1` and
//! `pocagi/signal/<room>`) so browsers running Helia can reach each other over the
//! public internet: see `topics.rs` for exactly what is relayed and the caps.
//!
//! Listens on plain `ws://`; TLS is terminated in front of it, because the page
//! is served over HTTPS and a bare `ws://` endpoint is blocked as mixed content.

mod floodsub;
mod limits;
mod topics;

use std::collections::HashMap;
use std::time::{Duration, Instant};

use futures::StreamExt as _;
use crate::floodsub::{Floodsub, FloodsubLimits, Topic as FloodTopic};
use crate::limits::{KeyedLimiter, Limits};
use libp2p::{
    connection_limits::{self, ConnectionLimits},
    gossipsub::{
        self, IdentTopic, IdentityTransform, MessageAcceptance, MessageAuthenticity, MessageId,
        TopicHash, TopicSubscriptionFilter, ValidationMode,
    },
    identify, identity, noise, ping,
    swarm::{NetworkBehaviour, SwarmEvent},
    tcp, yamux, Multiaddr, PeerId, SwarmBuilder,
};

/// Must match the topic the browser transport subscribes to.
const TOPIC: &str = "pocagi-swarm";

/// Only the two Helia topic forms may be subscribed to, by us or by a peer. Peer
/// subscriptions to anything else are dropped, so such topics never gain a
/// forwarding mesh here.
struct HeliaTopics;

impl TopicSubscriptionFilter for HeliaTopics {
    fn can_subscribe(&mut self, topic: &TopicHash) -> bool {
        topics::classify(topic.as_str()).is_some()
    }
}

/// Message id exactly as js-libp2p-gossipsub computes it under StrictSign:
/// the sender's public key (protobuf) followed by the 8-byte big-endian seqno.
/// For an Ed25519 peer the key protobuf is the tail of its identity-multihash
/// peer id. Matching it keeps dedup and IHAVE/IWANT consistent with browsers.
fn message_id(m: &gossipsub::Message) -> MessageId {
    let mut id = Vec::new();
    if let Some(src) = &m.source {
        let b = src.to_bytes();
        // 0x00 = identity multihash, 0x24 = 36-byte key protobuf.
        if b.len() == 38 && b[0] == 0x00 && b[1] == 0x24 {
            id.extend_from_slice(&b[2..]);
        } else {
            id.extend_from_slice(&b);
        }
    }
    id.extend_from_slice(&m.sequence_number.unwrap_or(0).to_be_bytes());
    MessageId::from(id)
}

fn gossipsub_config() -> Result<gossipsub::Config, String> {
    gossipsub::ConfigBuilder::default()
        // Browsers (js StrictSign) sign every message with from+seqno+signature.
        // Strict rejects anything unsigned, so the relay cannot be used to inject
        // anonymous junk; the original signature survives forwarding.
        .validation_mode(ValidationMode::Strict)
        .message_id_fn(message_id)
        // Per-topic size limits are applied in `main` (validate_messages); this is
        // the hard ceiling for the largest topic (shard announcements).
        .max_transmit_size(topics::MAX_SHARDS_MSG + 1024)
        .validate_messages()
        // A browser connects INBOUND to us, so we never have outbound mesh peers;
        // the default of 2 would make the config invalid and block grafting.
        .mesh_outbound_min(0)
        // Rooms hold a handful of peers. Keep everyone in the mesh (no pruning
        // down to 6 and falling back to slow IHAVE/IWANT gossip) and graft eagerly.
        .mesh_n_low(1)
        .mesh_n(32)
        .mesh_n_high(64)
        .flood_publish(true)
        .duplicate_cache_time(Duration::from_secs(120))
        .heartbeat_interval(Duration::from_secs(1))
        .build()
        .map_err(|e| e.to_string())
}

#[derive(NetworkBehaviour)]
struct RelayBehaviour {
    // First, so a refused connection never reaches the protocol behaviours.
    limits: connection_limits::Behaviour,
    floodsub: Floodsub,
    gossipsub: gossipsub::Behaviour<IdentityTransform, HeliaTopics>,
    // Without identify, browser peers and this node never learn each other's
    // supported protocols and floodsub can silently fail to establish.
    identify: identify::Behaviour,
    ping: ping::Behaviour,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    let port: u16 = std::env::var("RELAY_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(9090);

    // A stable identity would be better, but the browsers dial by address and
    // never pin the peer id, so a fresh key per start is harmless.
    let lim = Limits::from_env();
    log::info!("limits: {lim:?}");

    let keypair = identity::Keypair::generate_ed25519();
    let local_peer_id = PeerId::from(keypair.public());
    log::info!("relay peer id: {local_peer_id}");

    let topic = FloodTopic::new(TOPIC);

    let mut gossipsub = gossipsub::Behaviour::new_with_subscription_filter(
        MessageAuthenticity::Signed(keypair.clone()),
        gossipsub_config().map_err(anyhow::Error::msg)?,
        None,
        HeliaTopics,
    )
    .map_err(anyhow::Error::msg)?;
    // The shard topic is always carried.
    gossipsub.subscribe(&IdentTopic::new(topics::SHARDS_TOPIC))?;

    let mut swarm = SwarmBuilder::with_existing_identity(keypair)
        .with_tokio()
        .with_tcp(
            tcp::Config::default().nodelay(true),
            noise::Config::new,
            yamux::Config::default,
        )?
        .with_websocket(noise::Config::new, yamux::Config::default)
        .await?
        .with_behaviour(|key| {
            let mut floodsub = Floodsub::new(PeerId::from(key.public()), FloodsubLimits::from(&lim));
            // The relay must itself subscribe, or it has no reason to forward.
            floodsub.subscribe(topic.clone());
            RelayBehaviour {
                limits: connection_limits::Behaviour::new(
                    ConnectionLimits::default()
                        .with_max_established(Some(lim.max_conns))
                        .with_max_established_per_peer(Some(lim.max_conns_per_peer))
                        .with_max_pending_incoming(Some(lim.max_pending_incoming)),
                ),
                floodsub,
                gossipsub,
                identify: identify::Behaviour::new(identify::Config::new(
                    "/pocagi-swarm/1".into(),
                    key.public(),
                )),
                ping: ping::Behaviour::new(ping::Config::new().with_interval(lim.ping)),
            }
        })?
        .with_swarm_config(|cfg| cfg.with_idle_connection_timeout(lim.idle))
        .build();

    let listen: Multiaddr = format!("/ip4/0.0.0.0/tcp/{port}/ws").parse()?;
    swarm.listen_on(listen)?;

    let mut connected = 0usize;
    let mut book = topics::TopicBook::default();
    let mut sweep = tokio::time::interval(Duration::from_secs(30));
    // Counter summary once a minute (RELAY_STATS_SECS only shortens it for load tests).
    let stats_secs: u64 = std::env::var("RELAY_STATS_SECS").ok().and_then(|v| v.parse().ok()).filter(|v| *v > 0).unwrap_or(60);
    let mut report = tokio::time::interval(Duration::from_secs(stats_secs));
    report.tick().await;
    // Gossipsub publish rate per propagation source, enforced via validation.
    let mut gossip_limiter: KeyedLimiter<PeerId> =
        KeyedLimiter::new(lim.gossip_rate, lim.gossip_burst, lim.max_conns as usize * 2);
    let mut gstats = GossipStats::default();

    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                log::info!("shutting down");
                return Ok(());
            }
            _ = sweep.tick() => {
                let counts = subscriber_counts(swarm.behaviour());
                let gone = book.sweep(Instant::now(), topics::IDLE_AFTER, &|t| counts.get(t).copied().unwrap_or(0));
                unsubscribe_all(swarm.behaviour_mut(), gone);
            }
            _ = report.tick() => {
                let f = swarm.behaviour_mut().floodsub.take_stats();
                let g = std::mem::take(&mut gstats);
                let (fp, fl, fi, fs) = swarm.behaviour().floodsub.state_sizes();
                log::info!(
                    "stats: conns={connected} | floodsub forwarded={} dropped={} (oversize={} rate={} global_rate={} invalid={} backpressure={}) dup={} not_floodsub={} | gossipsub accepted={} rejected={} (rate={} size={} topic={}) | state: flood_peers={fp} flood_limiter={fl} flood_inflight={fi} flood_seen={fs} gossip_limiter={}",
                    f.forwarded, f.dropped(), f.dropped_oversize, f.dropped_rate, f.dropped_global_rate,
                    f.dropped_invalid, f.dropped_backpressure, f.dropped_dup, f.not_floodsub,
                    g.accepted, g.rejected(), g.rejected_rate, g.rejected_size, g.rejected_topic,
                    gossip_limiter.len(),
                );
            }
            event = swarm.select_next_some() => match event {
                SwarmEvent::NewListenAddr { address, .. } => {
                    log::info!("listening on {address}");
                }
                SwarmEvent::ConnectionEstablished { peer_id, .. } => {
                    // Floodsub tracks the peer itself (it sees the swarm events).
                    // Per-connection logs are debug: under attack they would flood the journal.
                    connected += 1;
                    log::debug!("peer joined: {peer_id} ({connected} connected)");
                }
                SwarmEvent::ConnectionClosed { peer_id, num_established, cause, .. } => {
                    connected = connected.saturating_sub(1);
                    if num_established == 0 {
                        gossip_limiter.remove(&peer_id);
                    }
                    log::debug!("peer left: {peer_id} ({connected} connected), cause: {cause:?}");
                }
                SwarmEvent::Behaviour(RelayBehaviourEvent::Gossipsub(ev)) => match ev {
                    gossipsub::Event::Subscribed { peer_id, topic } => {
                        // On-demand: carry a signal topic once a browser asks for it.
                        let name = topic.as_str();
                        if topics::classify(name) == Some(topics::Kind::Signal) {
                            let counts = subscriber_counts(swarm.behaviour());
                            let (admit, freed) = book.admit(name, Instant::now(), |t| counts.get(t).copied().unwrap_or(0));
                            unsubscribe_all(swarm.behaviour_mut(), freed);
                            match admit {
                                topics::Admit::New => {
                                    log::info!("carrying {name} ({} signal topics)", book.len());
                                    if let Err(e) = swarm.behaviour_mut().gossipsub.subscribe(&IdentTopic::new(name)) {
                                        log::warn!("subscribe {name} failed: {e}");
                                    }
                                }
                                topics::Admit::Existing => {}
                                topics::Admit::Rejected => {
                                    log::warn!("signal topic cap reached; ignoring {name} from {peer_id}");
                                }
                            }
                        }
                    }
                    gossipsub::Event::Message { propagation_source, message_id, message } => {
                        // validate_messages is on: nothing is forwarded until we accept.
                        let name = message.topic.as_str();
                        let now = Instant::now();
                        let verdict = if !gossip_limiter.allow(propagation_source, now) {
                            gstats.rejected_rate += 1;
                            MessageAcceptance::Reject
                        } else {
                            match topics::classify(name) {
                                Some(kind) if message.data.len() <= topics::max_message_len(kind) => {
                                    book.touch(name, now);
                                    gstats.accepted += 1;
                                    MessageAcceptance::Accept
                                }
                                Some(_) => {
                                    gstats.rejected_size += 1;
                                    MessageAcceptance::Reject
                                }
                                None => {
                                    gstats.rejected_topic += 1;
                                    MessageAcceptance::Reject
                                }
                            }
                        };
                        let _ = swarm.behaviour_mut().gossipsub.report_message_validation_result(&message_id, &propagation_source, verdict);
                    }
                    _ => {}
                },
                SwarmEvent::Behaviour(RelayBehaviourEvent::Identify(
                    identify::Event::Received { peer_id, .. },
                )) => {
                    log::debug!("identified {peer_id}");
                }
                _ => {}
            },
        }
    }
}

#[derive(Default)]
struct GossipStats {
    accepted: u64,
    rejected_rate: u64,
    rejected_size: u64,
    rejected_topic: u64,
}

impl GossipStats {
    fn rejected(&self) -> u64 {
        self.rejected_rate + self.rejected_size + self.rejected_topic
    }
}

/// How many connected peers are subscribed to each topic.
fn subscriber_counts(b: &RelayBehaviour) -> HashMap<String, usize> {
    let mut m = HashMap::new();
    for (_, ts) in b.gossipsub.all_peers() {
        for t in ts {
            *m.entry(t.as_str().to_string()).or_insert(0) += 1;
        }
    }
    m
}

fn unsubscribe_all(b: &mut RelayBehaviour, gone: Vec<String>) {
    for t in gone {
        log::info!("releasing idle topic {t}");
        let _ = b.gossipsub.unsubscribe(&IdentTopic::new(t));
    }
}
