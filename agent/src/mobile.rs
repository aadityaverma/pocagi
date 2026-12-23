//! What the Android app calls (lane R6-android, D9 provisional): release
//! seeding, pairing and grants, and a fixed set of file commands ([`ops`])
//! jailed to the app's sandbox folder. JSON in, JSON out ([`Mobile::dispatch`]), so the JNI
//! layer stays a few lines and everything here is tested on the host.
//!
//! **Security model.** The screen of this phone is the owner's approval
//! window: [`Mobile`] holds the [`OwnerConsole`], so only the app's own UI may
//! call it, never anything that arrives over a network. Every command waits for
//! an approval of its exact text.
//!
//! **This app runs no program.** A real shell is a second app with its own
//! Android user ([`CommandShell`]), so nothing it runs can reach `files/agent`
//! (grants, audit log, device key). Without that app a command is one of the
//! built-ins in [`ops`], and the folder jail is what bounds it.
//!
//! **Tamper evidence.** The state file (opt-in, kill switch, grants) carries a
//! MAC and the audit log is a hash chain with a MACed head, both under a
//! [`KeyGuard`] key, and the device key is sealed with it. On any mismatch everything is refused
//! until the app's storage is cleared; the files are left as evidence.

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Instant;

use ed25519_dalek::SigningKey;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::audit::{now_ms, AuditLog};
use crate::jail::Jail;
use crate::keyguard::KeyGuard;
use crate::pairing::{PairRequest, PairingConfig, PairingSession};
use crate::policy::{
    hex_decode, hex_encode, peer_from_hex, peer_to_hex, Approver, Decision as PolicyDecision, Grant, GrantSpec,
    OwnerConsole, PeerKey, Policy, PolicyConfig, PolicyEngine, Role, SystemClock, Tool, ToolArgs,
};
use crate::proto::{AuditEntry, CommandOutput, Decision, Peer};
use crate::seed::manifest::ReleaseKey;
use crate::seed::origin::OriginClient;
use crate::seed::store::ChunkStore;
use crate::seed::{SeedConfig, Seeder, UploadSlots};

mod ops;
mod shell;

pub use shell::{parse_result, CommandShell};

const MAX_COMMAND: usize = 4096;
const MAX_SUMMARY: usize = 500;
const SHELL_TIMEOUT_MS: u64 = 30_000;
const MAX_OUTPUT: usize = 64 * 1024;

/// Seeding is wanted only with the owner's opt-in, on unmetered Wi-Fi, and
/// while the kill switch is off.
pub fn seed_gate(opted_in: bool, unmetered_wifi: bool, stopped: bool) -> bool {
    opted_in && unmetered_wifi && !stopped
}

/// Persisted between starts, under a MAC. The network state is not: it starts
/// as "no".
#[derive(Clone, Default, Serialize, Deserialize)]
struct Saved {
    opted_in: bool,
    stopped: bool,
    grants: Vec<Grant>,
}

/// `state.json`: the [`Saved`] text and its MAC.
#[derive(Serialize, Deserialize)]
struct Sealed {
    body: String,
    mac: String,
}

struct Flags {
    saved: Saved,
    /// `state.json` as this process last wrote or accepted it.
    written: Vec<u8>,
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
    guard: Arc<dyn KeyGuard>,
    sealed_key: Vec<u8>,
    /// `None` when the stored files did not check out at start.
    audit: Option<Arc<AuditLog>>,
    /// Why everything is refused, once something did not check out.
    tampered: Mutex<Option<String>>,
    /// This phone's public key: the agent key of a pairing and the local owner.
    device: PeerKey,
    release_keys: Vec<ReleaseKey>,
    flags: Mutex<Flags>,
    pairing: Mutex<Option<PairingSession>>,
    syncing: Mutex<()>,
    shell: Option<Arc<dyn CommandShell>>,
    /// Where each pending request will run, as its asker was told: shell or not.
    in_shell: Mutex<HashMap<String, bool>>,
    /// Held while a shell command runs: one at a time.
    running: Mutex<()>,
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

fn state_mac(guard: &dyn KeyGuard, body: &str) -> Result<Vec<u8>, String> {
    guard.mac(format!("state\0{body}").as_bytes())
}

fn state_bytes(guard: &dyn KeyGuard, saved: &Saved) -> Result<Vec<u8>, String> {
    let body = serde_json::to_string(saved).map_err(text)?;
    let mac = hex_encode(&state_mac(guard, &body)?);
    serde_json::to_vec(&Sealed { body, mac }).map_err(text)
}

struct Stored {
    saved: Saved,
    written: Vec<u8>,
    /// `identity.key` as read: the seed, sealed.
    sealed_key: Vec<u8>,
    audit: AuditLog,
    device: PeerKey,
}

/// Read, or on a first start create, everything under `dir`. The device key is
/// 32 random bytes, on disk only as the guard sealed them.
fn load(dir: &Path, guard: &Arc<dyn KeyGuard>) -> Result<Stored, String> {
    let state_path = dir.join("state.json");
    let key_path = dir.join("identity.key");
    let log_path = dir.join("audit.jsonl");
    // Only a folder with none of these is new. A missing one is otherwise a
    // removed one, and removing the state must not lift the kill switch.
    let fresh = [&state_path, &key_path, &log_path, &crate::audit::head_path(&log_path)].iter().all(|p| !p.exists());
    let audit = AuditLog::open_chained(&log_path, guard.clone()).map_err(|e| format!("audit log: {e}"))?;
    let mut seed = [0u8; 32];
    if fresh {
        rand::rngs::OsRng.fill_bytes(&mut seed);
        write_private(&key_path, &guard.seal(&seed)?).map_err(text)?;
        write_private(&state_path, &state_bytes(&**guard, &Saved::default())?).map_err(text)?;
    }
    let sealed_key = std::fs::read(&key_path).map_err(|e| format!("device key: {e}"))?;
    if !fresh {
        let blob = &sealed_key;
        let plain = guard.unseal(blob).map_err(|e| format!("device key: {e}"))?;
        seed = plain.try_into().map_err(|_| "device key: wrong length".to_string())?;
    }
    let written = std::fs::read(&state_path).map_err(|e| format!("state: {e}"))?;
    let sealed: Sealed = serde_json::from_slice(&written).map_err(|e| format!("state: {e}"))?;
    if hex_decode(&sealed.mac) != Some(state_mac(&**guard, &sealed.body)?) {
        return Err("state file was changed".into());
    }
    let saved = serde_json::from_str(&sealed.body).map_err(|e| format!("state: {e}"))?;
    Ok(Stored { saved, written, sealed_key, audit, device: SigningKey::from_bytes(&seed).verifying_key().to_bytes() })
}

impl Mobile {
    /// `files_dir` is the app's private files folder. `release_key` is the
    /// pinned release public key in hex; empty means seeding cannot fetch.
    /// Files that fail their checks open a [`Mobile`] that refuses everything.
    pub fn open(files_dir: &Path, release_key: &str, guard: Arc<dyn KeyGuard>) -> Result<Mobile, String> {
        let state_dir = files_dir.join("agent");
        std::fs::create_dir_all(&state_dir).map_err(text)?;
        std::fs::create_dir_all(files_dir.join("sandbox")).map_err(text)?;
        let jail = Jail::new([files_dir.join("sandbox")]).map_err(text)?;
        let sandbox = jail.roots()[0].clone();
        let release_keys = match release_key.trim() {
            "" => Vec::new(),
            hex => vec![ReleaseKey::from_hex(hex)?],
        };
        let (engine, console) = Policy::new(PolicyConfig::default(), Arc::new(SystemClock));

        let (stored, tampered) = match load(&state_dir, &guard) {
            Ok(s) => (Some(s), None),
            Err(e) => (None, Some(e)),
        };
        let (saved, written, sealed_key, audit, device) = match stored {
            Some(s) => (s.saved, s.written, s.sealed_key, Some(Arc::new(s.audit)), s.device),
            None => (Saved::default(), Vec::new(), Vec::new(), None, [0; 32]),
        };
        if audit.is_some() {
            console.import_grants(saved.grants.clone()).map_err(text)?;
            // The person holding the phone: owner, inside the sandbox only.
            let mut owner = GrantSpec::new(device, Role::Owner);
            owner.folders = vec![sandbox.clone()];
            console.add_grant(owner, "this phone").map_err(text)?;
        }
        if saved.stopped || tampered.is_some() {
            console.pause_all();
        }
        let app = Mobile {
            state_dir,
            jail,
            sandbox,
            engine,
            console,
            guard,
            sealed_key,
            audit,
            tampered: Mutex::new(tampered),
            device,
            release_keys,
            flags: Mutex::new(Flags { saved, written, unmetered_wifi: false }),
            pairing: Mutex::new(None),
            syncing: Mutex::new(()),
            shell: None,
            in_shell: Mutex::new(HashMap::new()),
            running: Mutex::new(()),
        };
        if app.audit.is_some() {
            app.log("agent.start", "opened", None, Decision::Allow, None, 0)?;
        }
        Ok(app)
    }

    /// Commands run in `shell` while it is connected.
    pub fn with_shell(mut self, shell: Arc<dyn CommandShell>) -> Mobile {
        self.shell = Some(shell);
        self
    }

    fn connected_shell(&self) -> Option<&Arc<dyn CommandShell>> {
        self.shell.as_ref().filter(|s| s.connected())
    }

    /// Why everything is refused, if the stored files stopped checking out.
    pub fn tampered(&self) -> Option<String> {
        lock(&self.tampered).clone()
    }

    fn refuse_all(&self, why: String) -> String {
        let why = lock(&self.tampered).get_or_insert(why).clone();
        self.console.pause_all();
        self.console.set_seeding(false, "tamper check");
        *lock(&self.pairing) = None;
        if let Some(shell) = &self.shell {
            shell.kill_all();
        }
        format!("refusing everything: {why}")
    }

    /// Run before anything that grants, runs or lifts a stop: the files must
    /// still be what this process wrote.
    fn check_intact(&self) -> Result<(), String> {
        if let Some(why) = self.tampered() {
            return Err(format!("refusing everything: {why}"));
        }
        let problem = {
            let f = lock(&self.flags);
            match std::fs::read(self.state_dir.join("state.json")) {
                Ok(bytes) if bytes == f.written => None,
                _ => Some("state file was changed".to_string()),
            }
        };
        let problem = problem.or_else(|| {
            let same = std::fs::read(self.state_dir.join("identity.key")).is_ok_and(|k| k == self.sealed_key);
            (!same).then(|| "device key was changed".to_string())
        });
        let problem = problem.or_else(|| match &self.audit {
            Some(a) => a.verify_chain().err().map(|e| format!("audit log: {e}")),
            None => Some("no audit log".into()),
        });
        match problem {
            None => Ok(()),
            Some(why) => Err(self.refuse_all(why)),
        }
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
                let all = AuditLog::read_all(self.state_dir.join("audit.jsonl")).map_err(text)?;
                Ok(json!(all.iter().rev().take(limit.min(200)).collect::<Vec<_>>()))
            }
        }
    }

    fn log(&self, tool: &str, summary: &str, cwd: Option<&Path>, decision: Decision, exit_code: Option<i32>, ms: u64) -> Result<(), String> {
        self.log_for(self.device, tool, summary, cwd, decision, exit_code, ms)
    }

    #[allow(clippy::too_many_arguments)]
    fn log_for(&self, who: PeerKey, tool: &str, summary: &str, cwd: Option<&Path>, decision: Decision, exit_code: Option<i32>, ms: u64) -> Result<(), String> {
        let audit = self.audit.as_ref().ok_or("audit log: did not check out")?;
        audit
            .append(&AuditEntry {
                ts_ms: now_ms(),
                peer: Peer::new(peer_to_hex(&who), if who == self.device { "this phone" } else { "paired device" }),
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

    /// Write the flags and the current grants. Never over a tampered file.
    fn save(&self, f: &mut Flags, mut saved: Saved) -> Result<(), String> {
        if let Some(why) = self.tampered() {
            return Err(format!("not saved: {why}"));
        }
        saved.grants = self.console.export_grants().into_iter().filter(|g| g.peer != self.device).collect();
        let bytes = state_bytes(&*self.guard, &saved)?;
        write_private(&self.state_dir.join("state.json"), &bytes).map_err(text)?;
        f.saved = saved;
        f.written = bytes;
        Ok(())
    }

    /// Called with the flags locked, so two callers cannot leave a stale grant.
    fn apply_seeding(&self, f: &Flags) {
        let on = seed_gate(f.saved.opted_in, f.unmetered_wifi, f.saved.stopped) && self.tampered().is_none();
        self.console.set_seeding(on, "this phone");
    }

    pub fn set_opt_in(&self, on: bool) -> Result<(), String> {
        if on {
            self.check_intact()?;
        }
        let mut f = lock(&self.flags);
        let saved = Saved { opted_in: on, ..f.saved.clone() };
        // Turning off takes effect even if it cannot be saved.
        if !on {
            f.saved.opted_in = false;
            self.apply_seeding(&f);
        }
        self.log("seed.opt_in", if on { "on" } else { "off" }, None, Decision::Allow, None, 0)?;
        self.save(&mut f, saved)?;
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
        self.check_intact()?;
        if self.release_keys.is_empty() {
            return Err("this build has no release key, so it cannot verify a release".into());
        }
        let _one = self.syncing.try_lock().map_err(|_| "a fetch is already running".to_string())?;
        let mut cfg = SeedConfig::new(self.release_keys.clone());
        cfg.enabled = true;
        let store = ChunkStore::open(self.state_dir.join("seed")).map_err(text)?;
        let audit = self.audit.clone().ok_or("audit log: did not check out")?;
        let mut seeder = Seeder::new(cfg, store, self.engine.clone(), audit, UploadSlots::default()).with_clock(clock);
        let f = seeder.sync(origin).map_err(|e| format!("fetch: {e}"))?;
        Ok(json!({ "build": f.build, "bytes": f.bytes, "chunks": f.chunks }))
    }

    fn held_builds(&self) -> Vec<String> {
        ChunkStore::open(self.state_dir.join("seed"))
            .map(|s| s.builds(&self.release_keys, now_ms()).into_iter().map(|b| b.manifest.build).collect())
            .unwrap_or_default()
    }

    pub fn status(&self) -> Value {
        let (opted_in, stopped, wifi) = {
            let f = lock(&self.flags);
            (f.saved.opted_in, f.saved.stopped, f.unmetered_wifi)
        };
        let tampered = self.tampered();
        json!({
            "opted_in": opted_in,
            "stopped": stopped || tampered.is_some(),
            "tampered": tampered,
            "unmetered_wifi": wifi,
            "seeding": self.engine.seeding_allowed(),
            "has_release_key": !self.release_keys.is_empty(),
            "builds": self.held_builds(),
            "device": peer_to_hex(&self.device),
            "sandbox": self.sandbox.display().to_string(),
            "shell": self.connected_shell().is_some(),
        })
    }

    // ---- kill switch ----

    /// End a running command, refuse new ones, stop seeding and drop any
    /// pairing. Stays so across restarts until [`resume`](Self::resume).
    pub fn stop(&self) -> Result<(), String> {
        let saved = {
            let mut f = lock(&self.flags);
            f.saved.stopped = true;
            self.console.pause_all();
            self.apply_seeding(&f);
            *lock(&self.pairing) = None;
            let logged = self.log("agent.stop", "kill switch", None, Decision::Allow, None, 0);
            let saved = f.saved.clone();
            self.save(&mut f, saved).and(logged)
        };
        // Outside the lock: this waits for the other app.
        if self.shell.as_ref().is_some_and(|s| !s.kill_all()) {
            let why = "the shell did not confirm it stopped. Force stop \"pocagi Shell\" in Settings";
            self.log("shell.kill_unconfirmed", why, None, Decision::Allow, None, 0)?;
            return Err(why.into());
        }
        saved
    }

    pub fn resume(&self) -> Result<(), String> {
        self.check_intact()?;
        let mut f = lock(&self.flags);
        let saved = Saved { stopped: false, ..f.saved.clone() };
        self.log("agent.resume", "kill switch off", None, Decision::Allow, None, 0)?;
        self.save(&mut f, saved)?;
        self.console.resume();
        self.apply_seeding(&f);
        Ok(())
    }

    // ---- commands ----

    /// Queue a command from this phone. Nothing runs here.
    pub fn request_command(&self, command: &str, cwd: Option<&str>) -> Result<Value, String> {
        self.request_from(self.device, command, cwd)
    }

    /// Queue a command from `peer`, whom a transport must have authenticated.
    /// Refused without a grant that may run commands. The answer says whether
    /// it will run in the shell or as a built-in file command.
    pub fn request_from(&self, peer: PeerKey, command: &str, cwd: Option<&str>) -> Result<Value, String> {
        self.check_intact()?;
        if command.trim().is_empty() || command.len() > MAX_COMMAND || command.contains('\0') {
            return Err(format!("a command is 1 to {MAX_COMMAND} bytes of text"));
        }
        let shell = self.connected_shell().is_some();
        // The shell app has its own folder; the policy is asked about ours.
        let cwd = self.jail.resolve_dir(if shell { None } else { cwd }).map_err(text)?;
        let args = ToolArgs::command(cwd.clone(), command);
        match self.engine.check(&peer, Tool::RunCommand, &args) {
            PolicyDecision::NeedsApproval(id) => {
                // The same request asked twice shares one approval, which must
                // not come to mean something else than the first asker was told.
                if *lock(&self.in_shell).entry(id.clone()).or_insert(shell) != shell {
                    return Err("this command already waits for approval to run elsewhere: deny that first".into());
                }
                let shown = if shell { "the Shell app's folder".to_string() } else { cwd.display().to_string() };
                Ok(json!({ "id": id, "command": command, "cwd": shown, "shell": shell }))
            }
            PolicyDecision::Deny(reason) => {
                self.log_for(peer, "run_command", command, Some(&cwd), Decision::deny(reason.clone()), None, 0)?;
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
                    "shell": lock(&self.in_shell).get(&p.id).copied().unwrap_or(false),
                    "tool": p.tool.name(),
                    "command": p.args.command,
                    "cwd": p.args.cwd,
                    "expires_at": p.expires_at,
                })
            })
            .collect()
    }

    /// The owner pressed "Run": the request runs, if its grant still allows it.
    pub fn approve(&self, id: &str) -> Result<Value, String> {
        self.check_intact()?;
        let p = self.console.pending().into_iter().find(|p| p.id == id).ok_or("no such pending request")?;
        let in_shell = lock(&self.in_shell).get(id).copied().unwrap_or(false);
        // Refused before the approval is used up, so it can be tried again.
        let _one = match in_shell {
            true => Some(self.running.try_lock().map_err(|_| "a command is already running")?),
            false => None,
        };
        self.console.approve(id, Approver::LocalWindow).map_err(text)?;
        lock(&self.in_shell).remove(id);
        if p.tool != Tool::RunCommand {
            self.log_for(p.peer, p.tool.name(), "approved", None, Decision::Allow, None, 0)?;
            return Ok(Value::Null);
        }
        if let PolicyDecision::Deny(reason) | PolicyDecision::NeedsApproval(reason) =
            self.engine.redeem(id, &p.peer, p.tool, &p.args)
        {
            return Err(reason);
        }
        let command = p.args.command.as_deref().unwrap_or_default();
        let out = if in_shell {
            self.run_in_shell(p.peer, command)?
        } else {
            // Resolve again: the folder may have changed while the request waited.
            let cwd = self.jail.resolve_dir(p.args.cwd.as_ref().and_then(|c| c.to_str())).map_err(text)?;
            // An action that cannot be logged does not happen.
            self.log_for(p.peer, "run_command", command, Some(&cwd), Decision::Allow, None, 0)?;
            let out = ops::run(&self.jail, &cwd, command, &|| self.engine.is_paused());
            let done = format!("{} bytes out: {command}", out.output.len());
            self.log_for(p.peer, "run_command.done", &done, Some(&cwd), Decision::Allow, out.exit_code, out.duration_ms)?;
            out
        };
        serde_json::to_value(out).map_err(text)
    }

    fn run_in_shell(&self, peer: PeerKey, command: &str) -> Result<CommandOutput, String> {
        let shell = self.connected_shell().ok_or("the shell is not connected")?;
        self.log_for(peer, "shell.run", command, None, Decision::Allow, None, 0)?;
        // A stop between the approval and the record must not be overtaken.
        if self.engine.is_paused() {
            return Err("stopped".into());
        }
        let start = Instant::now();
        let result = shell.run(command, SHELL_TIMEOUT_MS, MAX_OUTPUT);
        let ms = start.elapsed().as_millis() as u64;
        let mut out = match result {
            Ok(out) => out,
            Err(_) if self.engine.is_paused() => {
                CommandOutput { exit_code: None, timed_out: false, truncated: false, output: "stopped".into(), duration_ms: 0 }
            }
            Err(e) => {
                self.log_for(peer, "shell.failed", &format!("{e}: {command}"), None, Decision::Allow, None, ms)?;
                return Err(e);
            }
        };
        if out.output.len() > MAX_OUTPUT {
            let mut n = MAX_OUTPUT;
            while !out.output.is_char_boundary(n) {
                n -= 1;
            }
            out.output.truncate(n);
            out.truncated = true;
        }
        out.duration_ms = ms;
        let done = format!("{} bytes out: {command}", out.output.len());
        self.log_for(peer, "shell.done", &done, None, Decision::Allow, out.exit_code, ms)?;
        Ok(out)
    }

    pub fn deny(&self, id: &str) -> Result<Value, String> {
        let p = self.console.pending().into_iter().find(|p| p.id == id).ok_or("no such pending request")?;
        self.console.deny(id, Approver::LocalWindow, "denied on the phone").map_err(text)?;
        lock(&self.in_shell).remove(id);
        let command = p.args.command.as_deref().unwrap_or_default();
        self.log(p.tool.name(), command, p.args.cwd.as_deref(), Decision::deny("denied on the phone"), None, 0)?;
        Ok(Value::Null)
    }

    // ---- pairing and grants ----

    pub fn pair_start(&self, role: &str) -> Result<Value, String> {
        self.check_intact()?;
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
        self.check_intact()?;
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
        let mut f = lock(&self.flags);
        let saved = f.saved.clone();
        self.save(&mut f, saved)
    }

    pub fn revoke(&self, peer: &str) -> Result<Value, String> {
        self.check_intact()?;
        let key = peer_from_hex(peer).ok_or("bad peer key")?;
        if key == self.device {
            return Err("this phone's own grant stays".into());
        }
        let had = self.console.revoke(&key);
        // What it asked for may be running now.
        if had && self.running.try_lock().is_err() {
            if let Some(shell) = &self.shell {
                shell.kill_all();
            }
        }
        self.save_grants()?;
        self.log("pair.revoke", peer, None, Decision::Allow, None, 0)?;
        Ok(json!(had))
    }
}

#[cfg(test)]
mod shell_tests;
#[cfg(test)]
mod tests;
