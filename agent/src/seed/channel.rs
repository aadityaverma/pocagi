//! What the seeder needs from a channel-2 "bundle" data channel. No WebRTC
//! carrier exists in the agent yet: [`crate::net::link::SwarmLink`] carries
//! text frames through the public hub, which browsers do not speak this
//! protocol on. A carrier implements [`BundleChannel`] and feeds what it
//! receives to [`super::Seeder::on_frame`].

pub trait BundleChannel {
    fn is_open(&self) -> bool;
    /// Room in the send buffer (peer.js waits while 1 MiB or more is queued).
    fn writable(&self) -> bool;
    fn send_text(&mut self, text: &str) -> std::io::Result<()>;
    fn send_binary(&mut self, frame: &[u8]) -> std::io::Result<()>;
    fn close(&mut self);
}

#[derive(Clone, Copy)]
pub enum Frame<'a> {
    Text(&'a str),
    Binary(&'a [u8]),
}

#[cfg(test)]
pub(crate) mod fake {
    use super::BundleChannel;
    use std::sync::{Arc, Mutex};

    #[derive(Debug, PartialEq)]
    pub enum Sent {
        Text(String),
        Binary(Vec<u8>),
    }

    #[derive(Default)]
    pub struct Wire {
        pub sent: Vec<Sent>,
        pub closed: bool,
        /// The peer has stopped reading.
        pub stuck: bool,
    }

    /// The seeder holds one clone, the test reads the other.
    #[derive(Clone, Default)]
    pub struct FakeChannel(pub Arc<Mutex<Wire>>);

    impl FakeChannel {
        pub fn take(&self) -> Vec<Sent> {
            std::mem::take(&mut self.0.lock().unwrap().sent)
        }

        /// Text frames sent since the last call, parsed.
        pub fn texts(&self) -> Vec<serde_json::Value> {
            self.take()
                .into_iter()
                .filter_map(|s| match s {
                    Sent::Text(t) => serde_json::from_str(&t).ok(),
                    Sent::Binary(_) => None,
                })
                .collect()
        }

        pub fn closed(&self) -> bool {
            self.0.lock().unwrap().closed
        }

        pub fn set_stuck(&self, stuck: bool) {
            self.0.lock().unwrap().stuck = stuck;
        }
    }

    impl BundleChannel for FakeChannel {
        fn is_open(&self) -> bool {
            !self.closed()
        }
        fn writable(&self) -> bool {
            !self.0.lock().unwrap().stuck
        }
        fn send_text(&mut self, text: &str) -> std::io::Result<()> {
            self.0.lock().unwrap().sent.push(Sent::Text(text.into()));
            Ok(())
        }
        fn send_binary(&mut self, frame: &[u8]) -> std::io::Result<()> {
            self.0.lock().unwrap().sent.push(Sent::Binary(frame.to_vec()));
            Ok(())
        }
        fn close(&mut self) {
            self.0.lock().unwrap().closed = true;
        }
    }
}
