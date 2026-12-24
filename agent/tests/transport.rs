//! Transport tests: loopback only, temp dirs, `echo` as the only command.

use pocagi_agent::audit::AuditLog;
use pocagi_agent::mcp::McpServer;
use pocagi_agent::net::browser::BrowserGate;
use pocagi_agent::net::link::{HubLink, SwarmLink};
use pocagi_agent::net::secret::Token;
use pocagi_agent::approval::{self, Verdict, WireDecision};
use pocagi_agent::net::swarm::{self, SwarmConfig, SwarmHandle, APPROVAL_HINT, EXEC_CAP, MCP_HINT};
use pocagi_agent::policy::{Approver, GrantSpec, OwnerConsole, Policy, PolicyConfig, PolicyEngine, Role, SystemClock};
use pocagi_agent::proto::{AuditEntry, Decision, Envelope, Identity, Kind, Payload};
use pocagi_agent::ws::{bind_loopback, serve};
use pocagi_agent::{Agent, Authorizer, Config, DenyAll, PolicyAuthorizer};
use pocagi_swarm_core::crypto;
use pocagi_swarm_core::identity::{parse_and_verify_pk, sign_envelope};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, Sender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tungstenite::client::IntoClientRequest;

const MARK: &str = "pocagi-secret-7f3a";

struct Fix {
    _dir: tempfile::TempDir,
    server: McpServer,
    engine: PolicyEngine,
    console: OwnerConsole,
    root: std::path::PathBuf,
    stop: Arc<AtomicBool>,
}

impl Drop for Fix {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

/// `policy`: authorise through `PolicyAuthorizer` with an approving owner at
/// the machine; otherwise the default `DenyAll`.
fn fix(policy: bool) -> Fix {
    fix_with(policy, true)
}

/// `local_owner`: an owner at the machine approves everything at once.
fn fix_with(policy: bool, local_owner: bool) -> Fix {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("root");
    std::fs::create_dir(&root).unwrap();
    let root = root.canonicalize().unwrap();
    let (engine, console) = Policy::new(PolicyConfig::default(), Arc::new(SystemClock));
    let authz: Arc<dyn Authorizer> = if policy {
        Arc::new(PolicyAuthorizer::new(engine.clone(), None).with_approval_timeout(Duration::from_secs(5)))
    } else {
        Arc::new(DenyAll)
    };
    let agent = Arc::new(Agent::new(Config::new(vec![root.clone()], dir.path().join("audit.jsonl")), authz).unwrap());
    let stop = Arc::new(AtomicBool::new(false));
    let (c, s) = (console.clone(), stop.clone());
    std::thread::spawn(move || {
        while local_owner && !s.load(Ordering::SeqCst) {
            for p in c.pending() {
                let _ = c.approve(&p.id, Approver::LocalWindow);
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    });
    Fix { _dir: dir, server: McpServer::new(agent), engine, console, root, stop }
}

impl Fix {
    fn grant(&self, key: [u8; 32], role: Role) {
        self.console.add_grant(GrantSpec::new(key, role).folders(vec![self.root.clone()]), "test").unwrap();
    }
    fn audit(&self) -> Vec<AuditEntry> {
        AuditLog::read_all(self.server.agent().audit_path()).unwrap()
    }
    fn audit_text(&self) -> String {
        std::fs::read_to_string(self.server.agent().audit_path()).unwrap_or_default()
    }
    fn wait_refusal(&self, reason: &str) {
        let end = Instant::now() + Duration::from_secs(5);
        while Instant::now() < end {
            if self.audit().iter().any(|e| matches!(&e.decision, Decision::Deny { reason: r } if r.contains(reason))) {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("no refusal {reason:?} in audit: {}", self.audit_text());
    }
    fn runs(&self) -> usize {
        self.audit().iter().filter(|e| e.tool == "run_command").count()
    }
}

fn echo_call(id: u32) -> String {
    json!({"jsonrpc": "2.0", "id": id, "method": "tools/call",
           "params": {"name": "run_command", "arguments": {"command": format!("echo {MARK}")}}})
    .to_string()
}

fn assert_echoed(reply: &str) {
    let v: Value = serde_json::from_str(reply).unwrap();
    assert_eq!(v["result"]["isError"], false, "{v}");
    assert_eq!(v["result"]["structuredContent"]["output"].as_str().unwrap().trim(), MARK);
}

// ------------------------------------------------------------ localhost WS

const ORIGIN: &str = "https://pocagi.com";
const DEV: &str = "http://localhost:5173";

fn token() -> Token {
    Token::from_secret(&Identity::generate().to_bytes())
}

fn start_ws(f: &Fix, gate: BrowserGate) -> SocketAddr {
    let listener = bind_loopback("127.0.0.1:0".parse().unwrap()).unwrap();
    let addr = listener.local_addr().unwrap();
    let server = f.server.clone();
    std::thread::spawn(move || serve(listener, server, Arc::new(gate)));
    addr
}

type Ws = tungstenite::WebSocket<TcpStream>;

fn ws_connect(addr: SocketAddr, headers: &[(&'static str, String)]) -> Result<Ws, u16> {
    let mut req = format!("ws://{addr}/").into_client_request().unwrap();
    for (k, v) in headers {
        req.headers_mut().insert(*k, v.parse().unwrap());
    }
    let tcp = TcpStream::connect(addr).unwrap();
    tcp.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    match tungstenite::client(req, tcp) {
        Ok((ws, _)) => Ok(ws),
        Err(tungstenite::HandshakeError::Failure(tungstenite::Error::Http(r))) => Err(r.status().as_u16()),
        Err(e) => panic!("handshake: {e}"),
    }
}

fn browser_headers(origin: &str, token: &str) -> Vec<(&'static str, String)> {
    vec![("origin", origin.into()), ("sec-websocket-protocol", format!("pocagi.v1, pocagi.token.{token}"))]
}

fn ws_call(ws: &mut Ws, msg: String) -> String {
    ws.send(tungstenite::Message::text(msg)).unwrap();
    ws.read().unwrap().into_text().unwrap().as_str().to_owned()
}

#[test]
fn localhost_ws_echo_round_trip() {
    let f = fix(true);
    let key = Identity::generate().public_key_bytes();
    f.grant(key, Role::Operator);
    let t = token();
    let addr = start_ws(&f, BrowserGate::new(t.clone()).allow_origin(DEV).unwrap().acting_as(key));
    for origin in [ORIGIN, DEV] {
        let mut ws = ws_connect(addr, &browser_headers(origin, t.reveal_to_owner())).unwrap();
        assert_echoed(&ws_call(&mut ws, echo_call(1)));
    }
    let bearer = [("origin", ORIGIN.to_string()), ("authorization", format!("Bearer {}", t.reveal_to_owner()))];
    assert_echoed(&ws_call(&mut ws_connect(addr, &bearer).unwrap(), echo_call(2)));
    assert!(!f.audit_text().contains(t.reveal_to_owner()));
}

#[test]
fn localhost_ws_refusals_are_audited() {
    let f = fix(true);
    let t = token();
    let good = t.reveal_to_owner().to_string();
    let addr = start_ws(&f, BrowserGate::new(t));
    let wrong = "0".repeat(64);
    let mut rebound = browser_headers(ORIGIN, &good);
    rebound.push(("host", "evil.example".into()));
    let cases: Vec<(Vec<(&'static str, String)>, &str)> = vec![
        (browser_headers("https://evil.example", &good), "origin not allowed"),
        (browser_headers("https://pocagi.com.evil.example", &good), "origin not allowed"),
        (browser_headers(DEV, &good), "origin not allowed"),
        (vec![("authorization", format!("Bearer {good}"))], "missing or repeated origin"),
        (vec![("origin", ORIGIN.into())], "missing token"),
        (browser_headers(ORIGIN, &wrong), "wrong token"),
        (browser_headers(ORIGIN, &good[..63]), "wrong token"),
        (rebound, "host header"),
    ];
    for (i, (headers, reason)) in cases.iter().enumerate() {
        assert_eq!(ws_connect(addr, headers).err(), Some(403), "case {i}");
        f.wait_refusal(reason);
        let end = Instant::now() + Duration::from_secs(5);
        while f.audit().len() < i + 1 && Instant::now() < end {
            std::thread::sleep(Duration::from_millis(5));
        }
        assert_eq!(f.audit().len(), i + 1, "one entry per refusal");
    }
    let log = f.audit_text();
    assert!(!log.contains(&good) && !log.contains(&wrong), "token in audit log");
}

fn preflight(addr: SocketAddr, origin: &str) -> String {
    let mut s = TcpStream::connect(addr).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    write!(
        s,
        "OPTIONS / HTTP/1.1\r\nHost: {addr}\r\nOrigin: {origin}\r\nAccess-Control-Request-Method: GET\r\nAccess-Control-Request-Private-Network: true\r\n\r\n"
    )
    .unwrap();
    let mut out = String::new();
    s.read_to_string(&mut out).unwrap();
    out
}

#[test]
fn private_network_preflight_only_for_allowed_origins() {
    let f = fix(false);
    let addr = start_ws(&f, BrowserGate::new(token()));
    let ok = preflight(addr, ORIGIN);
    assert!(ok.starts_with("HTTP/1.1 204"), "{ok}");
    assert!(ok.contains("Access-Control-Allow-Private-Network: true\r\n"), "{ok}");
    assert!(ok.contains(&format!("Access-Control-Allow-Origin: {ORIGIN}\r\n")), "{ok}");
    let bad = preflight(addr, "https://evil.example");
    assert!(bad.starts_with("HTTP/1.1 403"), "{bad}");
    assert!(!bad.contains("Access-Control"), "{bad}");
    f.wait_refusal("preflight from a disallowed origin");
}

#[test]
fn only_exact_loopback_binds_and_origins_are_exact() {
    for bad in ["0.0.0.0:0", "[::]:0", "127.0.0.2:0"] {
        assert!(bind_loopback(bad.parse().unwrap()).is_err(), "{bad}");
    }
    for bad in ["*", "null", "https://*.pocagi.com", "https://pocagi.com/", "pocagi.com"] {
        assert!(BrowserGate::new(token()).allow_origin(bad).is_err(), "{bad}");
    }
}

#[test]
fn localhost_ws_is_deny_all_by_default() {
    let f = fix(false);
    let t = token();
    let addr = start_ws(&f, BrowserGate::new(t.clone()));
    let mut ws = ws_connect(addr, &browser_headers(ORIGIN, t.reveal_to_owner())).unwrap();
    let r = ws_call(&mut ws, echo_call(1));
    assert!(r.contains("no policy configured"), "{r}");
}

// ------------------------------------------------------------------- swarm

/// In-process hub: rebroadcasts to every other member and keeps what it saw.
struct Hub {
    url: String,
    log: Arc<Mutex<Vec<String>>>,
}

fn hub() -> Hub {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("ws://{}/swarm", listener.local_addr().unwrap());
    let log: Arc<Mutex<Vec<String>>> = Arc::default();
    let members: Arc<Mutex<Vec<(usize, Sender<String>)>>> = Arc::default();
    let seen = log.clone();
    std::thread::spawn(move || {
        for (n, stream) in listener.incoming().flatten().enumerate() {
            let (members, seen) = (members.clone(), seen.clone());
            std::thread::spawn(move || {
                let mut ws = tungstenite::accept(stream).unwrap();
                ws.get_ref().set_read_timeout(Some(Duration::from_millis(5))).unwrap();
                let (tx, rx) = channel::<String>();
                members.lock().unwrap().push((n, tx));
                let _ = ws.send(tungstenite::Message::text(r#"{"hub":"welcome","members":1}"#));
                loop {
                    while let Ok(m) = rx.try_recv() {
                        if ws.send(tungstenite::Message::text(m)).is_err() {
                            return;
                        }
                    }
                    match ws.read() {
                        Ok(tungstenite::Message::Text(t)) => {
                            seen.lock().unwrap().push(t.as_str().to_owned());
                            for (_, m) in members.lock().unwrap().iter().filter(|(i, _)| *i != n) {
                                let _ = m.send(t.as_str().to_owned());
                            }
                        }
                        Ok(_) => {}
                        Err(tungstenite::Error::Io(e)) if matches!(e.kind(), std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut) => {}
                        Err(_) => return,
                    }
                }
            });
        }
    });
    Hub { url, log }
}

fn start_agent(f: &Fix, hub: &Hub, grants: bool) -> (SwarmHandle, [u8; 32]) {
    start_agent_with(f, hub, grants, false)
}

fn start_agent_with(f: &Fix, hub: &Hub, grants: bool, phone_approvals: bool) -> (SwarmHandle, [u8; 32]) {
    let mut cfg = SwarmConfig::new(Identity::generate().to_bytes());
    cfg.owner = phone_approvals.then(|| f.console.clone());
    cfg.hello_interval = Duration::from_millis(50);
    let key = cfg.public_key();
    let url = hub.url.clone();
    let handle = swarm::spawn(cfg, f.server.clone(), grants.then(|| f.engine.clone()), move || {
        Ok(Box::new(HubLink::connect(&url)?) as Box<dyn SwarmLink>)
    });
    (handle, key)
}

/// The browser's side of the protocol, on the test thread.
struct Client {
    id: Identity,
    link: HubLink,
    agent: [u8; 32],
}

struct Hello {
    session: String,
    target: Option<String>,
    models: Vec<String>,
}

impl Client {
    fn new(id: Identity, hub: &Hub, agent: [u8; 32]) -> Client {
        Client { id, link: HubLink::connect(&hub.url).unwrap(), agent }
    }

    fn next(&mut self, wait: Duration) -> Option<(Envelope, [u8; 32])> {
        let end = Instant::now() + wait;
        while Instant::now() < end {
            let Some(text) = self.link.recv().unwrap() else { continue };
            if let Some((env, Ok(_), Some(pk))) = parse_and_verify_pk(&text) {
                if pk == self.agent {
                    return Some((env, pk));
                }
            }
        }
        None
    }

    /// The next Hello addressed to us, or to nobody.
    fn hello(&mut self) -> Hello {
        let me = self.id.peer_id();
        loop {
            let (env, _) = self.next(Duration::from_secs(5)).expect("no hello");
            if env.target.as_ref().is_some_and(|t| *t != me) {
                continue;
            }
            if let Payload::Hello { models, .. } = env.payload {
                return Hello { session: env.root_id, target: env.target, models };
            }
        }
    }

    fn request(&self, session: &str, msg_id: &str, body: &str) -> Envelope {
        let me = self.id.peer_id();
        let agent_id = pocagi_swarm_core::identity::peer_id_from_public_key(&self.agent);
        Envelope {
            msg_id: msg_id.into(),
            task_id: format!("task-{msg_id}"),
            root_id: session.into(),
            kind: Kind::Task,
            origin: me.clone(),
            target: Some(agent_id),
            hops: 0,
            max_hops: 0,
            deadline: pocagi_agent::audit::now_ms() + 60_000,
            path: vec![me],
            payload: Payload::Raw { bytes: body.as_bytes().to_vec(), model_hint: Some(MCP_HINT.into()) },
        }
    }

    fn frame(&self, env: Envelope) -> String {
        let to = env.target.clone().unwrap();
        let sealed = crypto::seal(&self.id, env, &[(to, self.agent)]);
        sign_envelope(&self.id, sealed).to_json()
    }

    fn send(&mut self, session: &str, msg_id: &str, body: &str) -> String {
        let f = self.frame(self.request(session, msg_id, body));
        self.link.send(&f).unwrap();
        f
    }

    fn reply(&mut self, wait: Duration) -> Option<String> {
        let end = Instant::now() + wait;
        while Instant::now() < end {
            let Some((env, pk)) = self.next(end.saturating_duration_since(Instant::now())) else { break };
            if env.kind == Kind::Result && env.target == Some(self.id.peer_id()) {
                let Ok(Payload::Raw { bytes, .. }) = crypto::open(&[&self.id], &pk, &env) else { panic!("unreadable reply") };
                return Some(String::from_utf8(bytes).unwrap());
            }
        }
        None
    }
}

const LONG: Duration = Duration::from_secs(10);
const SHORT: Duration = Duration::from_millis(400);

#[test]
fn hub_echo_round_trip_and_the_hub_sees_only_ciphertext() {
    let f = fix(true);
    let hub = hub();
    let me = Identity::generate();
    f.grant(me.public_key_bytes(), Role::Operator);
    let (_agent, key) = start_agent(&f, &hub, true);
    let mut c = Client::new(me, &hub, key);
    let hello = c.hello();
    assert_eq!(hello.target, Some(c.id.peer_id()));
    assert_eq!(hello.models, [EXEC_CAP]);
    c.send(&hello.session, "m1", &echo_call(1));
    assert_echoed(&c.reply(LONG).expect("reply"));

    let seen = hub.log.lock().unwrap().join("\n");
    assert!(seen.contains("\"sealed\""));
    let hex: String = MARK.bytes().map(|b| format!("{b:02x}")).collect();
    // `bytes` would be base64 if the payload were not sealed.
    for secret in [MARK, &hex, "cG9jYWdpLXNlY3JldC03ZjNh", "run_command", "tools/call", "echo ", "jsonrpc", "\"raw\""] {
        assert!(!seen.contains(secret), "hub saw {secret:?}");
    }
}

#[test]
fn unpaired_peer_is_refused() {
    let f = fix(true);
    let hub = hub();
    let owner = Identity::generate();
    f.grant(owner.public_key_bytes(), Role::Operator);
    let (_agent, key) = start_agent(&f, &hub, true);
    let session = Client::new(owner, &hub, key).hello().session;
    // Knows the agent key and even the session id, but holds no grant.
    let mut stranger = Client::new(Identity::generate(), &hub, key);
    stranger.send(&session, "m1", &echo_call(1));
    f.wait_refusal("unpaired peer");
    assert_eq!(stranger.reply(SHORT), None);
    assert_eq!(f.runs(), 0);
}

#[test]
fn no_grants_means_no_capability_and_no_access() {
    let f = fix(true);
    let hub = hub();
    let me = Identity::generate();
    f.grant(me.public_key_bytes(), Role::Operator);
    // The transport was given no policy: it pairs nobody.
    let (_agent, key) = start_agent(&f, &hub, false);
    let mut c = Client::new(me, &hub, key);
    let hello = c.hello();
    assert_eq!(hello.target, None);
    assert!(hello.models.is_empty());
    c.send(&hello.session, "m1", &echo_call(1));
    f.wait_refusal("unpaired peer");
    assert_eq!(f.runs(), 0);
}

#[test]
fn tampered_replayed_and_stale_messages_are_dropped() {
    let f = fix(true);
    let hub = hub();
    let me = Identity::generate();
    f.grant(me.public_key_bytes(), Role::Operator);
    let (_agent, key) = start_agent(&f, &hub, true);
    let mut c = Client::new(me, &hub, key);
    let session = c.hello().session;

    let good = c.frame(c.request(&session, "m1", &echo_call(1)));
    let mut v: Value = serde_json::from_str(&good).unwrap();
    v["deadline"] = json!(v["deadline"].as_u64().unwrap() + 1);
    c.link.send(&v.to_string()).unwrap();
    f.wait_refusal("bad signature");
    assert_eq!(f.runs(), 0);

    // Unsealed content is refused even when correctly signed.
    let plain = sign_envelope(&c.id, c.request(&session, "m2", &echo_call(2))).to_json();
    c.link.send(&plain).unwrap();
    f.wait_refusal("not sealed");

    c.send("0000", "m3", &echo_call(3));
    f.wait_refusal("stale session id");

    let mut late = c.request(&session, "m4", &echo_call(4));
    late.deadline = pocagi_agent::audit::now_ms() - 1;
    let late = c.frame(late);
    c.link.send(&late).unwrap();
    f.wait_refusal("expired");
    assert_eq!(f.runs(), 0);

    c.link.send(&good).unwrap();
    assert_echoed(&c.reply(LONG).expect("reply"));
    c.link.send(&good).unwrap();
    f.wait_refusal("replayed");
    assert_eq!(c.reply(SHORT), None);
    assert_eq!(f.runs(), 1);
}

#[test]
fn a_grant_without_exec_is_not_advertised_and_its_commands_are_denied() {
    let f = fix(true);
    let hub = hub();
    let me = Identity::generate();
    f.grant(me.public_key_bytes(), Role::Viewer);
    let (_agent, key) = start_agent(&f, &hub, true);
    let mut c = Client::new(me, &hub, key);
    let hello = c.hello();
    assert!(hello.models.is_empty(), "{:?}", hello.models);
    c.send(&hello.session, "m1", &echo_call(1));
    let r = c.reply(LONG).expect("reply");
    assert!(r.contains("may not use run_command"), "{r}");
    assert!(!r.contains(MARK));
}

#[test]
fn swarm_is_deny_all_without_a_policy_authorizer() {
    let f = fix(false);
    let hub = hub();
    let me = Identity::generate();
    f.grant(me.public_key_bytes(), Role::Operator);
    let (_agent, key) = start_agent(&f, &hub, true);
    let mut c = Client::new(me, &hub, key);
    let session = c.hello().session;
    c.send(&session, "m1", &echo_call(1));
    let r = c.reply(LONG).expect("reply");
    assert!(r.contains("no policy configured"), "{r}");
}

#[test]
fn revocation_stops_the_peer() {
    let f = fix(true);
    let hub = hub();
    let me = Identity::generate();
    let key_me = me.public_key_bytes();
    f.grant(key_me, Role::Operator);
    let (_agent, key) = start_agent(&f, &hub, true);
    let mut c = Client::new(me, &hub, key);
    let session = c.hello().session;
    assert!(f.console.revoke(&key_me));
    c.send(&session, "m1", &echo_call(1));
    f.wait_refusal("unpaired peer");
    assert_eq!(f.runs(), 0);
}

// ------------------------------------------------- approvals on the phone

impl Client {
    /// The next approval request sealed to us.
    fn approval_request(&mut self, wait: Duration) -> Option<Value> {
        let end = Instant::now() + wait;
        while Instant::now() < end {
            let Some((env, pk)) = self.next(end.saturating_duration_since(Instant::now())) else { break };
            if env.kind == Kind::Task && env.target == Some(self.id.peer_id()) {
                if let Ok(Payload::Raw { bytes, model_hint }) = crypto::open(&[&self.id], &pk, &env) {
                    if model_hint.as_deref() == Some(APPROVAL_HINT) {
                        let v: Value = serde_json::from_slice(&bytes).unwrap();
                        assert_eq!(v["id"], env.task_id.as_str());
                        return Some(v);
                    }
                }
            }
        }
        None
    }

    fn send_decision(&mut self, session: &str, msg_id: &str, d: &WireDecision) {
        let mut env = self.request(session, msg_id, "");
        env.task_id = d.id.clone();
        env.payload = Payload::Raw { bytes: d.to_wire().into_bytes(), model_hint: Some(APPROVAL_HINT.into()) };
        let f = self.frame(env);
        self.link.send(&f).unwrap();
    }
}

/// The phone's side: sign a decision about what the agent showed us. The
/// action is recomputed from the agent's own record, as the phone would from
/// the request's fields; the test checks those fields match.
fn phone_decision(f: &Fix, signer: &Identity, approver: [u8; 32], req: &Value, verdict: Verdict, nonce: u8) -> WireDecision {
    let p = f.console.pending().into_iter().find(|p| p.id == req["id"].as_str().unwrap()).expect("pending");
    assert_eq!(req["tool"], p.tool.name());
    assert_eq!(req["command"].as_str(), p.args.command.as_deref());
    assert_eq!(req["requester"], pocagi_agent::policy::hex_encode(&p.peer));
    assert_eq!(req["expires_at_ms"], p.expires_at * 1000);
    assert!(req.get("why").is_none());
    let now = pocagi_agent::audit::now_ms();
    let mut d = WireDecision {
        agent_key: pocagi_agent::policy::peer_from_hex(req["agent_key"].as_str().unwrap()).unwrap(),
        approver,
        id: p.id.clone(),
        action: approval::action_digest(&p).unwrap(),
        verdict,
        nonce: [nonce; 16],
        issued_at_ms: now,
        deadline_ms: (now + 60_000).min(p.expires_at * 1000),
        session: req["session"].as_str().unwrap().into(),
        sig: [0; 64],
    };
    let sk = ed25519_dalek::SigningKey::from_bytes(&signer.to_bytes());
    d.sig = ed25519_dalek::Signer::sign(&sk, &approval::signed_bytes(&d)).to_bytes();
    d
}

#[test]
fn owner_phone_approves_a_command_over_the_hub() {
    let f = fix_with(true, false);
    let hub = hub();
    let (phone, member) = (Identity::generate(), Identity::generate());
    let phone_key = phone.public_key_bytes();
    f.grant(phone_key, Role::Owner);
    f.grant(member.public_key_bytes(), Role::Operator);
    let (_agent, key) = start_agent_with(&f, &hub, true, true);
    let mut m = Client::new(member, &hub, key);
    let mut p = Client::new(phone, &hub, key);
    let session = m.hello().session;

    m.send(&session, "m1", &echo_call(1));
    let req = p.approval_request(LONG).expect("the phone got no approval request");
    assert_eq!(req["session"], session.as_str());
    assert_eq!(req["agent_key"], pocagi_agent::policy::hex_encode(&key));
    let d = phone_decision(&f, &p.id, phone_key, &req, Verdict::Approve, 1);
    p.send_decision(&session, "p1", &d);
    let ack: Value = serde_json::from_str(&p.reply(LONG).expect("no ack")).unwrap();
    assert_eq!(ack, json!({"v": 1, "id": d.id, "ok": true}));
    assert_echoed(&m.reply(LONG).expect("the command never ran"));

    // The hub saw neither the command nor the decision in the clear.
    let seen = hub.log.lock().unwrap().join("\n");
    for secret in [MARK, "run_command", "approve", "\"verdict\""] {
        assert!(!seen.contains(secret), "hub saw {secret:?}");
    }
}

#[test]
fn phone_deny_and_forged_decisions() {
    let f = fix_with(true, false);
    let hub = hub();
    let (phone, member, other) = (Identity::generate(), Identity::generate(), Identity::generate());
    let phone_key = phone.public_key_bytes();
    f.grant(phone_key, Role::Owner);
    f.grant(member.public_key_bytes(), Role::Operator);
    f.grant(other.public_key_bytes(), Role::Operator);
    let (_agent, key) = start_agent_with(&f, &hub, true, true);
    let mut m = Client::new(member, &hub, key);
    let mut p = Client::new(phone, &hub, key);
    let mut o = Client::new(other, &hub, key);
    let session = m.hello().session;

    m.send(&session, "m1", &echo_call(1));
    let req = p.approval_request(LONG).expect("no approval request");
    // Only Owner keys are asked.
    assert!(o.approval_request(SHORT).is_none());

    // Another paired peer forwards the phone's signed decision as its own.
    let d = phone_decision(&f, &p.id, phone_key, &req, Verdict::Approve, 1);
    o.send_decision(&session, "o1", &d);
    let ack: Value = serde_json::from_str(&o.reply(LONG).expect("no ack")).unwrap();
    assert_eq!(ack["ok"], false);
    assert!(ack["error"].as_str().unwrap().contains("approver is not the sender"));
    // An Operator signs for itself: not an Owner.
    let d = phone_decision(&f, &o.id, o.id.public_key_bytes(), &req, Verdict::Approve, 2);
    o.send_decision(&session, "o2", &d);
    let ack: Value = serde_json::from_str(&o.reply(LONG).expect("no ack")).unwrap();
    assert!(ack["error"].as_str().unwrap().contains("NotOwner"), "{ack}");

    let d = phone_decision(&f, &p.id, phone_key, &req, Verdict::Deny, 3);
    p.send_decision(&session, "p1", &d);
    let ack: Value = serde_json::from_str(&p.reply(LONG).expect("no ack")).unwrap();
    assert_eq!(ack["ok"], true);
    let v: Value = serde_json::from_str(&m.reply(LONG).expect("no reply")).unwrap();
    assert_ne!(v["result"]["isError"], false, "a denied command ran: {v}");
    assert!(v["result"]["structuredContent"]["output"].is_null(), "a denied command ran: {v}");
    // A second decision for the same request is refused.
    let d = phone_decision_late(&p.id, phone_key, &d);
    p.send_decision(&session, "p2", &d);
    let ack: Value = serde_json::from_str(&p.reply(LONG).expect("no ack")).unwrap();
    assert!(ack["error"].as_str().unwrap().contains("NotPending"), "{ack}");
}

/// The same decision with a fresh nonce and signature.
fn phone_decision_late(signer: &Identity, approver: [u8; 32], d: &WireDecision) -> WireDecision {
    let mut d = d.clone();
    d.approver = approver;
    d.nonce = [77; 16];
    let sk = ed25519_dalek::SigningKey::from_bytes(&signer.to_bytes());
    d.sig = ed25519_dalek::Signer::sign(&sk, &approval::signed_bytes(&d)).to_bytes();
    d
}

#[test]
fn without_phone_approvals_nothing_is_sent_and_decisions_are_refused() {
    let f = fix_with(true, false);
    let hub = hub();
    let (phone, member) = (Identity::generate(), Identity::generate());
    f.grant(phone.public_key_bytes(), Role::Owner);
    f.grant(member.public_key_bytes(), Role::Operator);
    let (_agent, key) = start_agent(&f, &hub, true);
    let mut m = Client::new(member, &hub, key);
    let mut p = Client::new(phone, &hub, key);
    let session = m.hello().session;
    m.send(&session, "m1", &echo_call(1));
    assert!(p.approval_request(Duration::from_secs(1)).is_none());
    let d = WireDecision {
        agent_key: key,
        approver: p.id.public_key_bytes(),
        id: "x".into(),
        action: [0; 32],
        verdict: Verdict::Approve,
        nonce: [1; 16],
        issued_at_ms: 0,
        deadline_ms: 0,
        session: session.clone(),
        sig: [0; 64],
    };
    p.send_decision(&session, "p1", &d);
    f.wait_refusal("not an MCP message");
}
