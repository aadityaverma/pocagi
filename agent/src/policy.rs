//! Policy engine for the pocagi companion agent (lane C2).
//!
//! Roles, grants bound to a peer's Ed25519 public key, folder jail checks,
//! the approval queue, trusted-session scope, control sessions, revoke and
//! the kill switch ("pause all").
//!
//! # Two handles, on purpose
//! [`Policy::new`] returns a [`PolicyEngine`] and an [`OwnerConsole`] over the
//! same state.
//! * `PolicyEngine` is what transports and the tool dispatcher use: `check`,
//!   `redeem`, `status`. It can only *ask*; it has no way to approve.
//! * `OwnerConsole` is for the local approval window / tray / owner's paired
//!   phone path and the pairing flow: approve, deny, grant, revoke, trusted
//!   sessions, pause. Never hand it to code that handles browser or relay
//!   input (safety rule 1: a page or relay can never approve its own request).
//!
//! The engine does not kill processes. When sessions must end it emits a
//! [`PolicyEvent`] to the listener installed with [`OwnerConsole::set_listener`];
//! the core acts on it.
//!
//! Paths are checked lexically here (absolute, no `..`, inside a granted
//! folder). Symlink resolution is the file tools' job (C1): canonicalize first,
//! then call `check` with the canonical path, and again when opening.

use std::collections::HashMap;
use std::fmt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use rand::RngCore;
use serde::{Deserialize, Serialize};

/// A peer's Ed25519 public key (32 bytes). Transports authenticate it
/// (signed envelopes, lane I) before calling the policy.
pub type PeerKey = [u8; 32];
pub type ApprovalId = String;

pub const DAY_SECS: u64 = 86_400;
pub const DEFAULT_GRANT_TTL_SECS: u64 = 7 * DAY_SECS;
pub const DEFAULT_TRUSTED_SECS: u64 = 30 * 60;

// ---------------------------------------------------------------- helpers

pub fn hex_encode(b: &[u8]) -> String {
    const H: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(b.len() * 2);
    for x in b {
        s.push(H[(x >> 4) as usize] as char);
        s.push(H[(x & 15) as usize] as char);
    }
    s
}

pub fn hex_decode(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 || !s.is_ascii() {
        return None;
    }
    let v = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    };
    s.as_bytes()
        .chunks(2)
        .map(|p| Some(v(p[0])? << 4 | v(p[1])?))
        .collect()
}

pub fn peer_to_hex(p: &PeerKey) -> String {
    hex_encode(p)
}

pub fn peer_from_hex(s: &str) -> Option<PeerKey> {
    hex_decode(s)?.try_into().ok()
}

fn random_id() -> String {
    let mut b = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut b);
    hex_encode(&b)
}

/// Lexical path check: absolute, no NUL, no `..`. Drops `.` components.
pub fn normalize_path(p: &Path) -> Result<PathBuf, String> {
    if p.to_string_lossy().contains('\0') {
        return Err("path contains NUL".into());
    }
    if !p.is_absolute() {
        return Err(format!("path must be absolute: {}", p.display()));
    }
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => return Err(format!("path contains '..': {}", p.display())),
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    Ok(out)
}

// ------------------------------------------------------------------ clock

/// Injectable time source (unix seconds).
pub trait Clock: Send + Sync {
    fn now(&self) -> u64;
}

pub struct SystemClock;
impl Clock for SystemClock {
    fn now(&self) -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0)
    }
}

/// Manually advanced clock for tests and simulations. Clones share time.
#[derive(Clone)]
pub struct ManualClock(Arc<AtomicU64>);
impl ManualClock {
    pub fn new(start: u64) -> Self {
        ManualClock(Arc::new(AtomicU64::new(start)))
    }
    pub fn advance(&self, secs: u64) {
        self.0.fetch_add(secs, Ordering::SeqCst);
    }
    pub fn set(&self, t: u64) {
        self.0.store(t, Ordering::SeqCst);
    }
}
impl Clock for ManualClock {
    fn now(&self) -> u64 {
        self.0.load(Ordering::SeqCst)
    }
}

// ------------------------------------------------------------ roles, tools

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Role {
    Owner,
    Operator,
    Controller,
    Viewer,
    Guest,
}

impl fmt::Display for Role {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self)
    }
}

macro_rules! tools {
    ($($v:ident => $n:literal, $c:ident;)*) => {
        #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
        pub enum Tool { $($v),* }
        impl Tool {
            pub const ALL: &'static [Tool] = &[$(Tool::$v),*];
            /// MCP tool name, e.g. `shell.open`.
            pub fn name(self) -> &'static str { match self { $(Tool::$v => $n),* } }
            pub fn from_name(s: &str) -> Option<Tool> { match s { $($n => Some(Tool::$v),)* _ => None } }
            fn class(self) -> Class { match self { $(Tool::$v => Class::$c),* } }
        }
    };
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Class {
    Info,
    FileRead,
    FileWrite,
    /// Runs or feeds commands: approval every time unless in a trusted session.
    ShellRun,
    /// Reads output of / kills an already approved shell.
    ShellCtl,
    ScreenShot,
    ScreenRead,
    Input,
    Desktop,
}

tools! {
    ShellOpen => "shell.open", ShellRun;
    ShellWrite => "shell.write", ShellRun;
    ShellRead => "shell.read", ShellCtl;
    ShellKill => "shell.kill", ShellCtl;
    RunCommand => "run_command", ShellRun;
    ReadFile => "read_file", FileRead;
    WriteFile => "write_file", FileWrite;
    ListDir => "list_dir", FileRead;
    SystemInfo => "system_info", Info;
    ScreenCapture => "screen.capture", ScreenShot;
    ScreenUiTree => "screen.ui_tree", ScreenRead;
    ScreenOcr => "screen.ocr", ScreenRead;
    ScreenFind => "screen.find", ScreenRead;
    DisplayList => "display.list", ScreenShot;
    InputMouse => "input.mouse", Input;
    InputKeyboard => "input.keyboard", Input;
    InputWait => "input.wait", Input;
    AppLaunch => "app.launch", Desktop;
    AppQuit => "app.quit", Desktop;
    AppList => "app.list", Desktop;
    WindowList => "window.list", Desktop;
    WindowFocus => "window.focus", Desktop;
    WindowMoveResize => "window.move_resize", Desktop;
    WindowMinimize => "window.minimize", Desktop;
    ClipboardRead => "clipboard.read", Desktop;
    ClipboardWrite => "clipboard.write", Desktop;
    FileReveal => "file.reveal", Desktop;
    FileOpenWith => "file.open_with", Desktop;
}

impl fmt::Display for Tool {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.name())
    }
}

/// Is `tool` in the role's tool set at all? (`screenshot` is the Viewer's
/// optional screenshot-only grant.) Approval rules come after this.
pub fn role_allows(role: Role, screenshot: bool, tool: Tool) -> bool {
    use Class::*;
    let c = tool.class();
    match role {
        Role::Owner => true,
        Role::Operator => matches!(c, Info | FileRead | FileWrite | ShellRun | ShellCtl),
        Role::Controller => matches!(c, Info | ScreenShot | ScreenRead | Input | Desktop),
        Role::Viewer => match c {
            Info | FileRead => true,
            ScreenShot => screenshot,
            _ => false,
        },
        Role::Guest => false,
    }
}

/// What a tool call is about. Filled in by the dispatcher from the MCP call.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolArgs {
    /// Working directory (shell.open, run_command; for shell.write the
    /// session's cwd, if the core knows it).
    pub cwd: Option<PathBuf>,
    /// Every filesystem path the call touches.
    pub paths: Vec<PathBuf>,
    /// The exact command or input text. Shown in the approval window.
    pub command: Option<String>,
    /// The model's stated reason. Shown in the approval window.
    pub why: Option<String>,
}

impl ToolArgs {
    pub fn command(cwd: impl Into<PathBuf>, command: &str) -> Self {
        ToolArgs { cwd: Some(cwd.into()), command: Some(command.into()), ..Default::default() }
    }
    pub fn path(p: impl Into<PathBuf>) -> Self {
        ToolArgs { paths: vec![p.into()], ..Default::default() }
    }
}

// ----------------------------------------------------------- grants, config

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Grant {
    pub peer: PeerKey,
    pub role: Role,
    /// Allowed folders (normalized, absolute). An Owner grant with no folders
    /// is unrestricted; for every other role no folders means no path access.
    pub folders: Vec<PathBuf>,
    /// Viewer only: may take screenshots (`screen.capture`, `display.list`).
    pub screenshot: bool,
    pub granted_at: u64,
    /// `None` = never expires (only the owner's own device by default).
    pub expires_at: Option<u64>,
}

impl Grant {
    fn unrestricted(&self) -> bool {
        self.role == Role::Owner && self.folders.is_empty()
    }
}

/// What the owner asks for when granting. `ttl_secs`: `Some(n)` expires after
/// n seconds, `None` never.
#[derive(Clone, Debug)]
pub struct GrantSpec {
    pub peer: PeerKey,
    pub role: Role,
    pub folders: Vec<PathBuf>,
    pub screenshot: bool,
    pub ttl_secs: Option<u64>,
}

impl GrantSpec {
    /// Default TTL: 7 days; Owner never expires.
    pub fn new(peer: PeerKey, role: Role) -> Self {
        GrantSpec {
            peer,
            role,
            folders: vec![],
            screenshot: false,
            ttl_secs: if role == Role::Owner { None } else { Some(DEFAULT_GRANT_TTL_SECS) },
        }
    }
    pub fn folders(mut self, f: Vec<PathBuf>) -> Self {
        self.folders = f;
        self
    }
    pub fn screenshot(mut self, s: bool) -> Self {
        self.screenshot = s;
        self
    }
    pub fn ttl(mut self, t: Option<u64>) -> Self {
        self.ttl_secs = t;
        self
    }
}

/// Defaults are the public-visitor defaults (safety rule 9).
#[derive(Clone, Debug)]
pub struct PolicyConfig {
    /// Trusted sessions can be started only when this is true. Off by default.
    pub trusted_sessions_enabled: bool,
    /// Upper bound for a trusted session (default 4 h).
    pub max_trusted_secs: u64,
    /// Seconds an approval request waits for the owner.
    pub approval_timeout_secs: u64,
    /// Seconds an approved (single-use) command approval stays redeemable.
    pub approval_valid_secs: u64,
    /// Control session length once approved (default 10 min).
    pub control_session_secs: u64,
    /// Pending approvals per peer, a guard against spam.
    pub max_pending_per_peer: usize,
}

impl Default for PolicyConfig {
    fn default() -> Self {
        PolicyConfig {
            trusted_sessions_enabled: false,
            max_trusted_secs: 4 * 3600,
            approval_timeout_secs: 120,
            approval_valid_secs: 60,
            control_session_secs: 600,
            max_pending_per_peer: 8,
        }
    }
}

// ------------------------------------------------------------- decisions

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Deny(String),
    /// Wait for the owner, then call [`PolicyEngine::redeem`] with this id.
    NeedsApproval(ApprovalId),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ApprovalKind {
    /// One command / shell input, single use.
    Command,
    /// A control session for screen / mouse / keyboard, time limited.
    ControlSession { secs: u64 },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ApprovalStatus {
    Pending,
    Approved,
    Denied(String),
    TimedOut,
    /// Already redeemed (command) or turned into a control session.
    Used,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingApproval {
    pub id: ApprovalId,
    pub peer: PeerKey,
    pub role: Role,
    pub tool: Tool,
    pub args: ToolArgs,
    pub kind: ApprovalKind,
    pub requested_at: u64,
    pub expires_at: u64,
}

/// Who is deciding. Only the local window or an owner's paired device count.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Approver {
    /// The agent's own approval window / tray.
    LocalWindow,
    /// The owner's paired phone: must hold a live Owner grant and must not be
    /// the peer that made the request.
    OwnerDevice(PeerKey),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum EndReason {
    Revoked,
    Expired,
    Regranted,
    PausedAll,
}

/// Emitted to the core. `EndSessions` / `ControlSessionEnded` are the
/// "kill these" callbacks: the policy never touches processes itself.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PolicyEvent {
    ApprovalRequested(PendingApproval),
    ApprovalResolved { id: ApprovalId, status: ApprovalStatus },
    GrantAdded { peer: PeerKey, role: Role, expires_at: Option<u64>, granted_by: String },
    GrantRemoved { peer: PeerKey, reason: EndReason },
    /// End every live session (shell, PTY, control) of this peer now.
    EndSessions { peer: PeerKey, reason: EndReason },
    /// A control session ended (time up or revoked): stop input/screen use.
    ControlSessionEnded { peer: PeerKey, reason: EndReason },
    TrustedSessionStarted { peer: PeerKey, folder: PathBuf, expires_at: u64 },
    TrustedSessionEnded { peer: PeerKey },
    /// Kill switch on: end everything, refuse new work.
    PausedAll,
    /// The owner switched release seeding on or off.
    SeedingChanged { on: bool, granted_by: String },
    Resumed,
}

pub type Listener = Arc<dyn Fn(&PolicyEvent) + Send + Sync>;

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PolicyError {
    InvalidFolder(String),
    NoGrant,
    NotFound,
    NotPending(ApprovalStatus),
    /// The approver is not allowed to decide this request.
    ApproverNotAllowed(String),
    TrustedSessionsDisabled,
    TrustedNotAllowed(String),
}

impl fmt::Display for PolicyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{:?}", self)
    }
}
impl std::error::Error for PolicyError {}

// ------------------------------------------------------------------ state

#[derive(Clone, Debug)]
enum AState {
    Pending,
    Approved { until: u64 },
    Denied(String),
    TimedOut,
    Used,
}

struct Approval {
    req: PendingApproval,
    state: AState,
    resolved_at: u64,
}

struct Trusted {
    folder: PathBuf,
    expires_at: u64,
}

struct State {
    cfg: PolicyConfig,
    grants: HashMap<PeerKey, Grant>,
    approvals: HashMap<ApprovalId, Approval>,
    trusted: HashMap<PeerKey, Trusted>,
    /// peer -> expiry of the active control session
    control: HashMap<PeerKey, u64>,
    paused: bool,
    /// The owner allows seeding release files to other peers.
    seeding: bool,
}

struct Shared {
    state: Mutex<State>,
    clock: Arc<dyn Clock>,
    listener: Mutex<Option<Listener>>,
}

impl Shared {
    fn with<R>(&self, f: impl FnOnce(&mut State, u64, &mut Vec<PolicyEvent>) -> R) -> R {
        let now = self.clock.now();
        let mut events = Vec::new();
        let r = {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.tick(now, &mut events);
            f(&mut st, now, &mut events)
        };
        // Dispatch with no lock held, so a listener may call back in.
        if !events.is_empty() {
            let l = self.listener.lock().unwrap_or_else(|e| e.into_inner()).clone();
            if let Some(l) = l {
                for e in &events {
                    l(e);
                }
            }
        }
        r
    }
}

enum Eval {
    Allow,
    Deny(String),
    Need(ApprovalKind),
}

impl State {
    fn tick(&mut self, now: u64, out: &mut Vec<PolicyEvent>) {
        let expired: Vec<PeerKey> = self
            .grants
            .values()
            .filter(|g| g.expires_at.map_or(false, |e| now >= e))
            .map(|g| g.peer)
            .collect();
        for p in expired {
            self.drop_peer(&p, EndReason::Expired, now, out);
        }
        let t_exp: Vec<PeerKey> =
            self.trusted.iter().filter(|(_, t)| now >= t.expires_at).map(|(p, _)| *p).collect();
        for p in t_exp {
            self.trusted.remove(&p);
            out.push(PolicyEvent::TrustedSessionEnded { peer: p });
        }
        let c_exp: Vec<PeerKey> =
            self.control.iter().filter(|(_, e)| now >= **e).map(|(p, _)| *p).collect();
        for p in c_exp {
            self.control.remove(&p);
            out.push(PolicyEvent::ControlSessionEnded { peer: p, reason: EndReason::Expired });
        }
        for a in self.approvals.values_mut() {
            let timed_out = match a.state {
                AState::Pending => now >= a.req.expires_at,
                AState::Approved { until } => now >= until,
                _ => false,
            };
            if timed_out {
                a.state = AState::TimedOut;
                a.resolved_at = now;
                out.push(PolicyEvent::ApprovalResolved {
                    id: a.req.id.clone(),
                    status: ApprovalStatus::TimedOut,
                });
            }
        }
        self.approvals.retain(|_, a| {
            matches!(a.state, AState::Pending | AState::Approved { .. })
                || now < a.resolved_at.saturating_add(600)
        });
    }

    /// Remove a peer's grant and all derived state; emit the kill events.
    fn drop_peer(&mut self, peer: &PeerKey, reason: EndReason, now: u64, out: &mut Vec<PolicyEvent>) -> bool {
        let had = self.grants.remove(peer).is_some();
        if self.trusted.remove(peer).is_some() {
            out.push(PolicyEvent::TrustedSessionEnded { peer: *peer });
        }
        if self.control.remove(peer).is_some() {
            out.push(PolicyEvent::ControlSessionEnded { peer: *peer, reason });
        }
        let why = format!("{:?}", reason).to_lowercase();
        for a in self.approvals.values_mut() {
            if a.req.peer == *peer && matches!(a.state, AState::Pending | AState::Approved { .. }) {
                let s = format!("grant {}", why);
                a.state = AState::Denied(s.clone());
                a.resolved_at = now;
                out.push(PolicyEvent::ApprovalResolved {
                    id: a.req.id.clone(),
                    status: ApprovalStatus::Denied(s),
                });
            }
        }
        if had {
            out.push(PolicyEvent::GrantRemoved { peer: *peer, reason });
        }
        out.push(PolicyEvent::EndSessions { peer: *peer, reason });
        had
    }

    fn trusted_applies(&self, now: u64, peer: &PeerKey, args: &ToolArgs) -> bool {
        if !self.cfg.trusted_sessions_enabled {
            return false;
        }
        match (self.trusted.get(peer), &args.cwd) {
            (Some(t), Some(cwd)) => now < t.expires_at && cwd.starts_with(&t.folder),
            _ => false,
        }
    }

    fn evaluate(&self, now: u64, peer: &PeerKey, tool: Tool, args: &ToolArgs) -> Eval {
        use Class::*;
        if self.paused {
            return Eval::Deny("agent is paused (kill switch)".into());
        }
        let g = match self.grants.get(peer) {
            Some(g) => g,
            None => return Eval::Deny("no grant for this peer (unpaired)".into()),
        };
        if !role_allows(g.role, g.screenshot, tool) {
            return Eval::Deny(format!("role {} may not use {}", g.role, tool));
        }
        // Folder jail: every path and the cwd, when given.
        let class = tool.class();
        if !g.unrestricted() {
            let all = args.paths.iter().chain(args.cwd.iter());
            for p in all {
                if let Err(e) = normalize_path(p) {
                    return Eval::Deny(e);
                }
                if !g.folders.iter().any(|f| p.starts_with(f)) {
                    return Eval::Deny(format!("path outside allowed folders: {}", p.display()));
                }
            }
        } else {
            for p in args.paths.iter().chain(args.cwd.iter()) {
                if let Err(e) = normalize_path(p) {
                    return Eval::Deny(e);
                }
            }
        }
        // Required arguments.
        match tool {
            Tool::ShellOpen | Tool::RunCommand if args.cwd.is_none() => {
                return Eval::Deny(format!("{} needs a cwd inside an allowed folder", tool));
            }
            Tool::RunCommand | Tool::ShellWrite if args.command.as_deref().map_or(true, str::is_empty) => {
                return Eval::Deny(format!("{} needs the command text", tool));
            }
            Tool::ReadFile | Tool::WriteFile | Tool::ListDir if args.paths.is_empty() => {
                return Eval::Deny(format!("{} needs a path", tool));
            }
            _ => {}
        }
        match class {
            ShellRun => {
                if self.trusted_applies(now, peer, args) {
                    Eval::Allow
                } else {
                    Eval::Need(ApprovalKind::Command)
                }
            }
            ScreenShot if g.role == Role::Viewer => Eval::Allow, // explicit screenshot grant
            ScreenShot | ScreenRead | Input | Desktop => {
                if self.control.get(peer).map_or(false, |e| now < *e) {
                    Eval::Allow
                } else {
                    Eval::Need(ApprovalKind::ControlSession { secs: self.cfg.control_session_secs })
                }
            }
            Info | FileRead | FileWrite | ShellCtl => Eval::Allow,
        }
    }
}

// ----------------------------------------------------------------- handles

pub struct Policy;

impl Policy {
    /// Empty policy: no grants at all. Use [`OwnerConsole::add_grant`].
    pub fn new(cfg: PolicyConfig, clock: Arc<dyn Clock>) -> (PolicyEngine, OwnerConsole) {
        let sh = Arc::new(Shared {
            state: Mutex::new(State {
                cfg,
                grants: HashMap::new(),
                approvals: HashMap::new(),
                trusted: HashMap::new(),
                control: HashMap::new(),
                paused: false,
                seeding: false,
            }),
            clock,
            listener: Mutex::new(None),
        });
        (PolicyEngine(sh.clone()), OwnerConsole(sh))
    }

    /// First-launch state for a public visitor (safety rule 9): default config
    /// (trusted sessions off, shell approval every time) and exactly one grant,
    /// the owner's own device.
    pub fn new_public(owner_device: PeerKey, clock: Arc<dyn Clock>) -> (PolicyEngine, OwnerConsole) {
        let (e, c) = Policy::new(PolicyConfig::default(), clock);
        c.add_grant(GrantSpec::new(owner_device, Role::Owner), "first launch")
            .expect("owner grant without folders is valid");
        (e, c)
    }
}

/// Used by transports and the tool dispatcher. Can ask, cannot approve.
#[derive(Clone)]
pub struct PolicyEngine(Arc<Shared>);

impl PolicyEngine {
    /// The decision function. `peer` must already be authenticated by the
    /// transport. `NeedsApproval(id)` means: show it to the owner, wait, then
    /// call [`redeem`](Self::redeem) (or poll [`status`](Self::status)).
    pub fn check(&self, peer: &PeerKey, tool: Tool, args: &ToolArgs) -> Decision {
        self.0.with(|st, now, out| match st.evaluate(now, peer, tool, args) {
            Eval::Allow => Decision::Allow,
            Eval::Deny(r) => Decision::Deny(r),
            Eval::Need(kind) => {
                let same = |a: &&Approval| {
                    matches!(a.state, AState::Pending)
                        && a.req.peer == *peer
                        && match kind {
                            ApprovalKind::ControlSession { .. } => a.req.kind == kind,
                            ApprovalKind::Command => a.req.tool == tool && a.req.args == *args && a.req.kind == kind,
                        }
                };
                if let Some(a) = st.approvals.values().find(same) {
                    return Decision::NeedsApproval(a.req.id.clone());
                }
                let pending = st
                    .approvals
                    .values()
                    .filter(|a| a.req.peer == *peer && matches!(a.state, AState::Pending))
                    .count();
                if pending >= st.cfg.max_pending_per_peer {
                    return Decision::Deny("too many pending approvals".into());
                }
                let role = st.grants[peer].role;
                let req = PendingApproval {
                    id: random_id(),
                    peer: *peer,
                    role,
                    tool,
                    args: args.clone(),
                    kind,
                    requested_at: now,
                    expires_at: now + st.cfg.approval_timeout_secs,
                };
                let id = req.id.clone();
                out.push(PolicyEvent::ApprovalRequested(req.clone()));
                st.approvals.insert(id.clone(), Approval { req, state: AState::Pending, resolved_at: 0 });
                Decision::NeedsApproval(id)
            }
        })
    }

    /// Same as [`check`](Self::check) with the MCP tool name; unknown names are denied.
    pub fn check_named(&self, peer: &PeerKey, tool: &str, args: &ToolArgs) -> Decision {
        match Tool::from_name(tool) {
            Some(t) => self.check(peer, t, args),
            None => Decision::Deny(format!("unknown tool: {}", tool)),
        }
    }

    pub fn status(&self, id: &str) -> ApprovalStatus {
        self.0.with(|st, _, _| match st.approvals.get(id).map(|a| &a.state) {
            None => ApprovalStatus::Unknown,
            Some(AState::Pending) => ApprovalStatus::Pending,
            Some(AState::Approved { .. }) => ApprovalStatus::Approved,
            Some(AState::Denied(r)) => ApprovalStatus::Denied(r.clone()),
            Some(AState::TimedOut) => ApprovalStatus::TimedOut,
            Some(AState::Used) => ApprovalStatus::Used,
        })
    }

    /// Turn an approved request into `Allow`. The request must match the
    /// original (peer, tool, args). Command approvals are single use and are
    /// re-checked against the current policy (revoke, pause, expiry). For a
    /// control-session approval, returns Allow while the session is active.
    pub fn redeem(&self, id: &str, peer: &PeerKey, tool: Tool, args: &ToolArgs) -> Decision {
        self.0.with(|st, now, _| {
            let Some(a) = st.approvals.get(id) else {
                return Decision::Deny("unknown or expired approval".into());
            };
            if a.req.peer != *peer || a.req.tool != tool || a.req.args != *args {
                return Decision::Deny("approval does not match this request".into());
            }
            let kind = a.req.kind.clone();
            match a.state.clone() {
                AState::Pending => Decision::NeedsApproval(id.to_string()),
                AState::Denied(r) => Decision::Deny(format!("denied by owner: {}", r)),
                AState::TimedOut => Decision::Deny("approval timed out".into()),
                AState::Used if matches!(kind, ApprovalKind::Command) => {
                    Decision::Deny("approval already used".into())
                }
                AState::Used | AState::Approved { .. } => match st.evaluate(now, peer, tool, args) {
                    Eval::Deny(r) => Decision::Deny(r),
                    Eval::Allow => {
                        if let Some(a) = st.approvals.get_mut(id) {
                            if matches!(a.state, AState::Approved { .. }) {
                                a.state = AState::Used;
                                a.resolved_at = now;
                            }
                        }
                        Decision::Allow
                    }
                    Eval::Need(ApprovalKind::Command) if matches!(kind, ApprovalKind::Command) => {
                        if let Some(a) = st.approvals.get_mut(id) {
                            a.state = AState::Used;
                            a.resolved_at = now;
                        }
                        Decision::Allow
                    }
                    Eval::Need(_) => Decision::Deny("control session is no longer active".into()),
                },
            }
        })
    }

    pub fn is_paused(&self) -> bool {
        self.0.with(|st, _, _| st.paused)
    }

    /// Keys with a live grant (`(key, role, screenshot)`), for transports that
    /// must know whom to talk to. Read-only.
    pub fn granted_peers(&self) -> Vec<(PeerKey, Role, bool)> {
        self.0.with(|st, _, _| {
            let mut v: Vec<_> =
                st.grants.values().filter(|g| g.role != Role::Guest).map(|g| (g.peer, g.role, g.screenshot)).collect();
            v.sort_by_key(|g| g.0);
            v
        })
    }

    /// Whether release files may be seeded right now: the owner granted it
    /// and the kill switch is off.
    pub fn seeding_allowed(&self) -> bool {
        self.0.with(|st, _, _| st.seeding && !st.paused)
    }

    pub fn role_of(&self, peer: &PeerKey) -> Option<Role> {
        self.0.with(|st, _, _| st.grants.get(peer).map(|g| g.role))
    }
}

/// Owner-side controls. Keep it away from anything that handles browser or
/// relay input.
#[derive(Clone)]
pub struct OwnerConsole(Arc<Shared>);

impl OwnerConsole {
    /// Install the callback that receives [`PolicyEvent`]s. The core uses
    /// `EndSessions` / `ControlSessionEnded` / `PausedAll` to kill sessions and
    /// everything to feed the audit log.
    pub fn set_listener(&self, l: Listener) {
        *self.0.listener.lock().unwrap_or_else(|e| e.into_inner()) = Some(l);
    }

    pub fn pending(&self) -> Vec<PendingApproval> {
        self.0.with(|st, _, _| {
            let mut v: Vec<_> = st
                .approvals
                .values()
                .filter(|a| matches!(a.state, AState::Pending))
                .map(|a| a.req.clone())
                .collect();
            v.sort_by_key(|r| (r.requested_at, r.id.clone()));
            v
        })
    }

    fn check_approver(st: &State, who: &Approver, requester: &PeerKey) -> Result<(), PolicyError> {
        match who {
            Approver::LocalWindow => Ok(()),
            Approver::OwnerDevice(k) => {
                if k == requester {
                    return Err(PolicyError::ApproverNotAllowed("a peer cannot approve its own request".into()));
                }
                match st.grants.get(k) {
                    Some(g) if g.role == Role::Owner => Ok(()),
                    _ => Err(PolicyError::ApproverNotAllowed("approver is not a paired owner device".into())),
                }
            }
        }
    }

    pub fn approve(&self, id: &str, who: Approver) -> Result<(), PolicyError> {
        self.0.with(|st, now, out| {
            let (peer, kind) = {
                let a = st.approvals.get(id).ok_or(PolicyError::NotFound)?;
                Self::check_approver(st, &who, &a.req.peer)?;
                if !matches!(a.state, AState::Pending) {
                    return Err(PolicyError::NotPending(status_of(&a.state)));
                }
                (a.req.peer, a.req.kind.clone())
            };
            if !st.grants.contains_key(&peer) {
                return Err(PolicyError::NoGrant);
            }
            let a = st.approvals.get_mut(id).ok_or(PolicyError::NotFound)?;
            a.resolved_at = now;
            let status = match kind {
                ApprovalKind::Command => {
                    a.state = AState::Approved { until: now + st.cfg.approval_valid_secs };
                    ApprovalStatus::Approved
                }
                ApprovalKind::ControlSession { secs } => {
                    a.state = AState::Used;
                    st.control.insert(peer, now + secs);
                    ApprovalStatus::Used
                }
            };
            out.push(PolicyEvent::ApprovalResolved { id: id.to_string(), status });
            Ok(())
        })
    }

    pub fn deny(&self, id: &str, who: Approver, reason: &str) -> Result<(), PolicyError> {
        self.0.with(|st, now, out| {
            let a = st.approvals.get(id).ok_or(PolicyError::NotFound)?;
            Self::check_approver(st, &who, &a.req.peer)?;
            if !matches!(a.state, AState::Pending) {
                return Err(PolicyError::NotPending(status_of(&a.state)));
            }
            let a = st.approvals.get_mut(id).ok_or(PolicyError::NotFound)?;
            a.state = AState::Denied(reason.to_string());
            a.resolved_at = now;
            out.push(PolicyEvent::ApprovalResolved {
                id: id.to_string(),
                status: ApprovalStatus::Denied(reason.to_string()),
            });
            Ok(())
        })
    }

    /// Add or replace a grant. Replacing ends the peer's live sessions and
    /// trusted/control sessions (reason `Regranted`).
    pub fn add_grant(&self, spec: GrantSpec, granted_by: &str) -> Result<Grant, PolicyError> {
        let mut folders = Vec::new();
        for f in &spec.folders {
            folders.push(normalize_path(f).map_err(PolicyError::InvalidFolder)?);
        }
        self.0.with(|st, now, out| {
            if st.grants.contains_key(&spec.peer) {
                st.drop_peer(&spec.peer, EndReason::Regranted, now, out);
            }
            let g = Grant {
                peer: spec.peer,
                role: spec.role,
                folders,
                screenshot: spec.screenshot,
                granted_at: now,
                expires_at: spec.ttl_secs.map(|t| now + t),
            };
            st.grants.insert(g.peer, g.clone());
            out.push(PolicyEvent::GrantAdded {
                peer: g.peer,
                role: g.role,
                expires_at: g.expires_at,
                granted_by: granted_by.to_string(),
            });
            Ok(g)
        })
    }

    /// Revoke a peer: removes its grant, trusted and control sessions, denies
    /// its pending approvals and emits `EndSessions` so the core kills its
    /// live sessions. Returns whether a grant existed.
    pub fn revoke(&self, peer: &PeerKey) -> bool {
        self.0.with(|st, now, out| st.drop_peer(peer, EndReason::Revoked, now, out))
    }

    pub fn grants(&self) -> Vec<Grant> {
        self.0.with(|st, _, _| {
            let mut v: Vec<_> = st.grants.values().cloned().collect();
            v.sort_by_key(|g| g.peer);
            v
        })
    }

    pub fn grant_for(&self, peer: &PeerKey) -> Option<Grant> {
        self.0.with(|st, _, _| st.grants.get(peer).cloned())
    }

    /// For persistence by the core (grants only; approvals and sessions are
    /// never persisted).
    pub fn export_grants(&self) -> Vec<Grant> {
        self.grants()
    }

    /// Restore persisted grants. Expired ones are dropped on the next tick.
    pub fn import_grants(&self, grants: Vec<Grant>) -> Result<(), PolicyError> {
        let mut clean = Vec::new();
        for mut g in grants {
            g.folders = g
                .folders
                .iter()
                .map(|f| normalize_path(f).map_err(PolicyError::InvalidFolder))
                .collect::<Result<_, _>>()?;
            clean.push(g);
        }
        self.0.with(|st, _, _| {
            for g in clean {
                st.grants.insert(g.peer, g);
            }
            Ok(())
        })
    }

    /// Owner opt-in; off by default (safety rule 9).
    pub fn set_trusted_sessions_enabled(&self, on: bool) {
        self.0.with(|st, _, out| {
            st.cfg.trusted_sessions_enabled = on;
            if !on {
                let peers: Vec<_> = st.trusted.keys().copied().collect();
                st.trusted.clear();
                out.extend(peers.into_iter().map(|p| PolicyEvent::TrustedSessionEnded { peer: p }));
            }
        })
    }

    /// Start a trusted session: shell calls whose cwd is inside `folder` skip
    /// per-command approval until `cap_secs` pass (clamped to
    /// `max_trusted_secs`). Needs the feature enabled and an Owner/Operator
    /// grant whose folders contain `folder`.
    pub fn start_trusted_session(&self, peer: &PeerKey, folder: &Path, cap_secs: u64) -> Result<u64, PolicyError> {
        let folder = normalize_path(folder).map_err(PolicyError::InvalidFolder)?;
        self.0.with(|st, now, out| {
            if !st.cfg.trusted_sessions_enabled {
                return Err(PolicyError::TrustedSessionsDisabled);
            }
            let g = st.grants.get(peer).ok_or(PolicyError::NoGrant)?;
            if !matches!(g.role, Role::Owner | Role::Operator) {
                return Err(PolicyError::TrustedNotAllowed(format!("role {} has no shell", g.role)));
            }
            if !g.unrestricted() && !g.folders.iter().any(|f| folder.starts_with(f)) {
                return Err(PolicyError::TrustedNotAllowed("folder outside the grant".into()));
            }
            if cap_secs == 0 {
                return Err(PolicyError::TrustedNotAllowed("time cap must be > 0".into()));
            }
            let expires_at = now + cap_secs.min(st.cfg.max_trusted_secs);
            st.trusted.insert(*peer, Trusted { folder: folder.clone(), expires_at });
            out.push(PolicyEvent::TrustedSessionStarted { peer: *peer, folder, expires_at });
            Ok(expires_at)
        })
    }

    pub fn end_trusted_session(&self, peer: &PeerKey) {
        self.0.with(|st, _, out| {
            if st.trusted.remove(peer).is_some() {
                out.push(PolicyEvent::TrustedSessionEnded { peer: *peer });
            }
        })
    }

    pub fn end_control_session(&self, peer: &PeerKey) {
        self.0.with(|st, _, out| {
            if st.control.remove(peer).is_some() {
                out.push(PolicyEvent::ControlSessionEnded { peer: *peer, reason: EndReason::Revoked });
            }
        })
    }

    /// Kill switch ("Pause all"): refuses every request until [`resume`](Self::resume),
    /// drops trusted/control sessions, denies pending approvals and emits
    /// `PausedAll` plus an `EndSessions` per granted peer.
    pub fn pause_all(&self) {
        self.0.with(|st, now, out| {
            st.paused = true;
            let peers: Vec<PeerKey> = st.grants.keys().copied().collect();
            for p in &peers {
                if st.trusted.remove(p).is_some() {
                    out.push(PolicyEvent::TrustedSessionEnded { peer: *p });
                }
                if st.control.remove(p).is_some() {
                    out.push(PolicyEvent::ControlSessionEnded { peer: *p, reason: EndReason::PausedAll });
                }
            }
            for a in st.approvals.values_mut() {
                if matches!(a.state, AState::Pending | AState::Approved { .. }) {
                    a.state = AState::Denied("agent paused".into());
                    a.resolved_at = now;
                    out.push(PolicyEvent::ApprovalResolved {
                        id: a.req.id.clone(),
                        status: ApprovalStatus::Denied("agent paused".into()),
                    });
                }
            }
            out.push(PolicyEvent::PausedAll);
            for p in peers {
                out.push(PolicyEvent::EndSessions { peer: p, reason: EndReason::PausedAll });
            }
        })
    }

    /// Grant or withdraw release seeding (off at start, not tied to a peer).
    pub fn set_seeding(&self, on: bool, granted_by: &str) {
        self.0.with(|st, _, out| {
            if st.seeding != on {
                st.seeding = on;
                out.push(PolicyEvent::SeedingChanged { on, granted_by: granted_by.to_string() });
            }
        })
    }

    pub fn resume(&self) {
        self.0.with(|st, _, out| {
            if st.paused {
                st.paused = false;
                out.push(PolicyEvent::Resumed);
            }
        })
    }

    pub fn is_paused(&self) -> bool {
        self.0.with(|st, _, _| st.paused)
    }

    /// Run expiry processing now (also runs on every call). The core may call
    /// this on a timer so expiry events fire even when nobody is calling in.
    pub fn sweep(&self) {
        self.0.with(|_, _, _| ())
    }

    pub fn now(&self) -> u64 {
        self.0.clock.now()
    }
}

fn status_of(s: &AState) -> ApprovalStatus {
    match s {
        AState::Pending => ApprovalStatus::Pending,
        AState::Approved { .. } => ApprovalStatus::Approved,
        AState::Denied(r) => ApprovalStatus::Denied(r.clone()),
        AState::TimedOut => ApprovalStatus::TimedOut,
        AState::Used => ApprovalStatus::Used,
    }
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;

    const T0: u64 = 1_000_000;

    fn k(n: u8) -> PeerKey {
        [n; 32]
    }
    fn pb(s: &str) -> PathBuf {
        PathBuf::from(s)
    }
    fn setup() -> (PolicyEngine, OwnerConsole, ManualClock) {
        let clock = ManualClock::new(T0);
        let (e, c) = Policy::new(PolicyConfig::default(), Arc::new(clock.clone()));
        (e, c, clock)
    }
    fn grant(c: &OwnerConsole, n: u8, role: Role, folders: &[&str]) {
        c.add_grant(GrantSpec::new(k(n), role).folders(folders.iter().map(|f| pb(f)).collect()), "test")
            .unwrap();
    }
    fn is_deny(d: &Decision) -> bool {
        matches!(d, Decision::Deny(_))
    }
    fn events(c: &OwnerConsole) -> Arc<Mutex<Vec<PolicyEvent>>> {
        let log = Arc::new(Mutex::new(Vec::new()));
        let l = log.clone();
        c.set_listener(Arc::new(move |e| l.lock().unwrap().push(e.clone())));
        log
    }

    /// Representative args for a tool, inside or outside /work.
    fn args_for(tool: Tool, inside: bool) -> ToolArgs {
        let dir = if inside { "/work/p" } else { "/etc" };
        let file = if inside { "/work/p/a.txt" } else { "/etc/passwd" };
        match tool {
            Tool::ShellOpen => ToolArgs { cwd: Some(pb(dir)), ..Default::default() },
            Tool::RunCommand | Tool::ShellWrite => ToolArgs::command(dir, "echo hi"),
            Tool::ReadFile | Tool::WriteFile | Tool::ListDir => ToolArgs::path(file),
            _ => ToolArgs::default(),
        }
    }

    #[derive(Debug, PartialEq, Clone, Copy)]
    enum Want {
        Deny,
        Allow,
        Approval,
    }
    fn kind(d: &Decision) -> Want {
        match d {
            Decision::Allow => Want::Allow,
            Decision::Deny(_) => Want::Deny,
            Decision::NeedsApproval(_) => Want::Approval,
        }
    }

    /// The expected outcome inside the allowed folder, written out by hand
    /// rather than derived from the policy's own tables.
    fn expected(role: Role, screenshot: bool, tool: Tool) -> Want {
        use Tool::*;
        let shell_run = matches!(tool, ShellOpen | ShellWrite | RunCommand);
        let shell_ctl = matches!(tool, ShellRead | ShellKill);
        let files = matches!(tool, ReadFile | WriteFile | ListDir);
        let screen_cap = matches!(tool, ScreenCapture | DisplayList);
        let computer = !(shell_run || shell_ctl || files || tool == SystemInfo);
        match role {
            Role::Guest => Want::Deny,
            Role::Owner | Role::Operator | Role::Controller | Role::Viewer => {
                let allowed = match role {
                    Role::Owner => true,
                    Role::Operator => shell_run || shell_ctl || files || tool == SystemInfo,
                    Role::Controller => computer || tool == SystemInfo,
                    Role::Viewer => {
                        matches!(tool, ReadFile | ListDir | SystemInfo) || (screenshot && screen_cap)
                    }
                    Role::Guest => false,
                };
                if !allowed {
                    Want::Deny
                } else if shell_run {
                    Want::Approval
                } else if computer && !(role == Role::Viewer) {
                    Want::Approval // needs a control session
                } else {
                    Want::Allow
                }
            }
        }
    }

    #[test]
    fn matrix_role_x_tool_inside_folder() {
        for role in [Role::Owner, Role::Operator, Role::Controller, Role::Viewer, Role::Guest] {
            for shot in [false, true] {
                let (e, c, _) = setup();
                c.add_grant(
                    GrantSpec::new(k(1), role).folders(vec![pb("/work")]).screenshot(shot),
                    "t",
                )
                .unwrap();
                for &tool in Tool::ALL {
                    let d = e.check(&k(1), tool, &args_for(tool, true));
                    assert_eq!(kind(&d), expected(role, shot, tool), "{role} shot={shot} {tool}: {d:?}");
                }
            }
        }
    }

    #[test]
    fn matrix_outside_folder_denied_for_path_tools() {
        for role in [Role::Operator, Role::Controller, Role::Viewer] {
            let (e, c, _) = setup();
            grant(&c, 1, role, &["/work"]);
            for tool in [Tool::ReadFile, Tool::WriteFile, Tool::ListDir, Tool::ShellOpen, Tool::RunCommand] {
                let d = e.check(&k(1), tool, &args_for(tool, false));
                assert!(is_deny(&d), "{role} {tool} outside folder should be denied: {d:?}");
            }
        }
        // inside works for Operator
        let (e, c, _) = setup();
        grant(&c, 1, Role::Operator, &["/work"]);
        assert_eq!(e.check(&k(1), Tool::ReadFile, &args_for(Tool::ReadFile, true)), Decision::Allow);
    }

    #[test]
    fn folder_jail_edge_cases() {
        let (e, c, _) = setup();
        grant(&c, 1, Role::Operator, &["/work/proj"]);
        let rd = |p: &str| e.check(&k(1), Tool::ReadFile, &ToolArgs::path(p));
        assert_eq!(rd("/work/proj/a"), Decision::Allow);
        assert_eq!(rd("/work/proj"), Decision::Allow);
        assert!(is_deny(&rd("/work/proj/../secret")), "dotdot");
        assert!(is_deny(&rd("/work/project2/a")), "prefix sibling");
        assert!(is_deny(&rd("relative/a")), "relative");
        assert!(is_deny(&rd("/work/proj/a\0b")), "nul");
        assert!(is_deny(&e.check(&k(1), Tool::ReadFile, &ToolArgs::default())), "no path");
        // cwd for a shell is also jailed, and required.
        assert!(is_deny(&e.check(&k(1), Tool::RunCommand, &ToolArgs::command("/", "ls"))));
        assert!(is_deny(&e.check(&k(1), Tool::RunCommand, &ToolArgs { command: Some("ls".into()), ..Default::default() })));
        // an extra path smuggled in with an allowed one is still checked
        let mixed = ToolArgs { paths: vec![pb("/work/proj/a"), pb("/etc/passwd")], ..Default::default() };
        assert!(is_deny(&e.check(&k(1), Tool::ReadFile, &mixed)));
        // Operator with no folders: no path access
        grant(&c, 2, Role::Operator, &[]);
        assert!(is_deny(&e.check(&k(2), Tool::ReadFile, &ToolArgs::path("/work/proj/a"))));
        // folder must be absolute / without ..
        assert!(matches!(
            c.add_grant(GrantSpec::new(k(3), Role::Viewer).folders(vec![pb("rel")]), "t"),
            Err(PolicyError::InvalidFolder(_))
        ));
        assert!(matches!(
            c.add_grant(GrantSpec::new(k(3), Role::Viewer).folders(vec![pb("/a/../b")]), "t"),
            Err(PolicyError::InvalidFolder(_))
        ));
    }

    #[test]
    fn owner_without_folders_is_unrestricted_but_paths_still_validated() {
        let (e, c, _) = setup();
        grant(&c, 1, Role::Owner, &[]);
        assert_eq!(e.check(&k(1), Tool::ReadFile, &ToolArgs::path("/etc/hosts")), Decision::Allow);
        assert!(is_deny(&e.check(&k(1), Tool::ReadFile, &ToolArgs::path("/etc/../x"))));
        // an Owner with folders is jailed like anyone else
        grant(&c, 2, Role::Owner, &["/work"]);
        assert!(is_deny(&e.check(&k(2), Tool::ReadFile, &ToolArgs::path("/etc/hosts"))));
    }

    #[test]
    fn unpaired_and_unknown_tools() {
        let (e, _c, _) = setup();
        assert!(is_deny(&e.check(&k(9), Tool::SystemInfo, &ToolArgs::default())));
        let (e, c, _) = setup();
        grant(&c, 1, Role::Owner, &[]);
        assert!(is_deny(&e.check_named(&k(1), "rm.everything", &ToolArgs::default())));
        assert_eq!(e.check_named(&k(1), "system_info", &ToolArgs::default()), Decision::Allow);
        for t in Tool::ALL {
            assert_eq!(Tool::from_name(t.name()), Some(*t));
        }
    }

    #[test]
    fn grant_expiry_default_7_days_with_injected_clock() {
        let (e, c, clock) = setup();
        let g = c.add_grant(GrantSpec::new(k(1), Role::Viewer).folders(vec![pb("/work")]), "t").unwrap();
        assert_eq!(g.expires_at, Some(T0 + 7 * DAY_SECS));
        let a = ToolArgs::path("/work/a");
        assert_eq!(e.check(&k(1), Tool::ReadFile, &a), Decision::Allow);
        clock.advance(7 * DAY_SECS - 1);
        assert_eq!(e.check(&k(1), Tool::ReadFile, &a), Decision::Allow);
        clock.advance(1);
        assert!(is_deny(&e.check(&k(1), Tool::ReadFile, &a)));
        assert!(c.grant_for(&k(1)).is_none());
        // Owner device default: no expiry
        let g = c.add_grant(GrantSpec::new(k(2), Role::Owner), "t").unwrap();
        assert_eq!(g.expires_at, None);
        clock.advance(365 * DAY_SECS);
        assert_eq!(e.check(&k(2), Tool::SystemInfo, &ToolArgs::default()), Decision::Allow);
        // custom ttl
        c.add_grant(GrantSpec::new(k(3), Role::Viewer).ttl(Some(60)), "t").unwrap();
        clock.advance(61);
        assert!(is_deny(&e.check(&k(3), Tool::SystemInfo, &ToolArgs::default())));
    }

    #[test]
    fn expiry_ends_live_sessions_via_callback() {
        let (e, c, clock) = setup();
        let log = events(&c);
        c.add_grant(GrantSpec::new(k(1), Role::Operator).folders(vec![pb("/work")]).ttl(Some(100)), "t").unwrap();
        let _ = e.check(&k(1), Tool::RunCommand, &ToolArgs::command("/work", "ls"));
        clock.advance(100);
        c.sweep();
        let l = log.lock().unwrap();
        assert!(l.contains(&PolicyEvent::EndSessions { peer: k(1), reason: EndReason::Expired }));
        assert!(l.contains(&PolicyEvent::GrantRemoved { peer: k(1), reason: EndReason::Expired }));
    }

    #[test]
    fn revoke_ends_live_sessions_and_everything_derived() {
        let (e, c, _) = setup();
        c.set_trusted_sessions_enabled(true);
        grant(&c, 1, Role::Operator, &["/work"]);
        c.start_trusted_session(&k(1), Path::new("/work"), 600).unwrap();
        let log = events(&c);
        grant(&c, 2, Role::Controller, &[]);
        let Decision::NeedsApproval(id) = e.check(&k(2), Tool::InputMouse, &ToolArgs::default()) else { panic!() };
        c.approve(&id, Approver::LocalWindow).unwrap();
        assert_eq!(e.check(&k(2), Tool::InputMouse, &ToolArgs::default()), Decision::Allow);
        log.lock().unwrap().clear();

        assert!(c.revoke(&k(2)));
        {
            let l = log.lock().unwrap();
            assert!(l.contains(&PolicyEvent::EndSessions { peer: k(2), reason: EndReason::Revoked }));
            assert!(l.contains(&PolicyEvent::ControlSessionEnded { peer: k(2), reason: EndReason::Revoked }));
            assert!(l.contains(&PolicyEvent::GrantRemoved { peer: k(2), reason: EndReason::Revoked }));
        }
        assert!(is_deny(&e.check(&k(2), Tool::SystemInfo, &ToolArgs::default())));

        log.lock().unwrap().clear();
        assert!(c.revoke(&k(1)));
        assert!(log.lock().unwrap().contains(&PolicyEvent::TrustedSessionEnded { peer: k(1) }));
        assert!(log.lock().unwrap().contains(&PolicyEvent::EndSessions { peer: k(1), reason: EndReason::Revoked }));
        // revoking an unknown peer still tells the core to end sessions (idempotent), returns false
        log.lock().unwrap().clear();
        assert!(!c.revoke(&k(1)));
        assert!(log.lock().unwrap().contains(&PolicyEvent::EndSessions { peer: k(1), reason: EndReason::Revoked }));
    }

    #[test]
    fn revoke_denies_pending_and_approved_requests() {
        let (e, c, _) = setup();
        grant(&c, 1, Role::Operator, &["/work"]);
        let a1 = ToolArgs::command("/work", "one");
        let a2 = ToolArgs::command("/work", "two");
        let Decision::NeedsApproval(i1) = e.check(&k(1), Tool::RunCommand, &a1) else { panic!() };
        let Decision::NeedsApproval(i2) = e.check(&k(1), Tool::RunCommand, &a2) else { panic!() };
        c.approve(&i2, Approver::LocalWindow).unwrap();
        c.revoke(&k(1));
        assert!(matches!(e.status(&i1), ApprovalStatus::Denied(_)));
        assert!(matches!(e.status(&i2), ApprovalStatus::Denied(_)));
        assert!(is_deny(&e.redeem(&i2, &k(1), Tool::RunCommand, &a2)));
    }

    #[test]
    fn regrant_ends_old_sessions() {
        let (_e, c, _) = setup();
        grant(&c, 1, Role::Operator, &["/work"]);
        let log = events(&c);
        grant(&c, 1, Role::Viewer, &["/work"]);
        assert!(log.lock().unwrap().contains(&PolicyEvent::EndSessions { peer: k(1), reason: EndReason::Regranted }));
    }

    #[test]
    fn approval_queue_approve_then_single_use() {
        let (e, c, _) = setup();
        grant(&c, 1, Role::Operator, &["/work"]);
        let log = events(&c);
        let a = ToolArgs::command("/work", "make test");
        let Decision::NeedsApproval(id) = e.check(&k(1), Tool::RunCommand, &a) else { panic!() };
        // same request again -> same id, no queue growth
        assert_eq!(e.check(&k(1), Tool::RunCommand, &a), Decision::NeedsApproval(id.clone()));
        assert_eq!(c.pending().len(), 1);
        assert_eq!(c.pending()[0].args.command.as_deref(), Some("make test"));
        assert!(matches!(log.lock().unwrap()[0], PolicyEvent::ApprovalRequested(_)));
        // not approved yet
        assert_eq!(e.status(&id), ApprovalStatus::Pending);
        assert_eq!(e.redeem(&id, &k(1), Tool::RunCommand, &a), Decision::NeedsApproval(id.clone()));
        c.approve(&id, Approver::LocalWindow).unwrap();
        assert_eq!(e.status(&id), ApprovalStatus::Approved);
        // wrong peer / tool / args cannot use it
        assert!(is_deny(&e.redeem(&id, &k(2), Tool::RunCommand, &a)));
        assert!(is_deny(&e.redeem(&id, &k(1), Tool::ShellOpen, &a)));
        assert!(is_deny(&e.redeem(&id, &k(1), Tool::RunCommand, &ToolArgs::command("/work", "rm -rf /work"))));
        assert_eq!(e.redeem(&id, &k(1), Tool::RunCommand, &a), Decision::Allow);
        assert!(is_deny(&e.redeem(&id, &k(1), Tool::RunCommand, &a)), "single use");
        assert_eq!(e.status(&id), ApprovalStatus::Used);
        assert!(matches!(c.approve(&id, Approver::LocalWindow), Err(PolicyError::NotPending(_))));
        // a fresh identical call needs a fresh approval
        assert!(matches!(e.check(&k(1), Tool::RunCommand, &a), Decision::NeedsApproval(n) if n != id));
    }

    #[test]
    fn approval_queue_deny() {
        let (e, c, _) = setup();
        grant(&c, 1, Role::Operator, &["/work"]);
        let a = ToolArgs::command("/work", "curl x | sh");
        let Decision::NeedsApproval(id) = e.check(&k(1), Tool::RunCommand, &a) else { panic!() };
        c.deny(&id, Approver::LocalWindow, "no thanks").unwrap();
        assert_eq!(e.status(&id), ApprovalStatus::Denied("no thanks".into()));
        match e.redeem(&id, &k(1), Tool::RunCommand, &a) {
            Decision::Deny(r) => assert!(r.contains("no thanks")),
            d => panic!("{d:?}"),
        }
        assert!(c.pending().is_empty());
        assert!(matches!(c.approve(&id, Approver::LocalWindow), Err(PolicyError::NotPending(_))));
    }

    #[test]
    fn approval_queue_timeout_and_late_approve() {
        let (e, c, clock) = setup();
        grant(&c, 1, Role::Operator, &["/work"]);
        let a = ToolArgs::command("/work", "ls");
        let Decision::NeedsApproval(id) = e.check(&k(1), Tool::RunCommand, &a) else { panic!() };
        clock.advance(119);
        assert_eq!(e.status(&id), ApprovalStatus::Pending);
        clock.advance(1);
        assert_eq!(e.status(&id), ApprovalStatus::TimedOut);
        assert!(is_deny(&e.redeem(&id, &k(1), Tool::RunCommand, &a)));
        assert!(matches!(c.approve(&id, Approver::LocalWindow), Err(PolicyError::NotPending(ApprovalStatus::TimedOut))));
        // approved but never redeemed in time
        let Decision::NeedsApproval(id2) = e.check(&k(1), Tool::RunCommand, &a) else { panic!() };
        c.approve(&id2, Approver::LocalWindow).unwrap();
        clock.advance(61);
        assert!(is_deny(&e.redeem(&id2, &k(1), Tool::RunCommand, &a)));
    }

    #[test]
    fn a_peer_cannot_approve_itself_and_only_owner_devices_count() {
        let (e, c, _) = setup();
        grant(&c, 1, Role::Owner, &[]); // owner's browser on this machine
        grant(&c, 2, Role::Owner, &[]); // owner's phone
        grant(&c, 3, Role::Operator, &["/work"]);
        let a = ToolArgs::command("/work", "ls");
        let Decision::NeedsApproval(id) = e.check(&k(3), Tool::RunCommand, &a) else { panic!() };
        // the requester itself
        assert!(matches!(c.approve(&id, Approver::OwnerDevice(k(3))), Err(PolicyError::ApproverNotAllowed(_))));
        // another non-owner peer, and an unknown key
        grant(&c, 4, Role::Operator, &["/work"]);
        assert!(matches!(c.approve(&id, Approver::OwnerDevice(k(4))), Err(PolicyError::ApproverNotAllowed(_))));
        assert!(matches!(c.approve(&id, Approver::OwnerDevice(k(99))), Err(PolicyError::ApproverNotAllowed(_))));
        assert!(matches!(c.deny(&id, Approver::OwnerDevice(k(3)), "x"), Err(PolicyError::ApproverNotAllowed(_))));
        assert_eq!(e.status(&id), ApprovalStatus::Pending);
        // an owner request can't be approved by itself either
        let Decision::NeedsApproval(oid) = e.check(&k(1), Tool::RunCommand, &ToolArgs::command("/x", "ls")) else { panic!() };
        assert!(matches!(c.approve(&oid, Approver::OwnerDevice(k(1))), Err(PolicyError::ApproverNotAllowed(_))));
        // owner phone is fine
        c.approve(&id, Approver::OwnerDevice(k(2))).unwrap();
        assert_eq!(e.redeem(&id, &k(3), Tool::RunCommand, &a), Decision::Allow);
        // the engine handle has no approve method by construction (compile-time); ids are 128-bit random
        assert_eq!(id.len(), 32);
        assert!(matches!(c.approve("nope", Approver::LocalWindow), Err(PolicyError::NotFound)));
    }

    #[test]
    fn pending_spam_is_capped() {
        let (e, c, _) = setup();
        grant(&c, 1, Role::Operator, &["/work"]);
        for i in 0..8 {
            assert!(matches!(
                e.check(&k(1), Tool::RunCommand, &ToolArgs::command("/work", &format!("c{i}"))),
                Decision::NeedsApproval(_)
            ));
        }
        assert!(is_deny(&e.check(&k(1), Tool::RunCommand, &ToolArgs::command("/work", "c9"))));
    }

    #[test]
    fn trusted_session_bounds() {
        let (e, c, clock) = setup();
        grant(&c, 1, Role::Operator, &["/work"]);
        let inside = ToolArgs::command("/work/proj", "ls");
        // off by default
        assert_eq!(
            c.start_trusted_session(&k(1), Path::new("/work/proj"), 600),
            Err(PolicyError::TrustedSessionsDisabled)
        );
        assert!(matches!(e.check(&k(1), Tool::RunCommand, &inside), Decision::NeedsApproval(_)));
        c.set_trusted_sessions_enabled(true);
        // folder outside the grant, zero cap, viewer role: refused
        assert!(matches!(c.start_trusted_session(&k(1), Path::new("/etc"), 600), Err(PolicyError::TrustedNotAllowed(_))));
        assert!(matches!(c.start_trusted_session(&k(1), Path::new("/work"), 0), Err(PolicyError::TrustedNotAllowed(_))));
        assert!(matches!(c.start_trusted_session(&k(1), Path::new("/work/../etc"), 5), Err(PolicyError::InvalidFolder(_))));
        grant(&c, 2, Role::Viewer, &["/work"]);
        assert!(matches!(c.start_trusted_session(&k(2), Path::new("/work"), 600), Err(PolicyError::TrustedNotAllowed(_))));
        assert_eq!(c.start_trusted_session(&k(9), Path::new("/work"), 600), Err(PolicyError::NoGrant));

        let exp = c.start_trusted_session(&k(1), Path::new("/work/proj"), DEFAULT_TRUSTED_SECS).unwrap();
        assert_eq!(exp, T0 + 1800);
        assert_eq!(e.check(&k(1), Tool::RunCommand, &inside), Decision::Allow);
        assert_eq!(e.check(&k(1), Tool::ShellOpen, &ToolArgs { cwd: Some(pb("/work/proj/sub")), ..Default::default() }), Decision::Allow);
        // outside the trusted folder (but inside the grant): still asks
        assert!(matches!(e.check(&k(1), Tool::RunCommand, &ToolArgs::command("/work/other", "ls")), Decision::NeedsApproval(_)));
        // shell.write without a known cwd: still asks
        assert!(matches!(
            e.check(&k(1), Tool::ShellWrite, &ToolArgs { command: Some("ls\n".into()), ..Default::default() }),
            Decision::NeedsApproval(_)
        ));
        // other peers are unaffected
        grant(&c, 3, Role::Operator, &["/work"]);
        assert!(matches!(e.check(&k(3), Tool::RunCommand, &inside), Decision::NeedsApproval(_)));
        // time cap
        clock.advance(1799);
        assert_eq!(e.check(&k(1), Tool::RunCommand, &inside), Decision::Allow);
        clock.advance(1);
        assert!(matches!(e.check(&k(1), Tool::RunCommand, &inside), Decision::NeedsApproval(_)));
        // cap is clamped to the maximum
        let exp = c.start_trusted_session(&k(1), Path::new("/work"), 999_999).unwrap();
        assert_eq!(exp, clock.now() + 4 * 3600);
        // ending it and disabling the feature both switch it off
        c.end_trusted_session(&k(1));
        assert!(matches!(e.check(&k(1), Tool::RunCommand, &inside), Decision::NeedsApproval(_)));
        c.start_trusted_session(&k(1), Path::new("/work"), 60).unwrap();
        c.set_trusted_sessions_enabled(false);
        assert!(matches!(e.check(&k(1), Tool::RunCommand, &inside), Decision::NeedsApproval(_)));
    }

    #[test]
    fn trusted_session_never_widens_role_or_jail() {
        let (e, c, _) = setup();
        c.set_trusted_sessions_enabled(true);
        grant(&c, 1, Role::Operator, &["/work"]);
        c.start_trusted_session(&k(1), Path::new("/work"), 600).unwrap();
        // computer use stays out of reach for an Operator
        assert!(is_deny(&e.check(&k(1), Tool::InputKeyboard, &ToolArgs::default())));
        // cwd outside the grant is a deny, not a trusted allow
        assert!(is_deny(&e.check(&k(1), Tool::RunCommand, &ToolArgs::command("/etc", "ls"))));
    }

    #[test]
    fn control_session_approved_once_then_time_limited() {
        let (e, c, clock) = setup();
        let log = events(&c);
        grant(&c, 1, Role::Controller, &[]);
        let none = ToolArgs::default();
        let Decision::NeedsApproval(id) = e.check(&k(1), Tool::InputMouse, &none) else { panic!() };
        // same id for another computer-use tool: one approval per session
        assert_eq!(e.check(&k(1), Tool::ScreenCapture, &none), Decision::NeedsApproval(id.clone()));
        assert!(matches!(c.pending()[0].kind, ApprovalKind::ControlSession { secs: 600 }));
        c.approve(&id, Approver::LocalWindow).unwrap();
        for t in [Tool::InputMouse, Tool::InputKeyboard, Tool::ScreenCapture, Tool::AppList, Tool::ClipboardWrite] {
            assert_eq!(e.check(&k(1), t, &none), Decision::Allow, "{t}");
        }
        // no shell for a Controller, even in a control session
        assert!(is_deny(&e.check(&k(1), Tool::RunCommand, &ToolArgs::command("/", "ls"))));
        assert_eq!(e.redeem(&id, &k(1), Tool::InputMouse, &none), Decision::Allow);
        clock.advance(599);
        assert_eq!(e.check(&k(1), Tool::InputMouse, &none), Decision::Allow);
        clock.advance(1);
        c.sweep();
        assert!(log.lock().unwrap().contains(&PolicyEvent::ControlSessionEnded { peer: k(1), reason: EndReason::Expired }));
        assert!(matches!(e.check(&k(1), Tool::InputMouse, &none), Decision::NeedsApproval(n) if n != id));
    }

    #[test]
    fn control_session_for_owner_and_viewer_screenshot_grant() {
        let (e, c, _) = setup();
        grant(&c, 1, Role::Owner, &[]);
        assert!(matches!(e.check(&k(1), Tool::InputMouse, &ToolArgs::default()), Decision::NeedsApproval(_)));
        c.add_grant(GrantSpec::new(k(2), Role::Viewer).screenshot(true), "t").unwrap();
        assert_eq!(e.check(&k(2), Tool::ScreenCapture, &ToolArgs::default()), Decision::Allow);
        assert!(is_deny(&e.check(&k(2), Tool::InputMouse, &ToolArgs::default())));
        assert!(is_deny(&e.check(&k(2), Tool::ScreenOcr, &ToolArgs::default())));
        c.add_grant(GrantSpec::new(k(3), Role::Viewer), "t").unwrap();
        assert!(is_deny(&e.check(&k(3), Tool::ScreenCapture, &ToolArgs::default())));
    }

    #[test]
    fn kill_switch_refuses_everything_and_ends_sessions() {
        let (e, c, _) = setup();
        let log = events(&c);
        grant(&c, 1, Role::Owner, &[]);
        grant(&c, 2, Role::Operator, &["/work"]);
        let a = ToolArgs::command("/work", "ls");
        let Decision::NeedsApproval(id) = e.check(&k(2), Tool::RunCommand, &a) else { panic!() };
        c.pause_all();
        assert!(e.is_paused());
        assert!(log.lock().unwrap().contains(&PolicyEvent::PausedAll));
        assert!(log.lock().unwrap().contains(&PolicyEvent::EndSessions { peer: k(2), reason: EndReason::PausedAll }));
        assert!(is_deny(&e.check(&k(1), Tool::SystemInfo, &ToolArgs::default())));
        assert!(matches!(e.status(&id), ApprovalStatus::Denied(_)));
        c.resume();
        assert_eq!(e.check(&k(1), Tool::SystemInfo, &ToolArgs::default()), Decision::Allow);
        // grants survive a pause
        assert_eq!(c.grants().len(), 2);
    }

    #[test]
    fn public_visitor_defaults() {
        let clock = ManualClock::new(T0);
        let (e, c) = Policy::new_public(k(1), Arc::new(clock.clone()));
        // exactly one grant: the owner's own device
        let gs = c.grants();
        assert_eq!(gs.len(), 1);
        assert_eq!((gs[0].peer, gs[0].role), (k(1), Role::Owner));
        // every other peer is refused everything
        for &t in Tool::ALL {
            assert!(is_deny(&e.check(&k(2), t, &ToolArgs::default())), "{t}");
        }
        // shell needs approval every time, even for the owner
        let a = ToolArgs::command("/home/me", "ls");
        for _ in 0..3 {
            let Decision::NeedsApproval(id) = e.check(&k(1), Tool::RunCommand, &a) else { panic!() };
            c.approve(&id, Approver::LocalWindow).unwrap();
            assert_eq!(e.redeem(&id, &k(1), Tool::RunCommand, &a), Decision::Allow);
        }
        // trusted sessions are off
        assert_eq!(
            c.start_trusted_session(&k(1), Path::new("/home/me"), 600),
            Err(PolicyError::TrustedSessionsDisabled)
        );
        assert!(!PolicyConfig::default().trusted_sessions_enabled);
    }

    #[test]
    fn export_import_grants_round_trip() {
        let (_e, c, clock) = setup();
        grant(&c, 1, Role::Operator, &["/work"]);
        let saved = c.export_grants();
        let (e2, c2) = Policy::new(PolicyConfig::default(), Arc::new(clock.clone()));
        c2.import_grants(saved).unwrap();
        assert_eq!(e2.check(&k(1), Tool::ReadFile, &ToolArgs::path("/work/a")), Decision::Allow);
        clock.advance(8 * DAY_SECS);
        assert!(is_deny(&e2.check(&k(1), Tool::ReadFile, &ToolArgs::path("/work/a"))));
    }

    #[test]
    fn hex_helpers() {
        assert_eq!(hex_decode("zz"), None);
        assert_eq!(hex_decode("abc"), None);
        assert_eq!(peer_from_hex(&peer_to_hex(&k(7))), Some(k(7)));
        assert_eq!(peer_from_hex("00"), None);
    }
}
