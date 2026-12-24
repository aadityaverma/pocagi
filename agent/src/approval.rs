//! Signed approvals from the owner's paired phone (lane R6-approval-protocol).
//!
//! This is the agent side of `docs/R6-approval-proposal.md`; the phone side is
//! `ios/PocagiKit` (`ProposedApproval`). The phone signs a decision about one
//! pending approval with the Ed25519 key it paired with (`pairing.rs`). The agent
//! checks it here, in the order the proposal pins, and applies it to the policy
//! as [`Approver::OwnerDevice`].
//!
//! The agent never trusts the phone's copy of the request. It recomputes the
//! action digest from its own [`PendingApproval`] and compares.
//!
//! The transport is not part of this module. The agent sends what
//! [`request_wire`] makes, and passes the reply to [`RemoteApprovals::handle`].
//! A push message, if one is ever added, only says that an approval is waiting.

use std::collections::HashMap;

use ed25519_dalek::{Signature, VerifyingKey};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

use crate::policy::{
    hex_encode, ApprovalKind, Approver, OwnerConsole, PeerKey, PendingApproval, PolicyError, Role,
};

pub const ACTION_DOMAIN: &[u8] = b"pocagi-approval-action-v1";
pub const DECISION_DOMAIN: &[u8] = b"pocagi-approval-v1";
/// The longest a decision may live: the swarm's `MAX_TTL_MS`.
pub const MAX_DECISION_MS: u64 = 5 * 60_000;
/// How far ahead of the agent's clock a phone's `issued_at` may be.
pub const MAX_SKEW_MS: u64 = 30_000;
pub const WIRE_VERSION: u64 = 1;

/// Why a decision was refused. Each variant is one step of the pinned order.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ApprovalError {
    /// Step 0: the message is not a well-formed v1 decision.
    Malformed(&'static str),
    /// Step 1.
    BadSignature,
    /// Step 2.
    WrongAgent,
    /// Step 3.
    WrongSession,
    /// Step 4: no such pending approval.
    NotPending,
    /// Step 4: the signed action is not this agent's pending request.
    ActionMismatch,
    /// Step 5.
    NotOwner,
    /// Step 6.
    SelfApproval,
    /// Step 7.
    FromTheFuture,
    /// Step 8.
    Expired,
    /// Step 9.
    DeadlineTooFar,
    /// Step 10.
    Replay,
    /// Step 11: the policy refused it (it changed under us).
    Policy(PolicyError),
}

impl std::fmt::Display for ApprovalError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}", self)
    }
}
impl std::error::Error for ApprovalError {}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Verdict {
    Approve,
    Deny,
}

impl Verdict {
    fn byte(self) -> u8 {
        match self {
            Verdict::Approve => 1,
            Verdict::Deny => 0,
        }
    }
}

/// A parsed phone-to-agent decision. Parsing checks only the shape (step 0).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WireDecision {
    pub agent_key: PeerKey,
    pub approver: PeerKey,
    pub id: String,
    pub action: [u8; 32],
    pub verdict: Verdict,
    pub nonce: [u8; 16],
    pub issued_at_ms: u64,
    pub deadline_ms: u64,
    pub session: String,
    pub sig: [u8; 64],
}

// ------------------------------------------------------------- encoding

fn field(out: &mut Vec<u8>, b: &[u8]) {
    out.extend_from_slice(&(b.len() as u32).to_be_bytes());
    out.extend_from_slice(b);
}

fn opt(out: &mut Vec<u8>, s: Option<&str>) {
    match s {
        None => out.push(0),
        Some(s) => {
            out.push(1);
            field(out, s.as_bytes());
        }
    }
}

/// The action digest over the fields of a pending approval that a person
/// decides on. `why` is shown but not signed. `None` if a path or the cwd is
/// not UTF-8: such a request cannot be approved from a phone.
pub fn action_digest(req: &PendingApproval) -> Option<[u8; 32]> {
    let mut b = Vec::with_capacity(256);
    b.extend_from_slice(ACTION_DOMAIN);
    field(&mut b, req.id.as_bytes());
    b.extend_from_slice(&req.peer);
    field(&mut b, req.tool.name().as_bytes());
    opt(&mut b, req.args.command.as_deref());
    let cwd = match &req.args.cwd {
        None => None,
        Some(p) => Some(p.to_str()?),
    };
    opt(&mut b, cwd);
    b.extend_from_slice(&(req.args.paths.len() as u32).to_be_bytes());
    for p in &req.args.paths {
        field(&mut b, p.to_str()?.as_bytes());
    }
    match req.kind {
        ApprovalKind::Command => {
            b.push(0);
            b.extend_from_slice(&0u64.to_be_bytes());
        }
        ApprovalKind::ControlSession { secs } => {
            b.push(1);
            b.extend_from_slice(&secs.to_be_bytes());
        }
    }
    b.extend_from_slice(&req.expires_at.saturating_mul(1000).to_be_bytes());
    Some(Sha256::digest(&b).into())
}

/// The bytes the phone signs.
pub fn signed_bytes(d: &WireDecision) -> Vec<u8> {
    let mut b = Vec::with_capacity(200);
    b.extend_from_slice(DECISION_DOMAIN);
    b.extend_from_slice(&d.agent_key);
    b.extend_from_slice(&d.approver);
    b.extend_from_slice(&d.action);
    b.push(d.verdict.byte());
    b.extend_from_slice(&d.nonce);
    b.extend_from_slice(&d.issued_at_ms.to_be_bytes());
    b.extend_from_slice(&d.deadline_ms.to_be_bytes());
    field(&mut b, d.session.as_bytes());
    b
}

// ----------------------------------------------------------------- wire

/// The agent-to-phone request for one pending approval. `None` when the
/// request has a non-UTF-8 path (see [`action_digest`]).
pub fn request_wire(req: &PendingApproval, agent_key: &PeerKey, session: &str) -> Option<String> {
    let cwd = match &req.args.cwd {
        None => None,
        Some(p) => Some(p.to_str()?.to_string()),
    };
    let paths = req
        .args
        .paths
        .iter()
        .map(|p| p.to_str().map(|s| Value::String(s.to_string())))
        .collect::<Option<Vec<_>>>()?;
    let kind = match req.kind {
        ApprovalKind::Command => json!({"command": {}}),
        ApprovalKind::ControlSession { secs } => json!({"control_session": {"secs": secs}}),
    };
    let mut m = Map::new();
    m.insert("v".into(), json!(WIRE_VERSION));
    m.insert("agent_key".into(), json!(hex_encode(agent_key)));
    m.insert("session".into(), json!(session));
    m.insert("id".into(), json!(req.id));
    m.insert("requester".into(), json!(hex_encode(&req.peer)));
    m.insert("tool".into(), json!(req.tool.name()));
    if let Some(c) = &req.args.command {
        m.insert("command".into(), json!(c));
    }
    if let Some(c) = cwd {
        m.insert("cwd".into(), json!(c));
    }
    m.insert("paths".into(), Value::Array(paths));
    m.insert("kind".into(), kind);
    m.insert("requested_at_ms".into(), json!(req.requested_at.saturating_mul(1000)));
    m.insert("expires_at_ms".into(), json!(req.expires_at.saturating_mul(1000)));
    Some(Value::Object(m).to_string())
}

/// Exactly `N` bytes of lowercase hex, nothing else.
fn hex_exact<const N: usize>(s: &str) -> Option<[u8; N]> {
    if s.len() != 2 * N {
        return None;
    }
    let v = |c: u8| match c {
        b'0'..=b'9' => Some(c - b'0'),
        b'a'..=b'f' => Some(c - b'a' + 10),
        _ => None,
    };
    let mut out = [0u8; N];
    for (i, p) in s.as_bytes().chunks(2).enumerate() {
        out[i] = v(p[0])? << 4 | v(p[1])?;
    }
    Some(out)
}

impl WireDecision {
    /// Step 0: parse a phone-to-agent decision. Refuses wrong hex lengths or
    /// case, verdicts other than "approve"/"deny", a version other than 1, and
    /// numbers that are not plain unsigned integers.
    pub fn parse(text: &str) -> Result<Self, ApprovalError> {
        use ApprovalError::Malformed as M;
        let v: Value = serde_json::from_str(text).map_err(|_| M("not JSON"))?;
        let o = v.as_object().ok_or(M("not an object"))?;
        let s = |k: &'static str| o.get(k).and_then(Value::as_str).ok_or(M(k));
        let n = |k: &'static str| o.get(k).and_then(Value::as_u64).ok_or(M(k));
        if n("v")? != WIRE_VERSION {
            return Err(M("v"));
        }
        let verdict = match s("verdict")? {
            "approve" => Verdict::Approve,
            "deny" => Verdict::Deny,
            _ => return Err(M("verdict")),
        };
        Ok(WireDecision {
            agent_key: hex_exact(s("agent_key")?).ok_or(M("agent_key"))?,
            approver: hex_exact(s("approver")?).ok_or(M("approver"))?,
            id: s("id")?.to_string(),
            action: hex_exact(s("action")?).ok_or(M("action"))?,
            verdict,
            nonce: hex_exact(s("nonce")?).ok_or(M("nonce"))?,
            issued_at_ms: n("issued_at_ms")?,
            deadline_ms: n("deadline_ms")?,
            session: s("session")?.to_string(),
            sig: hex_exact(s("sig")?).ok_or(M("sig"))?,
        })
    }

    pub fn to_wire(&self) -> String {
        json!({
            "v": WIRE_VERSION,
            "agent_key": hex_encode(&self.agent_key),
            "approver": hex_encode(&self.approver),
            "id": self.id,
            "action": hex_encode(&self.action),
            "verdict": match self.verdict { Verdict::Approve => "approve", Verdict::Deny => "deny" },
            "nonce": hex_encode(&self.nonce),
            "issued_at_ms": self.issued_at_ms,
            "deadline_ms": self.deadline_ms,
            "session": self.session,
            "sig": hex_encode(&self.sig),
        })
        .to_string()
    }
}

// ------------------------------------------------------------- verifier

/// Checks phone decisions and applies them to the policy. One per agent run.
pub struct RemoteApprovals {
    agent_key: PeerKey,
    session: String,
    console: OwnerConsole,
    /// (approver, nonce) → deadline_ms. Kept until the deadline passes.
    seen: HashMap<(PeerKey, [u8; 16]), u64>,
}

impl RemoteApprovals {
    pub fn new(agent_key: PeerKey, session: String, console: OwnerConsole) -> Self {
        RemoteApprovals { agent_key, session, console, seen: HashMap::new() }
    }

    /// The policy console decisions are applied to.
    pub fn console(&self) -> &OwnerConsole {
        &self.console
    }

    /// Parse, check (steps 0–10) and apply (step 11) one decision.
    pub fn handle(&mut self, text: &str, now_ms: u64) -> Result<Verdict, ApprovalError> {
        let d = WireDecision::parse(text)?;
        self.verify(&d, now_ms)?;
        self.apply(&d)
    }

    /// Steps 1–10. On success the nonce is recorded, so the same decision is
    /// refused next time.
    pub fn verify(&mut self, d: &WireDecision, now_ms: u64) -> Result<PendingApproval, ApprovalError> {
        use ApprovalError::*;
        // 1. Signature, by the approver key it names.
        let key = VerifyingKey::from_bytes(&d.approver).map_err(|_| BadSignature)?;
        key.verify_strict(&signed_bytes(d), &Signature::from_bytes(&d.sig))
            .map_err(|_| BadSignature)?;
        // 2–3.
        if d.agent_key != self.agent_key {
            return Err(WrongAgent);
        }
        if d.session != self.session {
            return Err(WrongSession);
        }
        // 4. Recompute from our own record.
        let req = self.console.pending().into_iter().find(|r| r.id == d.id).ok_or(NotPending)?;
        if action_digest(&req) != Some(d.action) {
            return Err(ActionMismatch);
        }
        // 5–6.
        match self.console.grant_for(&d.approver) {
            Some(g) if g.role == Role::Owner => {}
            _ => return Err(NotOwner),
        }
        if d.approver == req.peer {
            return Err(SelfApproval);
        }
        // 7–9.
        if d.issued_at_ms > now_ms.saturating_add(MAX_SKEW_MS) {
            return Err(FromTheFuture);
        }
        if now_ms >= d.deadline_ms || now_ms >= req.expires_at.saturating_mul(1000) {
            return Err(Expired);
        }
        if d.deadline_ms > d.issued_at_ms.saturating_add(MAX_DECISION_MS)
            || d.deadline_ms > now_ms.saturating_add(MAX_DECISION_MS + MAX_SKEW_MS)
        {
            return Err(DeadlineTooFar);
        }
        // 10.
        self.seen.retain(|_, until| *until > now_ms);
        if self.seen.insert((d.approver, d.nonce), d.deadline_ms).is_some() {
            return Err(Replay);
        }
        Ok(req)
    }

    /// Step 11. The policy re-checks the Owner grant and that the request is
    /// still pending, so a second decision is refused.
    fn apply(&self, d: &WireDecision) -> Result<Verdict, ApprovalError> {
        let who = Approver::OwnerDevice(d.approver);
        match d.verdict {
            Verdict::Approve => self.console.approve(&d.id, who),
            Verdict::Deny => self.console.deny(&d.id, who, "denied on the owner's phone"),
        }
        .map_err(ApprovalError::Policy)?;
        Ok(d.verdict)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::{
        hex_decode, ApprovalStatus, Decision, GrantSpec, ManualClock, Policy, PolicyConfig, PolicyEngine, Tool, ToolArgs,
    };
    use ed25519_dalek::{Signer, SigningKey};
    use std::path::PathBuf;
    use std::sync::Arc;

    fn sk(n: u8) -> SigningKey {
        SigningKey::from_bytes(&[n; 32])
    }
    fn pk(n: u8) -> PeerKey {
        sk(n).verifying_key().to_bytes()
    }

    // The proposal's test vector (docs/R6-approval-proposal.md).
    const AGENT: &str = "2bc2800b3316e009209ffd757dab19ccf0ae84bc7ae90654e1e81712d270f653";
    const APPROVER: &str = "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c";
    const REQUESTER: &str = "8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394";
    const ACTION: &str = "e35515fb976d652f6c6a5ed62160fe87e025f7c29611a128e44e09e452669d17";
    const SIGNED: &str = "706f636167692d617070726f76616c2d76312bc2800b3316e009209ffd757dab19ccf0ae84bc7ae90654e1e81712d270f6538a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5ce35515fb976d652f6c6a5ed62160fe87e025f7c29611a128e44e09e452669d1701090909090909090909090909090909090000018bcfe568000000018bcfe73cc000000003732d31";
    const SIG: &str = "4015e95555bca58cda3e885ec69198aa521624bee4d1d9d1afa8150e26bade8ab6ce63b0a930ca92f7163d534a667c373d3e7c20c346ad34c7f4fdb57ac0920d";

    fn vector_request() -> PendingApproval {
        PendingApproval {
            id: "a1".into(),
            peer: pk(2),
            role: Role::Operator,
            tool: Tool::from_name("run_command").unwrap(),
            args: ToolArgs {
                cwd: Some("/home/u".into()),
                paths: vec![PathBuf::from("/home/u")],
                command: Some("ls -la".into()),
                why: Some("not signed".into()),
            },
            kind: ApprovalKind::Command,
            requested_at: 1_700_000_000,
            expires_at: 1_700_000_120,
        }
    }

    fn sign(seed: u8, mut d: WireDecision) -> WireDecision {
        d.sig = sk(seed).sign(&signed_bytes(&d)).to_bytes();
        d
    }

    #[test]
    fn matches_the_proposal_vector() {
        assert_eq!(hex_encode(&pk(100)), AGENT);
        assert_eq!(hex_encode(&pk(1)), APPROVER);
        assert_eq!(hex_encode(&pk(2)), REQUESTER);
        let action = action_digest(&vector_request()).unwrap();
        assert_eq!(hex_encode(&action), ACTION);
        let d = sign(
            1,
            WireDecision {
                agent_key: pk(100),
                approver: pk(1),
                id: "a1".into(),
                action,
                verdict: Verdict::Approve,
                nonce: [9; 16],
                issued_at_ms: 1_700_000_000_000,
                deadline_ms: 1_700_000_120_000,
                session: "s-1".into(),
                sig: [0; 64],
            },
        );
        assert_eq!(hex_encode(&signed_bytes(&d)), SIGNED);
        assert_eq!(hex_encode(&d.sig), SIG);
        assert_eq!(WireDecision::parse(&d.to_wire()).unwrap(), d);
    }

    #[test]
    fn why_is_not_signed() {
        let mut r = vector_request();
        r.args.why = Some("something else".into());
        assert_eq!(hex_encode(&action_digest(&r).unwrap()), ACTION);
        r.args.command = Some("ls -la /".into());
        assert_ne!(hex_encode(&action_digest(&r).unwrap()), ACTION);
    }

    #[test]
    fn parse_refuses_bad_shapes() {
        let good: Value = serde_json::from_str(
            &WireDecision {
                agent_key: pk(100),
                approver: pk(1),
                id: "a1".into(),
                action: [7; 32],
                verdict: Verdict::Deny,
                nonce: [9; 16],
                issued_at_ms: 1,
                deadline_ms: 2,
                session: "s".into(),
                sig: hex_decode(SIG).unwrap().try_into().unwrap(),
            }
            .to_wire(),
        )
        .unwrap();
        assert!(WireDecision::parse(&good.to_string()).is_ok());
        let bad = |k: &str, v: Value| {
            let mut o = good.clone();
            o[k] = v;
            WireDecision::parse(&o.to_string())
        };
        for (k, v) in [
            ("v", json!(2)),
            ("v", json!(true)),
            ("verdict", json!("yes")),
            ("verdict", json!(1)),
            ("agent_key", json!(&AGENT[2..])),
            ("approver", json!(APPROVER.to_uppercase())),
            ("action", json!(format!("{ACTION}00"))),
            ("nonce", json!("09")),
            ("sig", json!(&SIG[..126])),
            ("issued_at_ms", json!(-1)),
            ("issued_at_ms", json!(1.5)),
            ("deadline_ms", json!("2")),
            ("session", json!(null)),
        ] {
            assert!(matches!(bad(k, v.clone()), Err(ApprovalError::Malformed(_))), "{k} = {v}");
        }
        assert!(WireDecision::parse("[]").is_err());
        assert!(WireDecision::parse("not json").is_err());
    }

    // ----------------------------------------------------- against the policy

    const T0: u64 = 1_700_000_000; // seconds

    struct Rig {
        engine: PolicyEngine,
        console: OwnerConsole,
        remote: RemoteApprovals,
        id: String,
    }

    /// Owner phone = key 1, requester = key 2 (Operator), agent = key 100.
    fn rig() -> Rig {
        let clock = ManualClock::new(T0);
        let (engine, console) = Policy::new(PolicyConfig::default(), Arc::new(clock));
        console.add_grant(GrantSpec::new(pk(1), Role::Owner), "test").unwrap();
        console
            .add_grant(GrantSpec::new(pk(2), Role::Operator).folders(vec!["/tmp".into()]), "test")
            .unwrap();
        let args = ToolArgs::command("/tmp", "ls -la");
        let id = match engine.check(&pk(2), Tool::from_name("run_command").unwrap(), &args) {
            Decision::NeedsApproval(id) => id,
            d => panic!("expected an approval, got {d:?}"),
        };
        let remote = RemoteApprovals::new(pk(100), "s-1".into(), console.clone());
        Rig { engine, console, remote, id }
    }

    fn decision(r: &Rig, seed: u8, verdict: Verdict, now_ms: u64) -> WireDecision {
        let req = r.console.pending().into_iter().find(|p| p.id == r.id).unwrap();
        let deadline = (now_ms + MAX_DECISION_MS).min(req.expires_at * 1000);
        sign(
            seed,
            WireDecision {
                agent_key: pk(100),
                approver: pk(seed),
                id: r.id.clone(),
                action: action_digest(&req).unwrap(),
                verdict,
                nonce: [seed; 16],
                issued_at_ms: now_ms,
                deadline_ms: deadline,
                session: "s-1".into(),
                sig: [0; 64],
            },
        )
    }

    const NOW: u64 = T0 * 1000;

    #[test]
    fn owner_phone_approves_once() {
        let mut r = rig();
        let d = decision(&r, 1, Verdict::Approve, NOW);
        assert_eq!(r.remote.handle(&d.to_wire(), NOW), Ok(Verdict::Approve));
        assert_eq!(r.engine.status(&r.id), ApprovalStatus::Approved);
        // The same message again: the nonce is seen (step 10 comes after 4, but
        // the request is no longer pending, so step 4 refuses it first).
        assert_eq!(r.remote.handle(&d.to_wire(), NOW), Err(ApprovalError::NotPending));
    }

    #[test]
    fn owner_phone_denies() {
        let mut r = rig();
        let d = decision(&r, 1, Verdict::Deny, NOW);
        assert_eq!(r.remote.handle(&d.to_wire(), NOW), Ok(Verdict::Deny));
        assert!(matches!(r.engine.status(&r.id), ApprovalStatus::Denied(_)));
    }

    #[test]
    fn replay_of_a_verified_nonce_is_refused() {
        let mut r = rig();
        let d = decision(&r, 1, Verdict::Approve, NOW);
        assert!(r.remote.verify(&d, NOW).is_ok());
        assert_eq!(r.remote.verify(&d, NOW), Err(ApprovalError::Replay));
    }

    #[test]
    fn refusals_in_order() {
        use ApprovalError::*;
        let mut r = rig();
        let good = decision(&r, 1, Verdict::Approve, NOW);
        let resign = |d: WireDecision| sign(1, d);

        let mut d = good.clone();
        d.verdict = Verdict::Deny; // changed after signing
        assert_eq!(r.remote.verify(&d, NOW), Err(BadSignature));

        let mut d = good.clone();
        d.agent_key = pk(99);
        assert_eq!(r.remote.verify(&resign(d), NOW), Err(WrongAgent));

        let mut d = good.clone();
        d.session = "s-0".into();
        assert_eq!(r.remote.verify(&resign(d), NOW), Err(WrongSession));

        let mut d = good.clone();
        d.id = "nope".into();
        assert_eq!(r.remote.verify(&resign(d), NOW), Err(NotPending));

        let mut d = good.clone();
        d.action[0] ^= 1; // the phone was shown something else
        assert_eq!(r.remote.verify(&resign(d), NOW), Err(ActionMismatch));

        // A key with no grant, then the Operator requester approving itself.
        let mut d = decision(&r, 3, Verdict::Approve, NOW);
        d = sign(3, d);
        assert_eq!(r.remote.verify(&d, NOW), Err(NotOwner));
        let d = decision(&r, 2, Verdict::Approve, NOW);
        assert_eq!(r.remote.verify(&d, NOW), Err(NotOwner));

        let mut d = good.clone();
        d.issued_at_ms = NOW + MAX_SKEW_MS + 1;
        d.deadline_ms = d.issued_at_ms + 1000;
        assert_eq!(r.remote.verify(&resign(d), NOW), Err(FromTheFuture));

        let mut d = good.clone();
        d.deadline_ms = NOW;
        assert_eq!(r.remote.verify(&resign(d), NOW), Err(Expired));

        let mut d = good.clone();
        d.issued_at_ms = NOW - 1000;
        d.deadline_ms = NOW + MAX_DECISION_MS;
        assert_eq!(r.remote.verify(&resign(d), NOW), Err(DeadlineTooFar));

        // Nothing above was recorded, and the good one still works.
        assert_eq!(r.remote.handle(&good.to_wire(), NOW), Ok(Verdict::Approve));
    }

    #[test]
    fn an_owner_cannot_approve_its_own_request() {
        let clock = ManualClock::new(T0);
        let (engine, console) = Policy::new(PolicyConfig::default(), Arc::new(clock));
        console.add_grant(GrantSpec::new(pk(1), Role::Owner), "test").unwrap();
        // Every run_command needs approval, an Owner's too.
        let args = ToolArgs::command("/tmp", "rm -rf /tmp/x");
        let Decision::NeedsApproval(id) = engine.check(&pk(1), Tool::from_name("run_command").unwrap(), &args) else {
            panic!("an Owner's run_command should need approval");
        };
        {
            let mut remote = RemoteApprovals::new(pk(100), "s-1".into(), console.clone());
            let req = console.pending().into_iter().find(|p| p.id == id).unwrap();
            let d = sign(
                1,
                WireDecision {
                    agent_key: pk(100),
                    approver: pk(1),
                    id,
                    action: action_digest(&req).unwrap(),
                    verdict: Verdict::Approve,
                    nonce: [5; 16],
                    issued_at_ms: NOW,
                    deadline_ms: NOW + 60_000,
                    session: "s-1".into(),
                    sig: [0; 64],
                },
            );
            assert_eq!(remote.verify(&d, NOW), Err(ApprovalError::SelfApproval));
        }
    }

    #[test]
    fn expired_request_is_refused_even_with_a_fresh_decision() {
        let mut r = rig();
        let req = r.console.pending().into_iter().find(|p| p.id == r.id).unwrap();
        let late = req.expires_at * 1000;
        let mut d = decision(&r, 1, Verdict::Approve, NOW);
        d.issued_at_ms = late - 1000;
        d.deadline_ms = late + 1000; // beyond the request's own expiry
        let d = sign(1, d);
        assert_eq!(r.remote.verify(&d, late), Err(ApprovalError::Expired));
    }

    #[test]
    fn request_wire_round_trips_the_fields() {
        let w: Value = serde_json::from_str(&request_wire(&vector_request(), &pk(100), "s-1").unwrap()).unwrap();
        assert_eq!(w["v"], 1);
        assert_eq!(w["agent_key"], AGENT);
        assert_eq!(w["requester"], REQUESTER);
        assert_eq!(w["tool"], "run_command");
        assert_eq!(w["command"], "ls -la");
        assert_eq!(w["paths"], json!(["/home/u"]));
        assert_eq!(w["kind"], json!({"command": {}}));
        assert_eq!(w["expires_at_ms"], 1_700_000_120_000u64);
        assert!(w.get("why").is_none());
    }
}
