//! Transport A's server half.
//!
//! Browsers cannot dial each other over libp2p WebSockets, so they all dial this
//! node and its floodsub forwards between them. It carries the same opaque
//! `Envelope` JSON as the WebSocket hub and never parses it: the swarm protocol
//! stays entirely in the browser.
//!
//! Listens on plain `ws://`; TLS is terminated in front of it, because the page
//! is served over HTTPS and a bare `ws://` endpoint is blocked as mixed content.

use std::time::Duration;

use futures::StreamExt as _;
use libp2p::{
    floodsub::{self, Floodsub, FloodsubEvent},
    identify, identity, noise, ping,
    swarm::{NetworkBehaviour, SwarmEvent},
    tcp, yamux, Multiaddr, PeerId, SwarmBuilder,
};

/// Must match the topic the browser transport subscribes to.
const TOPIC: &str = "pocagi-swarm";

#[derive(NetworkBehaviour)]
struct RelayBehaviour {
    floodsub: Floodsub,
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
    let keypair = identity::Keypair::generate_ed25519();
    let local_peer_id = PeerId::from(keypair.public());
    log::info!("relay peer id: {local_peer_id}");

    let topic = floodsub::Topic::new(TOPIC);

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
            let mut floodsub = Floodsub::new(PeerId::from(key.public()));
            // The relay must itself subscribe, or it has no reason to forward.
            floodsub.subscribe(topic.clone());
            RelayBehaviour {
                floodsub,
                identify: identify::Behaviour::new(identify::Config::new(
                    "/pocagi-swarm/1".into(),
                    key.public(),
                )),
                ping: ping::Behaviour::new(ping::Config::new()),
            }
        })?
        .with_swarm_config(|cfg| cfg.with_idle_connection_timeout(Duration::from_secs(600)))
        .build();

    let listen: Multiaddr = format!("/ip4/0.0.0.0/tcp/{port}/ws").parse()?;
    swarm.listen_on(listen)?;

    let mut connected = 0usize;

    loop {
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {
                log::info!("shutting down");
                return Ok(());
            }
            event = swarm.select_next_some() => match event {
                SwarmEvent::NewListenAddr { address, .. } => {
                    log::info!("listening on {address}");
                }
                SwarmEvent::ConnectionEstablished { peer_id, .. } => {
                    connected += 1;
                    // Floodsub only forwards to peers in its partial view.
                    swarm.behaviour_mut().floodsub.add_node_to_partial_view(peer_id);
                    log::info!("peer joined: {peer_id} ({connected} connected)");
                }
                SwarmEvent::ConnectionClosed { peer_id, .. } => {
                    connected = connected.saturating_sub(1);
                    swarm.behaviour_mut().floodsub.remove_node_from_partial_view(&peer_id);
                    log::info!("peer left: {peer_id} ({connected} connected)");
                }
                SwarmEvent::Behaviour(RelayBehaviourEvent::Floodsub(
                    FloodsubEvent::Message(message),
                )) => {
                    // Opaque passthrough: the relay never parses an envelope.
                    log::debug!(
                        "relaying {} bytes from {}",
                        message.data.len(),
                        message.source
                    );
                }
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
