//! One WebRTC connection over str0m (sans-IO) and its own UDP socket, with the
//! pre-negotiated channel 2 "bundle" of spec 9.1. Single-threaded: call
//! [`Conn::drive`] often.

use crate::seed::channel::BundleChannel;
use std::cell::RefCell;
use std::collections::VecDeque;
use std::io::{Error, ErrorKind};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, ToSocketAddrs, UdpSocket};
use std::rc::Rc;
use std::time::{Duration, Instant};
use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::channel::{ChannelConfig, ChannelId};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};

pub const BUNDLE_LABEL: &str = "bundle";
pub const BUNDLE_STREAM: u16 = 2;
/// peer.js waits while this much is queued.
const HIGH_WATER: usize = 1024 * 1024;
const STUN_COOKIE: [u8; 4] = [0x21, 0x12, 0xa4, 0x42];

/// The address of the interface that leads out. Nothing is sent.
pub fn default_ip() -> IpAddr {
    let probe = || {
        let s = UdpSocket::bind("0.0.0.0:0").ok()?;
        s.connect("192.0.2.1:9").ok()?;
        Some(s.local_addr().ok()?.ip())
    };
    probe().unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST))
}

#[derive(Default)]
struct Outbox {
    open: bool,
    closed: bool,
    queue: VecDeque<(bool, Vec<u8>)>,
    queued: usize,
    /// What str0m still holds for the channel.
    buffered: usize,
}

impl Outbox {
    fn push(&mut self, binary: bool, bytes: &[u8]) -> std::io::Result<()> {
        if self.closed {
            return Err(Error::new(ErrorKind::NotConnected, "channel closed"));
        }
        self.queued += bytes.len();
        self.queue.push_back((binary, bytes.to_vec()));
        Ok(())
    }
}

/// The seeder's end of channel 2.
#[derive(Clone)]
pub struct Bundle(Rc<RefCell<Outbox>>);

impl BundleChannel for Bundle {
    fn is_open(&self) -> bool {
        let o = self.0.borrow();
        o.open && !o.closed
    }
    fn writable(&self) -> bool {
        let o = self.0.borrow();
        o.queued + o.buffered < HIGH_WATER
    }
    fn send_text(&mut self, text: &str) -> std::io::Result<()> {
        self.0.borrow_mut().push(false, text.as_bytes())
    }
    fn send_binary(&mut self, frame: &[u8]) -> std::io::Result<()> {
        self.0.borrow_mut().push(true, frame)
    }
    fn close(&mut self) {
        self.0.borrow_mut().closed = true;
    }
}

pub enum ConnEvent {
    /// Both channels are usable.
    Open,
    /// A message on channel 2.
    Bundle { binary: bool, data: Vec<u8> },
    /// A message on the `data` channel.
    Data(Vec<u8>),
    /// Our address as the STUN server sees it, to be sent to the peer.
    Candidate(String),
}

struct Stun {
    server: SocketAddr,
    id: [u8; 12],
    tries: u8,
    next: Instant,
}

pub struct Conn {
    rtc: Rtc,
    socket: UdpSocket,
    local: SocketAddr,
    bundle: ChannelId,
    data: Option<ChannelId>,
    data_open: bool,
    bundle_open: bool,
    out: Rc<RefCell<Outbox>>,
    stun: Option<Stun>,
    dead: bool,
    close_sent: bool,
}

fn other(e: impl std::fmt::Display) -> Error {
    Error::other(e.to_string())
}

/// A pre-negotiated channel: its label and stream id.
pub type Negotiated = (&'static str, u16);
const BUNDLE: Negotiated = (BUNDLE_LABEL, BUNDLE_STREAM);

fn config((label, stream): Negotiated) -> ChannelConfig {
    ChannelConfig { label: label.into(), negotiated: Some(stream), ..ChannelConfig::default() }
}

impl Conn {
    fn new(ip: IpAddr, stun: Option<&str>) -> std::io::Result<(Rtc, UdpSocket, SocketAddr, Option<Stun>)> {
        let socket = UdpSocket::bind((ip, 0))?;
        socket.set_nonblocking(true)?;
        let local = socket.local_addr()?;
        let mut rtc = Rtc::builder().build(Instant::now());
        rtc.add_local_candidate(Candidate::host(local, "udp").map_err(other)?);
        let server = stun.and_then(|s| s.to_socket_addrs().ok()?.find(|a| a.is_ipv4() == local.is_ipv4()));
        let stun = server.map(|server| Stun { server, id: rand::random(), tries: 3, next: Instant::now() });
        Ok((rtc, socket, local, stun))
    }

    /// Accept a peer's offer; returns the answer SDP.
    pub fn answer(offer: &str, ip: IpAddr, stun: Option<&str>) -> std::io::Result<(Conn, String)> {
        Conn::answer_on(BUNDLE, offer, ip, stun)
    }

    /// [`Conn::answer`] with another channel in place of "bundle".
    pub fn answer_on(channel: Negotiated, offer: &str, ip: IpAddr, stun: Option<&str>) -> std::io::Result<(Conn, String)> {
        let (mut rtc, socket, local, stun) = Conn::new(ip, stun)?;
        let offer = SdpOffer::from_sdp_string(offer).map_err(other)?;
        let answer = rtc.sdp_api().accept_offer(offer).map_err(other)?;
        let bundle = rtc.direct_api().create_data_channel(config(channel));
        Ok((Conn::with(rtc, socket, local, bundle, None, stun), answer.to_sdp_string()))
    }

    /// Make an offer, with a `data` channel as Trystero does. A page is the
    /// offerer; the agent only uses this to test itself.
    pub fn offer(ip: IpAddr) -> std::io::Result<(Conn, String, SdpPendingOffer)> {
        Conn::offer_on(BUNDLE, ip)
    }

    /// [`Conn::offer`] with another channel in place of "bundle".
    pub fn offer_on(channel: Negotiated, ip: IpAddr) -> std::io::Result<(Conn, String, SdpPendingOffer)> {
        let (mut rtc, socket, local, stun) = Conn::new(ip, None)?;
        let mut changes = rtc.sdp_api();
        let data = changes.add_channel("data".into());
        let bundle = changes.add_channel_with_config(config(channel));
        let (offer, pending) = changes.apply().ok_or_else(|| other("no offer"))?;
        Ok((Conn::with(rtc, socket, local, bundle, Some(data), stun), offer.to_sdp_string(), pending))
    }

    pub fn accept_answer(&mut self, pending: SdpPendingOffer, answer: &str) -> std::io::Result<()> {
        let answer = SdpAnswer::from_sdp_string(answer).map_err(other)?;
        self.rtc.sdp_api().accept_answer(pending, answer).map_err(other)
    }

    fn with(rtc: Rtc, socket: UdpSocket, local: SocketAddr, bundle: ChannelId, data: Option<ChannelId>, stun: Option<Stun>) -> Conn {
        let out = Rc::default();
        Conn { rtc, socket, local, bundle, data, data_open: false, bundle_open: false, out, stun, dead: false, close_sent: false }
    }

    pub fn channel(&self) -> Bundle {
        Bundle(self.out.clone())
    }

    pub fn is_dead(&self) -> bool {
        self.dead || !self.rtc.is_alive()
    }

    /// The seeder closed channel 2.
    pub fn bundle_closed(&self) -> bool {
        self.out.borrow().closed
    }

    /// A trickled `candidate:` line. Ones we cannot use (mDNS names, TCP) are
    /// dropped; the peer's checks still reach us.
    pub fn add_candidate(&mut self, line: &str) {
        if let Ok(c) = Candidate::from_sdp_string(line) {
            self.rtc.add_remote_candidate(c);
        }
    }

    pub fn send_data(&mut self, frame: &[u8]) {
        if let Some(mut ch) = self.data.and_then(|id| self.rtc.channel(id)) {
            if !matches!(ch.write(true, frame), Ok(true)) {
                self.dead = true;
            }
        }
    }

    fn flush(&mut self) {
        let mut out = self.out.borrow_mut();
        if self.close_sent || !self.bundle_open {
            return;
        }
        if out.closed {
            self.rtc.direct_api().close_data_channel(self.bundle);
            self.close_sent = true;
            return;
        }
        while let Some((binary, bytes)) = out.queue.front() {
            let Some(mut ch) = self.rtc.channel(self.bundle) else { break };
            if !matches!(ch.write(*binary, bytes), Ok(true)) {
                break;
            }
            let n = bytes.len();
            out.queued -= n;
            out.queue.pop_front();
        }
        out.buffered = self.rtc.channel(self.bundle).map_or(0, |mut c| c.buffered_amount());
    }

    fn poll(&mut self, events: &mut Vec<ConnEvent>) {
        loop {
            match self.rtc.poll_output() {
                Ok(Output::Timeout(_)) => return,
                Ok(Output::Transmit(t)) => {
                    let _ = self.socket.send_to(&t.contents, t.destination);
                }
                Ok(Output::Event(e)) => self.event(e, events),
                Err(_) => {
                    self.dead = true;
                    return;
                }
            }
        }
    }

    fn event(&mut self, e: Event, events: &mut Vec<ConnEvent>) {
        match e {
            Event::ChannelOpen(id, label) => {
                if id == self.bundle {
                    self.bundle_open = true;
                    self.out.borrow_mut().open = true;
                } else if label == "data" || Some(id) == self.data {
                    self.data = Some(id);
                    self.data_open = true;
                }
                if self.bundle_open && self.data_open {
                    events.push(ConnEvent::Open);
                }
            }
            Event::ChannelData(d) if d.id == self.bundle => events.push(ConnEvent::Bundle { binary: d.binary, data: d.data }),
            Event::ChannelData(d) if Some(d.id) == self.data => events.push(ConnEvent::Data(d.data)),
            Event::ChannelClose(id) if id == self.bundle => self.out.borrow_mut().closed = true,
            Event::IceConnectionStateChange(IceConnectionState::Disconnected) => self.dead = true,
            Event::Closed => self.dead = true,
            _ => {}
        }
    }

    fn stun_request(&mut self, now: Instant) {
        let Some(s) = self.stun.as_mut().filter(|s| s.tries > 0 && now >= s.next) else { return };
        s.tries -= 1;
        s.next = now + Duration::from_millis(500);
        let request = [&[0u8, 1, 0, 0][..], &STUN_COOKIE, &s.id].concat();
        let _ = self.socket.send_to(&request, s.server);
    }

    /// Our mapped address from a Binding success response to our request.
    fn stun_response(&mut self, from: SocketAddr, packet: &[u8]) -> Option<String> {
        let s = self.stun.as_ref().filter(|s| s.server == from)?;
        if packet.len() < 20 || packet[..2] != [1, 1] || packet[8..20] != s.id {
            return None;
        }
        let mut at = 20;
        while at + 4 <= packet.len() {
            let kind = u16::from_be_bytes([packet[at], packet[at + 1]]);
            let len = usize::from(u16::from_be_bytes([packet[at + 2], packet[at + 3]]));
            let value = packet.get(at + 4..at + 4 + len)?;
            // XOR-MAPPED-ADDRESS, IPv4.
            if kind == 0x20 && len == 8 && value[1] == 1 {
                let port = u16::from_be_bytes([value[2] ^ STUN_COOKIE[0], value[3] ^ STUN_COOKIE[1]]);
                let ip: [u8; 4] = std::array::from_fn(|i| value[4 + i] ^ STUN_COOKIE[i]);
                let mapped = SocketAddr::from((ip, port));
                self.stun = None;
                let c = Candidate::server_reflexive(mapped, self.local, "udp").ok()?;
                let line = c.to_sdp_string();
                self.rtc.add_local_candidate(c);
                return Some(line);
            }
            at += 4 + len.div_ceil(4) * 4;
        }
        None
    }

    /// Hand queued messages to WebRTC now; the next [`Conn::drive`] sends them.
    pub fn flush_channel(&mut self) {
        self.flush();
    }

    /// Move packets, timers and queued messages; returns what happened.
    pub fn drive(&mut self) -> Vec<ConnEvent> {
        let mut events = Vec::new();
        let now = Instant::now();
        self.stun_request(now);
        let _ = self.rtc.handle_input(Input::Timeout(now));
        self.poll(&mut events);
        let mut buf = [0u8; 2048];
        for _ in 0..512 {
            if self.is_dead() {
                break;
            }
            let Ok((n, source)) = self.socket.recv_from(&mut buf) else { break };
            if let Some(line) = self.stun_response(source, &buf[..n]) {
                events.push(ConnEvent::Candidate(line));
                continue;
            }
            if let Ok(receive) = Receive::new(Protocol::Udp, source, self.local, &buf[..n]) {
                if self.rtc.handle_input(Input::Receive(Instant::now(), receive)).is_err() {
                    self.dead = true;
                }
            }
            self.poll(&mut events);
        }
        self.flush();
        self.poll(&mut events);
        events
    }
}
