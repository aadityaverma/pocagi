//! What the Android app calls (lane R6-android, D9 provisional): release
//! seeding, pairing and grants, and one-shot commands that start in the app's
//! own sandbox folder. JSON in, JSON out ([`Mobile::dispatch`]), so the JNI
//! layer stays a few lines and everything here is tested on the host.
//!
//! **Security model.** The screen of this phone is the owner's approval
//! window: [`Mobile`] holds the [`OwnerConsole`], so only the app's own UI may
//! call it, never anything that arrives over a network. Every command waits for
//! an approval of its exact text. The folder jail sets the starting directory
//! only; what bounds a command is Android's per-app user. It can therefore also
//! reach this app's own state (grants, audit log), which is why the text is
//! shown before it runs.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use ed25519_dalek::SigningKey;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::audit::{now_ms, AuditLog};
use crate::exec::run_command;
use crate::jail::Jail;
use crate::pairing::{PairRequest, PairingConfig, PairingSession};
use crate::policy::{
    peer_from_hex, peer_to_hex, Approver, Decision as PolicyDecision, Grant, OwnerConsole, PeerKey, Policy,
    PolicyConfig, PolicyEngine, Role, SystemClock, Tool, ToolArgs,
};
use crate::proto::{AuditEntry, Decision, Peer};
use crate::registry::Registry;
use crate::seed::manifest::ReleaseKey;
use crate::seed::origin::OriginClient;
use crate::seed::store::ChunkStore;
use crate::seed::{SeedConfig, Seeder, UploadSlots};

const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_OUTPUT: usize = 64 * 1024;
const MAX_COMMAND: usize = 4096;
const MAX_SUMMARY: usize = 500;

/// Seeding is wanted only with the owner's opt-in, on unmetered Wi-Fi, and
/// while the kill switch is off.
pub fn seed_gate(opted_in: bool, unmetered_wifi: bool, stopped: bool) -> bool {
    opted_in && unmetered_wifi && !stopped
}

/// Persisted between starts. The network state is not: it starts as "no".
#[derive(Clone, Copy, Default, Serialize, Deserialize)]
struct Saved {
    opted_in: bool,
    stopped: bool,
}

struct Flags {
    saved: Saved,
    unmetered_wifi: bool,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
enum Request {
    Status,
    OptIn { on: bool },
    Network { unmetered_wifi: bool },
    Sync,
    Stop,
    Resume,
    Run { command: String, cwd: Option<String> },
    Approve { id: String },
    Deny { id: String },
    Pending,
    PairStart { role: String },
    PairSubmit { request: String },
    PairConfirm,
    PairReject,
    Grants,
    Revoke { peer: String },
    Audit { limit: usize },
}

pub struct Mobile {
    state_dir: PathBuf,
    jail: Jail,
    sandbox: PathBuf,
    engine: PolicyEngine,
    console: OwnerConsole,
    registry: Arc<Registry>,
    audit: Arc<AuditLog>,
    /// This phone's public key: the agent key of a pairing and the local owner.
    device: PeerKey,
    release_keys: Vec<ReleaseKey>,
    flags: Mutex<Flags>,
    pairing: Mutex<Option<PairingSession>>,
    syncing: Mutex<()>,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn text(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("tmp");
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(&tmp)?.write_all(bytes)?;
    std::fs::rename(&tmp, path)
}

/// The phone's identity: 32 random bytes made once, private to the app.
fn device_key(path: &Path) -> Result<PeerKey, String> {
    let mut seed = [0u8; 32];
    match std::fs::File::open(path) {
        Ok(mut f) => f.read_exact(&mut seed).map_err(text)?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            rand::rngs::OsRng.fill_bytes(&mut seed);
            write_private(path, &seed).map_err(text)?;
        }
        Err(e) => return Err(text(e)),
    }
    Ok(SigningKey::from_bytes(&seed).verifying_key().to_bytes())
}

impl Mobile {
    /// `files_dir` is the app's private files folder. `release_key` is the
    /// pinned release public key in hex; empty means seeding cannot fetch.
    pub fn open(files_dir: &Path, release_key: &str) -> Result<Mobile, String> {
        let state_dir = files_dir.join("agent");
        std::fs::create_dir_all(&state_dir).map_err(text)?;
        std::fs::create_dir_all(files_dir.join("sandbox")).map_err(text)?;
        let jail = Jail::new([files_dir.join("sandbox")]).map_err(text)?;
        let sandbox = jail.roots()[0].clone();
        let release_keys = match release_key.trim() {
            "" => Vec::new(),
            hex => vec![ReleaseKey::from_hex(hex)?],
        };
        let audit = Arc::new(AuditLog::open(state_dir.join("audit.jsonl")).map_err(text)?);
        let device = device_key(&state_dir.join("identity.key"))?;
        let (engine, console) = Policy::new(PolicyConfig::default(), Arc::new(SystemClock));

        // A state file that exists but cannot be read is an error, not a reset:
        // a reset would lift the kill switch.
        let saved: Saved = read_json(&state_dir.join("state.json"))?.unwrap_or_default();
        let grants: Vec<Grant> = read_json(&state_dir.join("grants.json"))?.unwrap_or_default();
        console.import_grants(grants).map_err(text)?;
        // The person holding the phone: owner, inside the sandbox only.
        let mut owner = crate::policy::GrantSpec::new(device, Role::Owner);
        owner.folders = vec![sandbox.clone()];
        console.add_grant(owner, "this phone").map_err(text)?;

        let registry = Registry::new(2);
        if saved.stopped {
            console.pause_all();
            registry.pause_all();
        }
        Ok(Mobile {
            state_dir,
            jail,
            sandbox,
            engine,
            console,
            registry,
            audit,
            device,
            release_keys,
            flags: Mutex::new(Flags { saved, unmetered_wifi: false }),
            pairing: Mutex::new(None),
            syncing: Mutex::new(()),
        })
    }

    pub fn sandbox(&self) -> &Path {
        &self.sandbox
    }

    /// `{"op": ...}` to `{"ok": true, "data": ...}` or `{"ok": false, "error": ...}`.
    pub fn dispatch(&self, request: &str) -> String {
        let result = serde_json::from_str::<Request>(request).map_err(|e| format!("bad request: {e}")).and_then(|r| self.handle(r));
        match result {
            Ok(data) => json!({ "ok": true, "data": data }),
            Err(error) => json!({ "ok": false, "error": error }),
        }
        .to_string()
    }

    fn handle(&self, request: Request) -> Result<Value, String> {
        match request {
            Request::Status => Ok(self.status()),
            Request::OptIn { on } => self.set_opt_in(on).map(|()| self.status()),
            Request::Network { unmetered_wifi } => {
                self.set_network(unmetered_wifi);
                Ok(self.status())
            }
            Request::Sync => {
                let origin = crate::seed::http::HttpsOrigin::new(crate::seed::http::DEFAULT_BASE)?;
                self.sync(&origin)
            }
            Request::Stop => self.stop().map(|()| self.status()),
            Request::Resume => self.resume().map(|()| self.status()),
            Request::Run { command, cwd } => self.request_command(&command, cwd.as_deref()),
            Request::Approve { id } => self.approve(&id),
            Request::Deny { id } => self.deny(&id),
            Request::Pending => Ok(self.pending()),
            Request::PairStart { role } => self.pair_start(&role),
            Request::PairSubmit { request } => self.pair_submit(&request),
            Request::PairConfirm => self.pair_confirm(),
            Request::PairReject => {
                if let Some(mut p) = lock(&self.pairing).take() {
                    p.reject();
                }
                Ok(Value::Null)
            }
            Request::Grants => Ok(self.grants()),
            Request::Revoke { peer } => self.revoke(&peer),
            Request::Audit { limit } => {
                let all = AuditLog::read_all(self.audit.path()).map_err(text)?;
                Ok(json!(all.iter().rev().take(limit.min(200)).collect::<Vec<_>>()))
            }
        }
    }

    fn log(&self, tool: &str, summary: &str, cwd: Option<&Path>, decision: Decision, exit_code: Option<i32>, ms: u64) -> Result<(), String> {
        self.audit
            .append(&AuditEntry {
                ts_ms: now_ms(),
                peer: Peer::new(peer_to_hex(&self.device), "this phone"),
                tool: tool.into(),
                summary: summary.chars().take(MAX_SUMMARY).collect(),
                cwd: cwd.map(|p| p.display().to_string()),
                decision,
                exit_code,
                duration_ms: ms,
            })
            .map_err(|e| format!("audit log: {e}"))
    }

    // ---- seeding ----

    fn save(&self, saved: Saved) -> Result<(), String> {
        let bytes = serde_json::to_vec(&saved).map_err(text)?;
        write_private(&self.state_dir.join("state.json"), &bytes).map_err(text)
    }

    /// Called with the flags locked, so two callers cannot leave a stale grant.
    fn apply_seeding(&self, f: &Flags) {
        let on = seed_gate(f.saved.opted_in, f.unmetered_wifi, f.saved.stopped);
        self.console.set_seeding(on, "this phone");
    }

    pub fn set_opt_in(&self, on: bool) -> Result<(), String> {
        let mut f = lock(&self.flags);
        let saved = Saved { opted_in: on, ..f.saved };
        // Turning off takes effect even if it cannot be saved.
        if !on {
            f.saved = saved;
            self.apply_seeding(&f);
        }
        self.save(saved)?;
        self.log("seed.opt_in", if on { "on" } else { "off" }, None, Decision::Allow, None, 0)?;
        f.saved = saved;
        self.apply_seeding(&f);
        Ok(())
    }

    pub fn set_network(&self, unmetered_wifi: bool) {
        let mut f = lock(&self.flags);
        f.unmetered_wifi = unmetered_wifi;
        self.apply_seeding(&f);
    }

    /// Fetch the origin's newest build into the store. Blocks; losing Wi-Fi or
    /// pressing stop ends it before the next request. No carrier serves peers
    /// from a phone yet (see `seed::channel`), so this only holds the chunks.
    pub fn sync(&self, origin: &dyn OriginClient) -> Result<Value, String> {
        self.sync_at(origin, now_ms)
    }

    fn sync_at(&self, origin: &dyn OriginClient, clock: impl Fn() -> u64 + Send + 'static) -> Result<Value, String> {
        if self.release_keys.is_empty() {
            return Err("this build has no release key, so it cannot verify a release".into());
        }
        let _one = self.syncing.try_lock().map_err(|_| "a fetch is already running".to_string())?;
        let mut cfg = SeedConfig::new(self.release_keys.clone());
        cfg.enabled = true;
        let store = ChunkStore::open(self.state_dir.join("seed")).map_err(text)?;
        let mut seeder =
            Seeder::new(cfg, store, self.engine.clone(), self.audit.clone(), UploadSlots::default()).with_clock(clock);
        let f = seeder.sync(origin).map_err(|e| format!("fetch: {e}"))?;
        Ok(json!({ "build": f.build, "bytes": f.bytes, "chunks": f.chunks }))
    }

    fn held_builds(&self) -> Vec<String> {
        ChunkStore::open(self.state_dir.join("seed"))
            .map(|s| s.builds(&self.release_keys, now_ms()).into_iter().map(|b| b.manifest.build).collect())
            .unwrap_or_default()
    }

    pub fn status(&self) -> Value {
        let (saved, wifi) = {
            let f = lock(&self.flags);
            (f.saved, f.unmetered_wifi)
        };
        json!({
            "opted_in": saved.opted_in,
            "stopped": saved.stopped,
            "unmetered_wifi": wifi,
            "seeding": self.engine.seeding_allowed(),
            "has_release_key": !self.release_keys.is_empty(),
            "builds": self.held_builds(),
            "device": peer_to_hex(&self.device),
            "sandbox": self.sandbox.display().to_string(),
        })
    }

    // ---- kill switch ----

    /// Kill running commands, refuse new ones, stop seeding and drop any
    /// pairing. Stays so across restarts until [`resume`](Self::resume).
    pub fn stop(&self) -> Result<(), String> {
        let mut f = lock(&self.flags);
        f.saved.stopped = true;
        self.console.pause_all();
        self.registry.pause_all();
        self.apply_seeding(&f);
        *lock(&self.pairing) = None;
        let saved = self.save(f.saved);
        let logged = self.log("agent.stop", "kill switch", None, Decision::Allow, None, 0);
        saved.and(logged)
    }

    pub fn resume(&self) -> Result<(), String> {
        let mut f = lock(&self.flags);
        let saved = Saved { stopped: false, ..f.saved };
        self.save(saved)?;
        self.log("agent.resume", "kill switch off", None, Decision::Allow, None, 0)?;
        f.saved = saved;
        self.console.resume();
        self.registry.resume();
        self.apply_seeding(&f);
        Ok(())
    }

    // ---- commands ----

    /// Queue a command for approval. Nothing runs here.
    pub fn request_command(&self, command: &str, cwd: Option<&str>) -> Result<Value, String> {
        if command.trim().is_empty() || command.len() > MAX_COMMAND || command.contains('\0') {
            return Err(format!("a command is 1 to {MAX_COMMAND} bytes of text"));
        }
        let cwd = self.jail.resolve_dir(cwd).map_err(text)?;
        let args = ToolArgs::command(cwd.clone(), command);
        match self.engine.check(&self.device, Tool::RunCommand, &args) {
            PolicyDecision::NeedsApproval(id) => Ok(json!({ "id": id, "command": command, "cwd": cwd })),
            PolicyDecision::Deny(reason) => {
                self.log("run_command", command, Some(&cwd), Decision::deny(reason.clone()), None, 0)?;
                Err(reason)
            }
            // Trusted sessions are never enabled here.
            PolicyDecision::Allow => Err("refusing to run without an approval".into()),
        }
    }

    pub fn pending(&self) -> Value {
        self.console
            .pending()
            .iter()
            .map(|p| {
                json!({
                    "id": p.id,
                    "peer": peer_to_hex(&p.peer),
                    "local": p.peer == self.device,
                    "tool": p.tool.name(),
                    "command": p.args.command,
                    "cwd": p.args.cwd,
                    "expires_at": p.expires_at,
                })
            })
            .collect()
    }

    /// The owner pressed "Run". A command this phone asked for runs now and its
    /// output is returned; another peer's is only marked approved.
    pub fn approve(&self, id: &str) -> Result<Value, String> {
        let p = self.console.pending().into_iter().find(|p| p.id == id).ok_or("no such pending request")?;
        self.console.approve(id, Approver::LocalWindow).map_err(text)?;
        if p.peer != self.device || p.tool != Tool::RunCommand {
            self.log(p.tool.name(), "approved for a paired device", None, Decision::Allow, None, 0)?;
            return Ok(Value::Null);
        }
        if let PolicyDecision::Deny(reason) | PolicyDecision::NeedsApproval(reason) =
            self.engine.redeem(id, &p.peer, p.tool, &p.args)
        {
            return Err(reason);
        }
        let command = p.args.command.as_deref().unwrap_or_default();
        // Resolve again: the folder may have changed while the request waited.
        let cwd = self.jail.resolve_dir(p.args.cwd.as_ref().and_then(|c| c.to_str())).map_err(text)?;
        // An action that cannot be logged does not happen.
        self.log("run_command", command, Some(&cwd), Decision::Allow, None, 0)?;
        let out = run_command(&self.registry, command, &cwd, COMMAND_TIMEOUT, MAX_OUTPUT).map_err(text)?;
        self.log("run_command.done", command, Some(&cwd), Decision::Allow, out.exit_code, out.duration_ms)?;
        serde_json::to_value(out).map_err(text)
    }

    pub fn deny(&self, id: &str) -> Result<Value, String> {
        let p = self.console.pending().into_iter().find(|p| p.id == id).ok_or("no such pending request")?;
        self.console.deny(id, Approver::LocalWindow, "denied on the phone").map_err(text)?;
        let command = p.args.command.as_deref().unwrap_or_default();
        self.log(p.tool.name(), command, p.args.cwd.as_deref(), Decision::deny("denied on the phone"), None, 0)?;
        Ok(Value::Null)
    }

    // ---- pairing and grants ----

    pub fn pair_start(&self, role: &str) -> Result<Value, String> {
        let role = match role {
            "operator" => Role::Operator,
            "viewer" => Role::Viewer,
            _ => return Err("role is operator or viewer".into()),
        };
        if self.engine.is_paused() {
            return Err("stopped: resume first".into());
        }
        let cfg = PairingConfig::new(role).folders(vec![self.sandbox.clone()]);
        let session = PairingSession::start(self.device, cfg, Arc::new(SystemClock));
        let shown = json!({ "code": session.code(), "uri": session.qr().to_uri(), "expires_at": session.expires_at() });
        *lock(&self.pairing) = Some(session);
        Ok(shown)
    }

    /// The other device's answer. No transport carries it on Android yet, so
    /// the app takes it as pasted text.
    pub fn pair_submit(&self, request: &str) -> Result<Value, String> {
        let request: PairRequest = serde_json::from_str(request).map_err(|_| "not a pairing answer".to_string())?;
        let mut guard = lock(&self.pairing);
        let session = guard.as_mut().ok_or("no pairing in progress")?;
        let response = session.submit(&request, None).map_err(text)?;
        Ok(json!({ "sas": response.sas, "peer": request.peer }))
    }

    /// The owner says both screens show the same number.
    pub fn pair_confirm(&self) -> Result<Value, String> {
        let mut guard = lock(&self.pairing);
        let session = guard.as_mut().ok_or("no pairing in progress")?;
        let peer = session.verified_peer().ok_or("no device has answered yet")?;
        // A code must not be able to replace this phone's own grant.
        if peer == self.device {
            return Err("that is this phone's own key".into());
        }
        let grant = session.confirm(&self.console, "phone screen").map_err(text)?;
        *guard = None;
        self.save_grants()?;
        self.log("pair.confirm", &format!("{} {}", grant.role, peer_to_hex(&peer)), None, Decision::Allow, None, 0)?;
        Ok(json!({ "peer": peer_to_hex(&peer), "role": grant.role.to_string() }))
    }

    pub fn grants(&self) -> Value {
        self.console
            .grants()
            .iter()
            .filter(|g| g.peer != self.device)
            .map(|g| json!({ "peer": peer_to_hex(&g.peer), "role": g.role.to_string(), "expires_at": g.expires_at }))
            .collect()
    }

    fn save_grants(&self) -> Result<(), String> {
        let others: Vec<Grant> = self.console.export_grants().into_iter().filter(|g| g.peer != self.device).collect();
        let bytes = serde_json::to_vec(&others).map_err(text)?;
        write_private(&self.state_dir.join("grants.json"), &bytes).map_err(text)
    }

    pub fn revoke(&self, peer: &str) -> Result<Value, String> {
        let key = peer_from_hex(peer).ok_or("bad peer key")?;
        if key == self.device {
            return Err("this phone's own grant stays".into());
        }
        let had = self.console.revoke(&key);
        self.save_grants()?;
        self.log("pair.revoke", peer, None, Decision::Allow, None, 0)?;
        Ok(json!(had))
    }
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>, String> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map(Some).map_err(|e| format!("{}: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", path.display())),
    }
}

#[cfg(test)]
mod tests;
