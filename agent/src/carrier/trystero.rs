//! The parts of Trystero 0.27 (`@trystero-p2p/core`) the agent has to speak
//! for a page to connect to it: topic names, SDP encryption, the frames on
//! its `data` channel and the P-256 identity handshake, as the responder.
//! `tests/trystero_interop.rs` runs these against the JavaScript.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::Aes256Gcm;
use p256::ecdsa::signature::{Signer, Verifier};
use p256::ecdsa::{Signature, SigningKey, VerifyingKey};
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// `APP_ID` and `ROOM_ID` in `src/signal_trystero.js`.
pub const APP_ID: &str = "pocagi-swarm-v1";
pub const DEFAULT_ROOM: &str = "swarm";
pub const MAX_SIGNAL_CHARS: usize = 131_072;

const PEER_ID_LEN: usize = 20;
const USER_ID_LEN: usize = 22;
/// First character pair of the highest ids. The lower id sends the offer, so
/// with this prefix all but one page in 3844 offers to us.
const ID_PREFIX: &str = "zz";

// ---- encodings ----

const B64: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

pub fn b64(bytes: &[u8]) -> String {
    let mut out = String::new();
    for c in bytes.chunks(3) {
        let n = c.iter().enumerate().fold(0u32, |n, (i, b)| n | u32::from(*b) << (16 - 8 * i));
        for i in 0..=c.len() {
            out.push(B64[(n >> (18 - 6 * i) & 63) as usize] as char);
        }
    }
    out
}

pub fn unb64(text: &str) -> Option<Vec<u8>> {
    let (mut acc, mut bits, mut out) = (0u32, 0, Vec::new());
    for c in text.bytes() {
        acc = acc << 6 | B64.iter().position(|b| *b == c)? as u32;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
        }
        acc &= (1 << bits) - 1;
    }
    (acc == 0).then_some(out)
}

/// The `len` lowest base62 digits of `digest` read as one big number.
fn base62(digest: &[u8], len: usize) -> String {
    const DIGITS: &[u8] = b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
    let mut n = digest.to_vec();
    let mut out = vec![0u8; len];
    for slot in out.iter_mut().rev() {
        let mut rem = 0u32;
        for b in n.iter_mut() {
            let cur = rem << 8 | u32::from(*b);
            *b = (cur / 62) as u8;
            rem = cur % 62;
        }
        *slot = DIGITS[rem as usize];
    }
    String::from_utf8(out).unwrap_or_default()
}

fn id_of(kind: &str, compact_pub: &str, len: usize) -> String {
    base62(&Sha256::digest(format!("trystero:{kind}:v1:{compact_pub}")), len)
}

pub fn valid_peer_id(id: &str) -> bool {
    id.len() == PEER_ID_LEN && id.bytes().all(|b| b.is_ascii_alphanumeric())
}

// ---- the room ----

fn json_of(parts: &[&str]) -> String {
    json!(parts).to_string()
}

fn hash_topic(text: &str) -> String {
    b64(&Sha256::digest(text))
}

/// Topics and key of one room, derived as `strategy.mjs` does with no password.
#[derive(Clone)]
pub struct Room {
    pub app_id: String,
    pub room_id: String,
    cipher: Aes256Gcm,
}

impl Room {
    pub fn new(app_id: &str, room_id: &str) -> Room {
        let key = Sha256::digest(json_of(&["trystero:room-aes:v3", app_id, room_id]));
        Room { app_id: app_id.into(), room_id: room_id.into(), cipher: Aes256Gcm::new(&key) }
    }

    fn plain_topic(&self) -> String {
        json_of(&["Trystero", &self.app_id, &self.room_id])
    }

    /// Where peers announce themselves.
    pub fn root_topic(&self) -> String {
        hash_topic(&self.plain_topic())
    }

    /// Where messages for one peer go.
    pub fn peer_topic(&self, peer_id: &str) -> String {
        hash_topic(&json_of(&[&self.plain_topic(), peer_id]))
    }

    /// `kind` is `offer`, `answer` or `candidate`; it is authenticated with the
    /// sender's id and the offer id.
    pub fn seal(&self, kind: &str, peer_id: &str, offer_id: &str, text: &str) -> Option<String> {
        let mut iv = [0u8; 12];
        rand::rngs::OsRng.fill_bytes(&mut iv);
        let aad = format!("{kind}|{peer_id}|{offer_id}");
        let sealed = self.cipher.encrypt(&iv.into(), Payload { msg: text.as_bytes(), aad: aad.as_bytes() }).ok()?;
        Some(b64(&[iv.as_slice(), &sealed].concat()))
    }

    pub fn open(&self, kind: &str, peer_id: &str, offer_id: &str, sealed: &str) -> Option<String> {
        let packed = unb64(sealed).filter(|p| p.len() >= 28)?;
        let (iv, body) = packed.split_at(12);
        let iv: [u8; 12] = iv.try_into().ok()?;
        let aad = format!("{kind}|{peer_id}|{offer_id}");
        let plain = self.cipher.decrypt(&iv.into(), Payload { msg: body, aad: aad.as_bytes() }).ok()?;
        String::from_utf8(plain).ok()
    }
}

// ---- frames on Trystero's `data` channel (action-wire.mjs) ----

pub const HANDSHAKE_DATA: &str = "@_hsdata";
pub const HANDSHAKE_READY: &str = "@_hsready";
const HEADER: usize = 36;
const MAX_FRAME: usize = 16 * 1024;

#[derive(Debug, PartialEq)]
pub enum Body {
    Text(String),
    Json(Value),
}

/// A message small enough for one frame.
pub fn encode_action(kind: &str, body: &Body) -> Option<Vec<u8>> {
    let (format, data) = match body {
        Body::Text(t) => (0u8, t.clone()),
        Body::Json(v) => (1u8, v.to_string()),
    };
    if kind.len() > 32 || HEADER + data.len() > MAX_FRAME {
        return None;
    }
    let mut out = vec![0u8; HEADER];
    out[0] = 3;
    out[1] = format << 4;
    out[2..2 + kind.len()].copy_from_slice(kind.as_bytes());
    out.extend_from_slice(data.as_bytes());
    Some(out)
}

/// The action name and body of a one-frame message; anything else is `None`
/// (chunked transfers carry nothing the agent reads).
pub fn decode_action(frame: &[u8]) -> Option<(String, Body)> {
    if frame.len() < HEADER || frame[0] != 3 || frame[1] & 15 != 0 {
        return None;
    }
    let meta = usize::from(u16::from_be_bytes([frame[34], frame[35]]));
    let data = std::str::from_utf8(frame.get(HEADER + meta..)?).ok()?;
    let kind = std::str::from_utf8(&frame[2..34]).ok()?.replace('\0', "");
    let body = match frame[1] >> 4 & 3 {
        0 => Body::Text(data.into()),
        1 => Body::Json(serde_json::from_str(data).ok()?),
        _ => return None,
    };
    Some((kind, body))
}

// ---- identity and handshake (identity.mjs, handshake.mjs) ----

/// One P-256 key for this run, used as both the endpoint and the user key.
#[derive(Clone)]
pub struct Identity {
    key: SigningKey,
    public: String,
    pub peer_id: String,
    pub user_id: String,
}

impl Identity {
    fn of(key: SigningKey) -> Identity {
        let point = key.verifying_key().to_encoded_point(false);
        let xy = &point.as_bytes()[1..];
        let public = format!("{}.{}", b64(&xy[..32]), b64(&xy[32..]));
        let peer_id = id_of("pid", &public, PEER_ID_LEN);
        let user_id = id_of("uid", &public, USER_ID_LEN);
        Identity { key, public, peer_id, user_id }
    }

    /// Any id.
    pub fn random() -> Identity {
        Identity::of(SigningKey::random(&mut rand::rngs::OsRng))
    }

    /// An id high enough that pages send the offer (a few thousand tries).
    pub fn answering() -> Identity {
        loop {
            let id = Identity::random();
            if id.peer_id.as_str() >= ID_PREFIX {
                return id;
            }
        }
    }

    fn sign(&self, bytes: &[u8]) -> String {
        let sig: Signature = self.key.sign(bytes);
        b64(&sig.normalize_s().unwrap_or(sig).to_bytes())
    }

    fn claims(&self, step: u8, nonce: &str, dtls: &[String]) -> Value {
        json!({ "__trystero_id": step, "n": nonce, "dtls": dtls, "uid": self.user_id, "pk": self.public, "uk": self.public })
    }
}

/// The `a=fingerprint` values of a description, as the handshake compares them.
pub fn fingerprints(sdp: &str) -> Vec<String> {
    let mut out: Vec<String> = sdp
        .lines()
        .filter_map(|l| l.strip_prefix("a=fingerprint:"))
        .map(|v| v.trim().to_lowercase())
        .collect();
    out.sort();
    out.dedup();
    out
}

fn verifying_key(compact: &str) -> Option<VerifyingKey> {
    let (x, y) = compact.split_once('.')?;
    let (x, y) = (unb64(x).filter(|x| x.len() == 32)?, unb64(y).filter(|y| y.len() == 32)?);
    VerifyingKey::from_sec1_bytes(&[&[4u8][..], &x, &y].concat()).ok()
}

struct Remote {
    peer_key: VerifyingKey,
    user_key: VerifyingKey,
    transcript: Vec<u8>,
}

/// The responder side: step 1 in, step 2 out, step 3 in. The initiator is
/// always the lower peer id.
pub struct Responder {
    remote_id: String,
    local_dtls: Vec<String>,
    remote_dtls: Vec<String>,
    pending: Option<Remote>,
}

impl Responder {
    pub fn new(remote_id: &str, local_sdp: &str, remote_sdp: &str) -> Responder {
        Responder {
            remote_id: remote_id.into(),
            local_dtls: fingerprints(local_sdp),
            remote_dtls: fingerprints(remote_sdp),
            pending: None,
        }
    }

    pub fn step1(&mut self, me: &Identity, room: &Room, msg: &Value) -> Option<Value> {
        let text = |k: &str| msg.get(k).and_then(Value::as_str);
        let nonce = text("n").filter(|n| n.len() >= 16 && n.len() <= 64)?;
        let dtls: Vec<String> = serde_json::from_value(msg.get("dtls")?.clone()).ok()?;
        let (uid, pk, uk) = (text("uid")?, text("pk")?, text("uk")?);
        if msg.get("__trystero_id")?.as_u64() != Some(1)
            || self.local_dtls.is_empty()
            || self.remote_dtls.is_empty()
            || dtls != self.remote_dtls
            || id_of("pid", pk, PEER_ID_LEN) != self.remote_id
            || id_of("uid", uk, USER_ID_LEN) != uid
        {
            return None;
        }
        let mut random = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut random);
        let mine = crate::policy::hex_encode(&random);
        let transcript = json!([
            "trystero:id-hs:v2", room.app_id, room.room_id, self.remote_id, me.peer_id,
            nonce, mine, self.remote_dtls, self.local_dtls, uid, me.user_id
        ])
        .to_string()
        .into_bytes();
        let mut reply = me.claims(2, &mine, &self.local_dtls);
        reply["ps"] = me.sign(&transcript).into();
        reply["us"] = me.sign(&transcript).into();
        self.pending = Some(Remote { peer_key: verifying_key(pk)?, user_key: verifying_key(uk)?, transcript });
        Some(reply)
    }

    pub fn step3(&mut self, msg: &Value) -> bool {
        let Some(r) = self.pending.take() else { return false };
        let verify = |field: &str, key: &VerifyingKey| {
            msg.get(field)
                .and_then(Value::as_str)
                .and_then(unb64)
                .and_then(|b| Signature::from_slice(&b).ok())
                .is_some_and(|sig| key.verify(&r.transcript, &sig).is_ok())
        };
        msg.get("__trystero_id").and_then(Value::as_u64) == Some(3) && verify("ps", &r.peer_key) && verify("us", &r.user_key)
    }
}

/// The initiator side, which a page runs; the agent only needs it to test
/// itself over a real connection.
pub mod initiator {
    use super::*;

    pub fn step1(me: &Identity, local_sdp: &str) -> Value {
        let mut random = [0u8; 16];
        rand::rngs::OsRng.fill_bytes(&mut random);
        me.claims(1, &crate::policy::hex_encode(&random), &fingerprints(local_sdp))
    }

    /// Step 3 for a step 2 that verifies.
    pub fn step3(me: &Identity, room: &Room, step1: &Value, step2: &Value) -> Option<Value> {
        let text = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        let (pk, uk) = (text(step2, "pk")?, text(step2, "uk")?);
        let transcript = json!([
            "trystero:id-hs:v2", room.app_id, room.room_id, me.peer_id, id_of("pid", &pk, PEER_ID_LEN),
            step1["n"], step2["n"], step1["dtls"], step2["dtls"], me.user_id, step2["uid"]
        ])
        .to_string()
        .into_bytes();
        for (field, key) in [("ps", &pk), ("us", &uk)] {
            let sig = Signature::from_slice(&unb64(&text(step2, field)?)?).ok()?;
            verifying_key(key)?.verify(&transcript, &sig).ok()?;
        }
        Some(json!({ "__trystero_id": 3, "ps": me.sign(&transcript), "us": me.sign(&transcript) }))
    }
}
