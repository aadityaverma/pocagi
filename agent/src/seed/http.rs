//! The real [`OriginClient`]: HTTPS only, no redirects, bounded in size and time.

use super::origin::OriginClient;
use std::io::{Error, ErrorKind, Read};
use std::sync::Arc;
use std::time::Duration;

pub const DEFAULT_BASE: &str = "https://pocagi.com/";

pub struct HttpsOrigin {
    base: String,
    agent: ureq::Agent,
}

impl HttpsOrigin {
    /// `base` is the app scope, `https://host/path/`.
    pub fn new(base: &str) -> Result<HttpsOrigin, String> {
        let ok = base.strip_prefix("https://").is_some_and(|r| !r.starts_with('/') && r.ends_with('/') && !r.contains(['?', '#', '@', ' ']));
        if !ok {
            return Err(format!("origin must be https://host/path/: {base:?}"));
        }
        // rustls marks ring as lacking post-quantum key exchange. The alternative
        // is aws-lc and a C build; chunks are public and checked by signature.
        #[allow(deprecated)]
        let ring = rustls::crypto::ring::default_provider();
        let tls = ureq::tls::TlsConfig::builder()
            .unversioned_rustls_crypto_provider(Arc::new(ring))
            .build();
        let config = ureq::Agent::config_builder()
            .tls_config(tls)
            .https_only(true)
            .max_redirects(0)
            // A proxy from the environment would see which builds we fetch.
            .proxy(None)
            .timeout_global(Some(Duration::from_secs(60)))
            .build();
        Ok(HttpsOrigin { base: base.to_string(), agent: config.into() })
    }
}

impl OriginClient for HttpsOrigin {
    fn get(&self, path: &str, max: usize) -> std::io::Result<Vec<u8>> {
        let response = self.agent.get(format!("{}{path}", self.base)).call().map_err(Error::other)?;
        if response.status().as_u16() != 200 {
            return Err(Error::other(format!("status {}", response.status())));
        }
        let mut out = Vec::new();
        response.into_body().into_reader().take(max as u64 + 1).read_to_end(&mut out)?;
        if out.len() > max {
            return Err(Error::new(ErrorKind::InvalidData, "response over its size limit"));
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_https_scope_is_accepted() {
        assert!(HttpsOrigin::new(DEFAULT_BASE).is_ok());
        for bad in ["http://pocagi.com/", "https://pocagi.com", "https:///", "https://a@b/", "https://pocagi.com/?x/"] {
            assert!(HttpsOrigin::new(bad).is_err(), "{bad}");
        }
    }

    /// Loopback: a plain-HTTP server is never talked to.
    #[test]
    fn plain_http_is_never_sent() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let origin = HttpsOrigin { base: format!("http://{}/", listener.local_addr().unwrap()), ..HttpsOrigin::new(DEFAULT_BASE).unwrap() };
        assert!(origin.get("release/latest.json", 10).is_err());
        assert!(listener.accept().is_err(), "no connection was made");
    }
}
