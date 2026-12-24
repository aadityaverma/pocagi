//! The session board's live view, without a browser. `board live run` starts it; see `board.rs`.
//!
//!   pocagi-board --key FILE --show-key
//!   pocagi-board --key FILE --name MACHINE --peers FILE --status FILE --view FILE --ip ADDRESS --broker URL ...
//!
//! It opens no port that accepts strangers, writes only the view file and the key file, and
//! stops when stdin closes, so it can't outlive the program that started it.

use pocagi_agent::board::{check_allowlist, new_id, room, topics, Allowlist, Node, MAX_STATUS};
use pocagi_agent::carrier::mqtt::{MqttBroker, Rendezvous};
use pocagi_agent::net::secret::load_or_create;
use pocagi_swarm_core::identity::{hex_encode, Identity};
use serde_json::{Map, Value};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// A status file older than this means its writer is stuck or gone.
const STATUS_TTL: Duration = Duration::from_secs(60);

fn fail(what: impl std::fmt::Display) -> ! {
    eprintln!("pocagi-board: {what}");
    std::process::exit(2)
}

fn status(path: &Path) -> Option<Map<String, Value>> {
    let age = std::fs::metadata(path).ok()?.modified().ok()?.elapsed().unwrap_or_default();
    let text = std::fs::read_to_string(path).ok().filter(|t| t.len() <= MAX_STATUS && age < STATUS_TTL)?;
    serde_json::from_str(&text).ok()
}

fn write_view(path: &Path, view: &Value) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, view.to_string())?;
    std::fs::rename(tmp, path)
}

fn main() {
    let (mut key, mut name, mut peers, mut status_file, mut view, mut ip) = (None, None, None, None, None, None);
    let (mut brokers, mut show_key) = (Vec::new(), false);
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        if a == "--show-key" {
            show_key = true;
            continue;
        }
        let v = args.next().unwrap_or_else(|| fail(format!("{a} needs a value")));
        match a.as_str() {
            "--key" => key = Some(PathBuf::from(v)),
            "--name" => name = Some(v),
            "--peers" => peers = Some(PathBuf::from(v)),
            "--status" => status_file = Some(PathBuf::from(v)),
            "--view" => view = Some(PathBuf::from(v)),
            "--ip" => ip = Some(v.parse().unwrap_or_else(|e| fail(format!("--ip: {e}")))),
            "--broker" => brokers.push(v),
            _ => fail(format!("unknown option {a}")),
        }
    }
    let need = |v: Option<PathBuf>, what: &str| v.unwrap_or_else(|| fail(format!("{what} is needed")));
    let seed = load_or_create(&need(key, "--key")).unwrap_or_else(|e| fail(format!("key: {e}")));
    let key = Identity::from_bytes(&seed);
    if show_key {
        println!("{}", hex_encode(&key.public_key_bytes()));
        return;
    }
    let name = name.unwrap_or_else(|| fail("--name is needed"));
    let ip = ip.unwrap_or_else(|| fail("--ip is needed"));
    let (status_file, view) = (need(status_file, "--status"), need(view, "--view"));
    let text = std::fs::read_to_string(need(peers, "--peers")).unwrap_or_else(|e| fail(format!("--peers: {e}")));
    let list: Allowlist = serde_json::from_str(&text).unwrap_or_else(|e| fail(format!("--peers: {e}")));
    check_allowlist(&list, &name, &key).unwrap_or_else(|e| fail(e));
    if brokers.is_empty() {
        // No default: a public broker is the owner's choice.
        fail("--broker is needed");
    }
    let (room, id) = (room(&list), new_id());
    let rendezvous = brokers
        .iter()
        .map(|u| Box::new(MqttBroker::new(u, topics(&room, &id)).unwrap_or_else(|e| fail(e))) as Box<dyn Rendezvous>)
        .collect();
    let mut node = Node::new(&name, key, list, ip, id, rendezvous).unwrap_or_else(|e| fail(e));
    std::thread::spawn(|| {
        let _ = std::io::stdin().read_to_end(&mut Vec::new());
        std::process::exit(0)
    });
    let mut ticked: Option<Instant> = None;
    loop {
        if ticked.is_none_or(|t| t.elapsed() >= Duration::from_secs(1)) {
            ticked = Some(Instant::now());
            node.set_status(status(&status_file));
            if let Err(e) = write_view(&view, &node.view()) {
                fail(format!("view: {e}"));
            }
        }
        node.step();
        std::thread::sleep(Duration::from_millis(if node.connections() == 0 { 100 } else { 20 }));
    }
}
