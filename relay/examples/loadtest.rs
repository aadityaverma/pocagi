//! Load test for pocagi-relay: spawns the release binary, opens ~600 WebSocket libp2p
//! connections, has one peer flood the floodsub topic, and checks that the relay
//! stays up, RSS stays bounded and a normal peer still gets messages quickly.
//!
//!   cargo build --release && cargo run --release --example loadtest -- \
//!       target/release/pocagi-relay [conns=600] [flood_secs=25]
//!   cargo run --release --example loadtest -- <binary> idle     # idle-timeout probe
//!
//! Client side is upstream libp2p-floodsub (the relay uses its own vendored copy),
//! so this also checks wire compatibility.

use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, AtomicU8, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures::StreamExt as _;
use libp2p::{
    floodsub::{Floodsub, FloodsubEvent, Topic},
    noise,
    swarm::{dial_opts::DialOpts, NetworkBehaviour, SwarmEvent},
    tcp, yamux, Multiaddr, SwarmBuilder,
};

const PORT: u16 = 19090;

#[derive(Default)]
struct Shared {
    established: AtomicU64,
    closed: AtomicU64,
    failed: AtomicU64,
    recv: AtomicU64,
    flood_sent: AtomicU64,
    phase: AtomicU8,
    stop: AtomicU8,
    lat: Mutex<Vec<(u8, u64)>>,
    lat_t: Mutex<Vec<(u64, u64)>>,
    t0: Mutex<Option<Instant>>,
}

#[derive(NetworkBehaviour)]
struct C {
    floodsub: Floodsub,
}

#[derive(Clone, Copy, PartialEq)]
enum Role {
    Idle,
    Probe,
    Pub,
    Flood,
}

fn now_us() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_micros() as u64
}

async fn client(addr: Multiaddr, role: Role, sh: Arc<Shared>, idle_secs: u64) {
    let mut swarm = match async {
        anyhow::Ok(
            SwarmBuilder::with_new_identity()
                .with_tokio()
                .with_tcp(tcp::Config::default(), noise::Config::new, yamux::Config::default)?
                .with_websocket(noise::Config::new, yamux::Config::default)
                .await?
                .with_behaviour(|key| {
                    let mut f = Floodsub::new(key.public().to_peer_id());
                    f.subscribe(Topic::new("pocagi-swarm"));
                    C { floodsub: f }
                })?
                .with_swarm_config(|c| c.with_idle_connection_timeout(Duration::from_secs(idle_secs)))
                .build(),
        )
    }
    .await
    {
        Ok(s) => s,
        Err(_) => {
            sh.failed.fetch_add(1, Relaxed);
            return;
        }
    };
    let opts = DialOpts::unknown_peer_id().address(addr).build();
    let my_dial = opts.connection_id();
    if swarm.dial(opts).is_err() {
        sh.failed.fetch_add(1, Relaxed);
        return;
    }
    let topic = Topic::new("pocagi-swarm");
    let mut tick = tokio::time::interval(match role {
        Role::Flood => Duration::from_millis(2),
        _ => Duration::from_millis(200),
    });
    let mut up = false;
    loop {
        if sh.stop.load(Relaxed) == 1 {
            return;
        }
        tokio::select! {
            ev = swarm.select_next_some() => match ev {
                SwarmEvent::ConnectionEstablished { peer_id, connection_id, .. } if connection_id == my_dial => {
                    up = true;
                    sh.established.fetch_add(1, Relaxed);
                    swarm.behaviour_mut().floodsub.add_node_to_partial_view(peer_id);
                }
                SwarmEvent::ConnectionClosed { connection_id, .. } if connection_id == my_dial => {
                    sh.closed.fetch_add(1, Relaxed);
                    return;
                }
                SwarmEvent::OutgoingConnectionError { connection_id, .. } if connection_id == my_dial => {
                    sh.failed.fetch_add(1, Relaxed);
                    return;
                }
                SwarmEvent::Behaviour(CEvent::Floodsub(FloodsubEvent::Message(m))) => {
                    sh.recv.fetch_add(1, Relaxed);
                    if role == Role::Probe && m.data.len() >= 8 {
                        let t = u64::from_le_bytes(m.data[..8].try_into().unwrap());
                        let d = now_us().saturating_sub(t);
                        sh.lat.lock().unwrap().push((sh.phase.load(Relaxed), d));
                        if let Some(t0) = *sh.t0.lock().unwrap() {
                            sh.lat_t.lock().unwrap().push((t0.elapsed().as_secs(), d));
                        }
                    }
                }
                _ => {}
            },
            _ = tick.tick(), if up && (role == Role::Pub || role == Role::Flood) => {
                let mut payload = now_us().to_le_bytes().to_vec();
                payload.extend_from_slice(&[7u8; 100]);
                if role == Role::Pub {
                    swarm.behaviour_mut().floodsub.publish_any(topic.clone(), payload);
                } else if sh.phase.load(Relaxed) == 2 {
                    for _ in 0..10 {
                        swarm.behaviour_mut().floodsub.publish_any(topic.clone(), payload.clone());
                    }
                    sh.flood_sent.fetch_add(10, Relaxed);
                }
            }
        }
    }
}

fn rss_kb(pid: u32) -> u64 {
    let o = Command::new("ps").args(["-o", "rss=", "-p", &pid.to_string()]).output().unwrap();
    String::from_utf8_lossy(&o.stdout).trim().parse().unwrap_or(0)
}

fn spawn_relay(bin: &str, envs: &[(&str, String)]) -> (Child, Arc<Mutex<Vec<String>>>) {
    let mut cmd = Command::new(bin);
    cmd.env("RELAY_PORT", PORT.to_string()).env("RUST_LOG", "info").stderr(Stdio::piped()).stdout(Stdio::null());
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let mut child = cmd.spawn().expect("spawn relay");
    let lines = Arc::new(Mutex::new(Vec::new()));
    let l2 = lines.clone();
    let err = child.stderr.take().unwrap();
    std::thread::spawn(move || {
        for line in BufReader::new(err).lines().map_while(Result::ok) {
            l2.lock().unwrap().push(line);
        }
    });
    let t = Instant::now();
    while !lines.lock().unwrap().iter().any(|l| l.contains("listening on")) {
        assert!(t.elapsed() < Duration::from_secs(10), "relay did not start");
        std::thread::sleep(Duration::from_millis(50));
    }
    (child, lines)
}

fn pct(v: &mut Vec<u64>, p: f64) -> f64 {
    if v.is_empty() {
        return f64::NAN;
    }
    v.sort();
    v[((v.len() - 1) as f64 * p) as usize] as f64 / 1000.0
}

#[tokio::main]
async fn main() {
    let a: Vec<String> = std::env::args().collect();
    let bin = a.get(1).expect("usage: loadtest <relay-binary> [conns] [flood_secs] | idle").clone();
    let addr: Multiaddr = format!("/ip4/127.0.0.1/tcp/{PORT}/ws").parse().unwrap();
    let sh = Arc::new(Shared::default());

    if a.get(2).map(|s| s.as_str()) == Some("idle") {
        // Does a quiet floodsub-only client survive RELAY_IDLE_SECS?
        let (mut child, _l) = spawn_relay(&bin, &[("RELAY_IDLE_SECS", "10".into())]);
        let t = Instant::now();
        tokio::spawn(client(addr, Role::Idle, sh.clone(), 600));
        while sh.closed.load(Relaxed) == 0 && t.elapsed() < Duration::from_secs(40) {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        println!("idle probe: established={} closed_after={:?} (RELAY_IDLE_SECS=10, ping 25s)", sh.established.load(Relaxed), if sh.closed.load(Relaxed) > 0 { Some(t.elapsed()) } else { None });
        let _ = child.kill();
        return;
    }

    let conns: usize = a.get(2).and_then(|s| s.parse().ok()).unwrap_or(600);
    let flood_secs: u64 = a.get(3).and_then(|s| s.parse().ok()).unwrap_or(25);
    let (mut child, lines) = spawn_relay(&bin, &[("RELAY_STATS_SECS", "10".into())]);
    let pid = child.id();
    let rss0 = rss_kb(pid);
    let max_rss = Arc::new(AtomicU64::new(rss0));
    {
        let m = max_rss.clone();
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(250));
            let r = rss_kb(pid);
            if r == 0 {
                return;
            }
            m.fetch_max(r, Relaxed);
        });
    }

    // Normal peers first, so they are definitely admitted.
    tokio::spawn(client(addr.clone(), Role::Probe, sh.clone(), 600));
    tokio::spawn(client(addr.clone(), Role::Pub, sh.clone(), 600));
    // The flooder connects now but stays silent until phase 2.
    tokio::spawn(client(addr.clone(), Role::Flood, sh.clone(), 600));
    tokio::time::sleep(Duration::from_secs(2)).await;
    println!("normal peers up: {} (relay RSS {} KiB at start)", sh.established.load(Relaxed), rss0);

    // Ramp: batches of 40 (the relay allows 64 pending handshakes).
    let mut launched = 0;
    while launched < conns {
        for _ in 0..40.min(conns - launched) {
            tokio::spawn(client(addr.clone(), Role::Idle, sh.clone(), 600));
            launched += 1;
        }
        tokio::time::sleep(Duration::from_millis(400)).await;
    }
    tokio::time::sleep(Duration::from_secs(4)).await;
    let est = sh.established.load(Relaxed);
    let closed = sh.closed.load(Relaxed);
    let failed = sh.failed.load(Relaxed);
    let alive = est - closed;
    let rss_conns = rss_kb(pid);
    println!("ramp: attempted={} established={} closed_by_relay={} failed={} alive_now={} relay RSS {} KiB", conns + 3, est, closed, failed, alive, rss_conns);

    // Baseline latency with all connections held and no flood.
    sh.phase.store(1, Relaxed);
    tokio::time::sleep(Duration::from_secs(6)).await;
    // Flood.
    *sh.t0.lock().unwrap() = Some(Instant::now());
    sh.phase.store(2, Relaxed);
    tokio::time::sleep(Duration::from_secs(flood_secs)).await;
    let rss_flood = rss_kb(pid);
    sh.phase.store(3, Relaxed);
    tokio::time::sleep(Duration::from_secs(6)).await;

    let alive_relay = child.try_wait().unwrap().is_none();
    let rss_end = rss_kb(pid);
    sh.stop.store(1, Relaxed);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let _ = child.kill();
    let _ = child.wait();

    let lat = sh.lat.lock().unwrap().clone();
    for (ph, name) in [(1u8, "baseline (no flood)"), (2, "during flood"), (3, "after flood")] {
        let mut v: Vec<u64> = lat.iter().filter(|(p, _)| *p == ph).map(|(_, d)| *d).collect();
        let n = v.len();
        let max = v.iter().max().copied().unwrap_or(0) as f64 / 1000.0;
        println!("normal-peer latency {name}: n={n} p50={:.1}ms p99={:.1}ms max={:.1}ms", pct(&mut v, 0.5), pct(&mut v, 0.99), max);
    }
    let lt = sh.lat_t.lock().unwrap().clone();
    let per_s: Vec<String> = (0..flood_secs + 6).map(|sec| {
        let m = lt.iter().filter(|(t, _)| *t == sec).map(|(_, d)| *d).max().unwrap_or(0);
        format!("{}", m / 1000)
    }).collect();
    println!("max normal-peer latency (ms) per second since flood start: {}", per_s.join(" "));
    println!("flooder offered {} msgs; clients received {} floodsub msgs in total", sh.flood_sent.load(Relaxed), sh.recv.load(Relaxed));
    println!("relay alive at end: {alive_relay}; RSS KiB: start={rss0} with_conns={rss_conns} during_flood={rss_flood} end={rss_end} max={}", max_rss.load(Relaxed));
    println!("relay stats lines (10 s window each):");
    for l in lines.lock().unwrap().iter().filter(|l| l.contains("stats:")) {
        println!("  {l}");
    }
    let max_mb = max_rss.load(Relaxed) as f64 / 1024.0;
    println!("max RSS {max_mb:.1} MiB");
    assert!(alive_relay, "relay died");
    assert!(max_mb < 100.0, "RSS above 100 MiB");
    assert!(alive <= 500, "connection limit not enforced");
}
