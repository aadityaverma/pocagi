//! Secrets that stay outside this crate: on Android, non-exportable keys in the
//! Android Keystore. Used to seal the device key and to make the phone's state
//! and audit log tamper-evident.

pub trait KeyGuard: Send + Sync {
    /// HMAC-SHA256 of `data`.
    fn mac(&self, data: &[u8]) -> Result<Vec<u8>, String>;
    /// Authenticated encryption; only [`unseal`](Self::unseal) can read it.
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String>;
    fn unseal(&self, blob: &[u8]) -> Result<Vec<u8>, String>;
}

/// A software stand-in for host tests. Not secret, not for any build.
#[cfg(test)]
pub(crate) struct TestGuard(pub u8);

#[cfg(test)]
impl KeyGuard for TestGuard {
    fn mac(&self, data: &[u8]) -> Result<Vec<u8>, String> {
        use sha2::{Digest, Sha256};
        Ok(Sha256::new().chain_update([self.0]).chain_update(data).finalize().to_vec())
    }
    fn seal(&self, plain: &[u8]) -> Result<Vec<u8>, String> {
        let mut out = self.mac(plain)?;
        out.extend(plain.iter().map(|b| b ^ self.0 ^ 0x5a));
        Ok(out)
    }
    fn unseal(&self, blob: &[u8]) -> Result<Vec<u8>, String> {
        let (tag, body) = blob.split_at_checked(32).ok_or("short blob")?;
        let plain: Vec<u8> = body.iter().map(|b| b ^ self.0 ^ 0x5a).collect();
        if self.mac(&plain)? != tag {
            return Err("bad seal".into());
        }
        Ok(plain)
    }
}
