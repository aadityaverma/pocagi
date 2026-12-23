//! Pairing flow for the companion agent (lane C2).
//!
//! The owner clicks "Pair a device" in the agent's own window. The agent shows
//! a 6-digit code and a QR payload (plain data, no image). The new device types
//! the code or scans the payload and answers with a [`PairRequest`]: its public
//! key, the code, and an Ed25519 signature over (domain, agent key, nonce,
//! code) made with its own key. That proves it holds the key it claims.
//!
//! Then both sides show the same 6-digit confirmation number
//! ([`short_auth_string`]); the owner checks it in the agent window and calls
//! [`PairingSession::confirm`], which creates the grant. Nothing about the
//! browser or relay can skip those two steps: the code is only on the agent's
//! screen, and `confirm` needs the [`OwnerConsole`].
//!
//! Limits: the code is valid for `code_ttl_secs` (default 120), allows
//! `max_attempts` wrong tries (default 5) and then locks, and works once.

use std::path::PathBuf;
use std::sync::Arc;

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::policy::{
    hex_decode, hex_encode, peer_from_hex, peer_to_hex, Clock, Grant, GrantSpec, OwnerConsole, PeerKey,
    PolicyError, Role, DEFAULT_GRANT_TTL_SECS,
};

const SIG_DOMAIN: &[u8] = b"pocagi-pair-v1";
const SAS_DOMAIN: &[u8] = b"pocagi-sas-v1";

#[derive(Clone, Debug)]
pub struct PairingConfig {
    /// Role the new device receives. Pairing as Owner happens on the machine.
    pub role: Role,
    pub folders: Vec<PathBuf>,
    pub screenshot: bool,
    /// Grant lifetime. `None` = never (default for Owner only).
    pub grant_ttl_secs: Option<u64>,
    pub code_ttl_secs: u64,
    pub max_attempts: u32,
}

impl PairingConfig {
    pub fn new(role: Role) -> Self {
        PairingConfig {
            role,
            folders: vec![],
            screenshot: false,
            grant_ttl_secs: if role == Role::Owner { None } else { Some(DEFAULT_GRANT_TTL_SECS) },
            code_ttl_secs: 120,
            max_attempts: 5,
        }
    }
    pub fn folders(mut self, f: Vec<PathBuf>) -> Self {
        self.folders = f;
        self
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PairError {
    Expired,
    /// Too many wrong tries; start a new pairing.
    Locked,
    WrongCode,
    BadSignature,
    /// The key in the request is not the key the transport authenticated.
    KeyMismatch,
    /// Not a valid Ed25519 public key.
    BadKey,
    Malformed(String),
    /// Called in the wrong step (e.g. `confirm` before `submit`, or twice).
    WrongState,
    Policy(PolicyError),
}

impl std::fmt::Display for PairError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{:?}", self)
    }
}
impl std::error::Error for PairError {}

/// What the agent window shows as a QR code (the UI renders the image).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct QrPayload {
    pub agent_key: PeerKey,
    pub nonce: [u8; 16],
    pub code: String,
}

impl QrPayload {
    pub fn to_uri(&self) -> String {
        format!(
            "pocagi://pair?v=1&a={}&n={}&c={}",
            hex_encode(&self.agent_key),
            hex_encode(&self.nonce),
            self.code
        )
    }

    pub fn from_uri(s: &str) -> Result<Self, PairError> {
        let bad = |m: &str| PairError::Malformed(m.to_string());
        let q = s.strip_prefix("pocagi://pair?").ok_or_else(|| bad("not a pairing uri"))?;
        let (mut v, mut a, mut n, mut c) = (None, None, None, None);
        for kv in q.split('&') {
            match kv.split_once('=') {
                Some(("v", x)) => v = Some(x),
                Some(("a", x)) => a = Some(x),
                Some(("n", x)) => n = Some(x),
                Some(("c", x)) => c = Some(x),
                _ => {}
            }
        }
        if v != Some("1") {
            return Err(bad("unsupported version"));
        }
        let agent_key = peer_from_hex(a.ok_or_else(|| bad("missing a"))?).ok_or_else(|| bad("bad agent key"))?;
        let nonce: [u8; 16] = hex_decode(n.ok_or_else(|| bad("missing n"))?)
            .and_then(|b| b.try_into().ok())
            .ok_or_else(|| bad("bad nonce"))?;
        let code = c.ok_or_else(|| bad("missing c"))?.to_string();
        if !valid_code(&code) {
            return Err(bad("bad code"));
        }
        Ok(QrPayload { agent_key, nonce, code })
    }
}

fn valid_code(c: &str) -> bool {
    c.len() == 6 && c.bytes().all(|b| b.is_ascii_digit())
}

fn signed_message(agent_key: &PeerKey, nonce: &[u8; 16], code: &str) -> Vec<u8> {
    let mut m = Vec::new();
    m.extend_from_slice(SIG_DOMAIN);
    m.extend_from_slice(agent_key);
    m.extend_from_slice(nonce);
    m.extend_from_slice(code.as_bytes());
    m
}

/// The new device's answer. Wire form: hex strings.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairRequest {
    pub peer: String,
    pub code: String,
    pub sig: String,
}

impl PairRequest {
    /// Build the request on the joining device. `code` is what the user typed
    /// (or the QR's code), `agent_key` and `nonce` come from the QR payload /
    /// the agent's announcement.
    pub fn sign(sk: &SigningKey, agent_key: &PeerKey, nonce: &[u8; 16], code: &str) -> Self {
        let sig = sk.sign(&signed_message(agent_key, nonce, code));
        PairRequest {
            peer: hex_encode(sk.verifying_key().as_bytes()),
            code: code.to_string(),
            sig: hex_encode(&sig.to_bytes()),
        }
    }

    pub fn from_qr(sk: &SigningKey, qr: &QrPayload) -> Self {
        Self::sign(sk, &qr.agent_key, &qr.nonce, &qr.code)
    }
}

/// Sent back to the joining device so it can show the same confirmation number.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PairResponse {
    pub agent_key: String,
    pub sas: String,
}

/// 6-digit number both screens show; derived from both keys and the nonce.
pub fn short_auth_string(agent_key: &PeerKey, peer: &PeerKey, nonce: &[u8; 16]) -> String {
    let mut h = Sha256::new();
    h.update(SAS_DOMAIN);
    h.update(agent_key);
    h.update(peer);
    h.update(nonce);
    let d = h.finalize();
    let n = u32::from_be_bytes([d[0], d[1], d[2], d[3]]) % 1_000_000;
    format!("{:06}", n)
}

fn ct_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Step {
    Open,
    /// Code and key verified; waiting for the owner to compare the SAS.
    Verified(PeerKey),
    Done,
    Locked,
}

pub struct PairingSession {
    agent_key: PeerKey,
    nonce: [u8; 16],
    code: String,
    cfg: PairingConfig,
    clock: Arc<dyn Clock>,
    expires_at: u64,
    attempts: u32,
    step: Step,
}

impl PairingSession {
    /// Start with a fresh random code and nonce (OS randomness).
    pub fn start(agent_key: PeerKey, cfg: PairingConfig, clock: Arc<dyn Clock>) -> Self {
        let mut r = rand::rngs::OsRng;
        let mut nonce = [0u8; 16];
        r.fill_bytes(&mut nonce);
        let code = format!("{:06}", r.next_u32() % 1_000_000);
        Self::start_with(agent_key, cfg, clock, code, nonce)
    }

    /// Deterministic start for tests.
    pub fn start_with(agent_key: PeerKey, cfg: PairingConfig, clock: Arc<dyn Clock>, code: String, nonce: [u8; 16]) -> Self {
        let expires_at = clock.now() + cfg.code_ttl_secs;
        PairingSession { agent_key, nonce, code, cfg, clock, expires_at, attempts: 0, step: Step::Open }
    }

    /// The code to display in the agent window.
    pub fn code(&self) -> &str {
        &self.code
    }
    pub fn nonce(&self) -> &[u8; 16] {
        &self.nonce
    }
    pub fn expires_at(&self) -> u64 {
        self.expires_at
    }
    pub fn qr(&self) -> QrPayload {
        QrPayload { agent_key: self.agent_key, nonce: self.nonce, code: self.code.clone() }
    }

    /// Step 1: verify a request. `transport_peer` is the key the transport
    /// authenticated for this connection (pass it whenever known; a mismatch
    /// with the key inside the request is refused). On success returns the
    /// confirmation number to show to the owner; no grant exists yet.
    pub fn submit(&mut self, req: &PairRequest, transport_peer: Option<&PeerKey>) -> Result<PairResponse, PairError> {
        match self.step {
            Step::Locked => return Err(PairError::Locked),
            Step::Open => {}
            _ => return Err(PairError::WrongState),
        }
        if self.clock.now() >= self.expires_at {
            return Err(PairError::Expired);
        }
        let r = self.verify(req, transport_peer);
        match r {
            Ok(peer) => {
                self.step = Step::Verified(peer);
                Ok(PairResponse {
                    agent_key: peer_to_hex(&self.agent_key),
                    sas: short_auth_string(&self.agent_key, &peer, &self.nonce),
                })
            }
            Err(e) => {
                self.attempts += 1;
                if self.attempts >= self.cfg.max_attempts {
                    self.step = Step::Locked;
                }
                Err(e)
            }
        }
    }

    fn verify(&self, req: &PairRequest, transport_peer: Option<&PeerKey>) -> Result<PeerKey, PairError> {
        let peer = peer_from_hex(&req.peer).ok_or_else(|| PairError::Malformed("peer key".into()))?;
        if let Some(t) = transport_peer {
            if *t != peer {
                return Err(PairError::KeyMismatch);
            }
        }
        let vk = VerifyingKey::from_bytes(&peer).map_err(|_| PairError::BadKey)?;
        let sig: [u8; 64] = hex_decode(&req.sig)
            .and_then(|b| b.try_into().ok())
            .ok_or_else(|| PairError::Malformed("signature".into()))?;
        vk.verify(&signed_message(&self.agent_key, &self.nonce, &req.code), &Signature::from_bytes(&sig))
            .map_err(|_| PairError::BadSignature)?;
        if !ct_eq(req.code.as_bytes(), self.code.as_bytes()) {
            return Err(PairError::WrongCode);
        }
        Ok(peer)
    }

    /// The key that passed step 1, if any (for the confirmation screen).
    pub fn verified_peer(&self) -> Option<PeerKey> {
        match self.step {
            Step::Verified(p) => Some(p),
            _ => None,
        }
    }

    /// Step 2: the owner confirmed the numbers match. Creates the grant. Needs
    /// the [`OwnerConsole`], so it can only be called from owner-side code.
    pub fn confirm(&mut self, console: &OwnerConsole, granted_by: &str) -> Result<Grant, PairError> {
        let Step::Verified(peer) = self.step else {
            return Err(PairError::WrongState);
        };
        if self.clock.now() >= self.expires_at {
            return Err(PairError::Expired);
        }
        let spec = GrantSpec {
            peer,
            role: self.cfg.role,
            folders: self.cfg.folders.clone(),
            screenshot: self.cfg.screenshot,
            ttl_secs: self.cfg.grant_ttl_secs,
        };
        let g = console.add_grant(spec, granted_by).map_err(PairError::Policy)?;
        self.step = Step::Done;
        Ok(g)
    }

    /// The owner pressed "that is not my device": back to Open is NOT allowed;
    /// the session is burned and a new code is needed.
    pub fn reject(&mut self) {
        self.step = Step::Locked;
    }
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::{Decision, ManualClock, Policy, PolicyConfig, Tool, ToolArgs};

    const NONCE: [u8; 16] = [7; 16];

    fn sk(n: u8) -> SigningKey {
        SigningKey::from_bytes(&[n; 32])
    }
    fn pk(n: u8) -> PeerKey {
        *sk(n).verifying_key().as_bytes()
    }
    fn session(role: Role, clock: &ManualClock) -> PairingSession {
        PairingSession::start_with(
            pk(100),
            PairingConfig::new(role).folders(vec![PathBuf::from("/work")]),
            Arc::new(clock.clone()),
            "123456".into(),
            NONCE,
        )
    }
    fn policy(clock: &ManualClock) -> (crate::policy::PolicyEngine, OwnerConsole) {
        Policy::new(PolicyConfig::default(), Arc::new(clock.clone()))
    }

    #[test]
    fn happy_path_code_then_confirm_creates_grant() {
        let clock = ManualClock::new(1000);
        let (engine, console) = policy(&clock);
        let mut s = session(Role::Operator, &clock);
        let req = PairRequest::sign(&sk(1), &pk(100), &NONCE, "123456");
        let resp = s.submit(&req, Some(&pk(1))).unwrap();
        // joiner can compute the same confirmation number
        assert_eq!(resp.sas, short_auth_string(&pk(100), &pk(1), &NONCE));
        assert_eq!(resp.agent_key, peer_to_hex(&pk(100)));
        assert_eq!(s.verified_peer(), Some(pk(1)));
        // verified, but no grant until the owner confirms
        assert!(matches!(
            engine.check(&pk(1), Tool::ReadFile, &ToolArgs::path("/work/a")),
            Decision::Deny(_)
        ));
        let g = s.confirm(&console, "owner at the machine").unwrap();
        assert_eq!((g.peer, g.role), (pk(1), Role::Operator));
        assert_eq!(g.expires_at, Some(1000 + 7 * 86_400));
        assert_eq!(engine.check(&pk(1), Tool::ReadFile, &ToolArgs::path("/work/a")), Decision::Allow);
        // a second confirm / submit is refused
        assert_eq!(s.confirm(&console, "x").unwrap_err(), PairError::WrongState);
        assert_eq!(s.submit(&req, None).unwrap_err(), PairError::WrongState);
    }

    #[test]
    fn owner_pairing_has_no_expiry() {
        let clock = ManualClock::new(5);
        let (_e, console) = policy(&clock);
        let mut s = PairingSession::start(pk(100), PairingConfig::new(Role::Owner), Arc::new(clock.clone()));
        let req = PairRequest::sign(&sk(2), &pk(100), s.nonce(), s.code());
        s.submit(&req, None).unwrap();
        let g = s.confirm(&console, "first launch").unwrap();
        assert_eq!((g.role, g.expires_at), (Role::Owner, None));
    }

    #[test]
    fn random_codes_are_six_digits_and_differ() {
        let clock = ManualClock::new(0);
        let a = PairingSession::start(pk(100), PairingConfig::new(Role::Viewer), Arc::new(clock.clone()));
        let b = PairingSession::start(pk(100), PairingConfig::new(Role::Viewer), Arc::new(clock.clone()));
        assert!(valid_code(a.code()) && valid_code(b.code()));
        assert_ne!((a.code(), a.nonce()), (b.code(), b.nonce()));
    }

    #[test]
    fn wrong_code_is_refused_then_locks_after_max_attempts() {
        let clock = ManualClock::new(0);
        let (e, console) = policy(&clock);
        let mut s = session(Role::Viewer, &clock);
        for _ in 0..4 {
            let bad = PairRequest::sign(&sk(1), &pk(100), &NONCE, "000000");
            assert_eq!(s.submit(&bad, None).unwrap_err(), PairError::WrongCode);
        }
        // the 5th wrong try locks; even the right code is then refused
        let bad = PairRequest::sign(&sk(1), &pk(100), &NONCE, "999999");
        assert_eq!(s.submit(&bad, None).unwrap_err(), PairError::WrongCode);
        let good = PairRequest::sign(&sk(1), &pk(100), &NONCE, "123456");
        assert_eq!(s.submit(&good, None).unwrap_err(), PairError::Locked);
        assert_eq!(s.confirm(&console, "x").unwrap_err(), PairError::WrongState);
        assert!(console.grants().is_empty());
        assert!(matches!(e.check(&pk(1), Tool::SystemInfo, &ToolArgs::default()), Decision::Deny(_)));
    }

    #[test]
    fn right_code_after_a_few_wrong_tries_still_works() {
        let clock = ManualClock::new(0);
        let mut s = session(Role::Viewer, &clock);
        let bad = PairRequest::sign(&sk(1), &pk(100), &NONCE, "111111");
        assert_eq!(s.submit(&bad, None).unwrap_err(), PairError::WrongCode);
        let good = PairRequest::sign(&sk(1), &pk(100), &NONCE, "123456");
        assert!(s.submit(&good, None).is_ok());
    }

    #[test]
    fn key_mismatch_with_transport_identity() {
        let clock = ManualClock::new(0);
        let mut s = session(Role::Operator, &clock);
        // request signed by key 1 but arriving on a connection authenticated as key 2
        let req = PairRequest::sign(&sk(1), &pk(100), &NONCE, "123456");
        assert_eq!(s.submit(&req, Some(&pk(2))).unwrap_err(), PairError::KeyMismatch);
        assert_eq!(s.verified_peer(), None);
        // the genuine one still works afterwards
        assert!(s.submit(&req, Some(&pk(1))).is_ok());
    }

    #[test]
    fn signature_must_match_claimed_key_and_session() {
        let clock = ManualClock::new(0);
        // claims key 1, signed by key 2
        let mut s = session(Role::Operator, &clock);
        let mut req = PairRequest::sign(&sk(2), &pk(100), &NONCE, "123456");
        req.peer = peer_to_hex(&pk(1));
        assert_eq!(s.submit(&req, None).unwrap_err(), PairError::BadSignature);
        // signed for another agent key
        let req = PairRequest::sign(&sk(1), &pk(101), &NONCE, "123456");
        assert_eq!(s.submit(&req, None).unwrap_err(), PairError::BadSignature);
        // signed for another nonce (a replay from an earlier session)
        let req = PairRequest::sign(&sk(1), &pk(100), &[9; 16], "123456");
        assert_eq!(s.submit(&req, None).unwrap_err(), PairError::BadSignature);
        // tampered code field after signing
        let mut req = PairRequest::sign(&sk(1), &pk(100), &NONCE, "123456");
        req.code = "654321".into();
        assert_eq!(s.submit(&req, None).unwrap_err(), PairError::BadSignature);
    }

    #[test]
    fn malformed_requests() {
        let clock = ManualClock::new(0);
        let mut s = session(Role::Viewer, &clock);
        let good = PairRequest::sign(&sk(1), &pk(100), &NONCE, "123456");
        let mut r = good.clone();
        r.peer = "zz".into();
        assert!(matches!(s.submit(&r, None), Err(PairError::Malformed(_))));
        let mut r = good.clone();
        r.sig = "00".into();
        assert!(matches!(s.submit(&r, None), Err(PairError::Malformed(_))));
        // a 32-byte value that is not a valid curve point
        let mut r = good.clone();
        r.peer = hex_encode(&[0xffu8; 32]);
        assert!(matches!(s.submit(&r, None), Err(PairError::BadKey | PairError::BadSignature)));
    }

    #[test]
    fn code_expires() {
        let clock = ManualClock::new(100);
        let (_e, console) = policy(&clock);
        let mut s = session(Role::Viewer, &clock);
        let req = PairRequest::sign(&sk(1), &pk(100), &NONCE, "123456");
        clock.advance(120);
        assert_eq!(s.submit(&req, None).unwrap_err(), PairError::Expired);
        // verified in time but the owner takes too long to confirm
        let clock = ManualClock::new(100);
        let mut s = session(Role::Viewer, &clock);
        s.submit(&req, None).unwrap();
        clock.advance(121);
        assert_eq!(s.confirm(&console, "x").unwrap_err(), PairError::Expired);
        assert!(console.grants().is_empty());
    }

    #[test]
    fn owner_can_reject_a_verified_device() {
        let clock = ManualClock::new(0);
        let (_e, console) = policy(&clock);
        let mut s = session(Role::Operator, &clock);
        s.submit(&PairRequest::sign(&sk(1), &pk(100), &NONCE, "123456"), None).unwrap();
        s.reject();
        assert_eq!(s.confirm(&console, "x").unwrap_err(), PairError::WrongState);
        assert!(console.grants().is_empty());
    }

    #[test]
    fn confirm_without_submit_and_policy_errors_surface() {
        let clock = ManualClock::new(0);
        let (_e, console) = policy(&clock);
        let mut s = session(Role::Operator, &clock);
        assert_eq!(s.confirm(&console, "x").unwrap_err(), PairError::WrongState);
        // bad folder in the config is reported, not swallowed
        let mut s = PairingSession::start_with(
            pk(100),
            PairingConfig::new(Role::Operator).folders(vec![PathBuf::from("relative")]),
            Arc::new(clock.clone()),
            "123456".into(),
            NONCE,
        );
        s.submit(&PairRequest::sign(&sk(1), &pk(100), &NONCE, "123456"), None).unwrap();
        assert!(matches!(s.confirm(&console, "x"), Err(PairError::Policy(PolicyError::InvalidFolder(_)))));
    }

    #[test]
    fn qr_payload_round_trip_and_rejects_garbage() {
        let clock = ManualClock::new(0);
        let s = session(Role::Viewer, &clock);
        let uri = s.qr().to_uri();
        assert!(uri.starts_with("pocagi://pair?v=1&a="));
        assert_eq!(QrPayload::from_uri(&uri).unwrap(), s.qr());
        // the joiner can build a request straight from the scanned payload
        let mut s2 = session(Role::Viewer, &clock);
        let req = PairRequest::from_qr(&sk(3), &QrPayload::from_uri(&uri).unwrap());
        assert!(s2.submit(&req, None).is_ok());
        for bad in [
            "https://pocagi.com/pair",
            "pocagi://pair?v=2&a=00&n=00&c=123456",
            &uri.replace("c=123456", "c=12345"),
            &uri.replace("c=123456", "c=12345x"),
            &uri.replace("&n=", "&m="),
            "pocagi://pair?v=1",
        ] {
            assert!(QrPayload::from_uri(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn request_serde_round_trip_and_sas_depends_on_both_keys() {
        let req = PairRequest::sign(&sk(1), &pk(100), &NONCE, "123456");
        assert_eq!(req.peer.len(), 64);
        assert_eq!(req.sig.len(), 128);
        let s1 = short_auth_string(&pk(100), &pk(1), &NONCE);
        assert_eq!(s1.len(), 6);
        assert_ne!(s1, short_auth_string(&pk(100), &pk(2), &NONCE));
        assert_ne!(s1, short_auth_string(&pk(101), &pk(1), &NONCE));
        assert_ne!(s1, short_auth_string(&pk(100), &pk(1), &[8; 16]));
    }
}
