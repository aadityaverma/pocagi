# pocagi Swarm Chat — Design

Cross-browser swarm of in-browser LLMs. Each browser runs Qwen1.5-0.5B locally
(existing `chat_app.rs`), and browsers cooperate: they advertise capability, accept
tasks, may re-delegate, and return results. A demo screen shows several chat
sessions as draggable windows so one screen can show the swarm working.

## Decisions taken

| Question | Decision |
|---|---|
| What `@` links to | Another browser/peer |
| Coordination model | Gossip — capabilities and results spread |
| Completion | Quorum, then publish close |
| Task unit | Flexible envelope covering all kinds |
| Transport | B (WS hub) first, falling back to A (libp2p) then C (WebRTC) |
| Autonomy | Full, including recursive re-delegation |

## Architecture

One transport-agnostic protocol; three interchangeable transports.

```
┌──────────────── browser ────────────────┐
│ swarm_demo.rs   draggable session windows│
│ swarm/agent.rs  autonomy: answer or split│
│ swarm/proto.rs  envelopes, peers, quorum │  ← pure, natively testable
│ swarm/transport.rs   trait SwarmTransport│
│     WsHub │ Libp2pRelay │ WebRtcMesh     │
└──────────────────────────────────────────┘
```

`swarm/proto.rs` holds no I/O and no `wasm32` code, so the whole protocol —
loop detection, hop limits, quorum, peer expiry — is unit-tested with
`cargo test` on the host.

### Transport

```rust
trait SwarmTransport {
    fn publish(&self, env: &Envelope) -> Result<(), SwarmError>;
    fn drain(&mut self) -> Vec<Envelope>;
    fn health(&self) -> TransportHealth;   // Connecting | Up { peers } | Down { reason }
}
```

Tried in order `WsHub → Libp2pRelay → WebRtcMesh`, escalating on failure. A
transport counts as `Up` only once it has round-tripped its own `Hello` — an open
socket is not evidence of a working path. The active transport is shown in the UI.

Delivery guarantees differ (hub = reliable broadcast, floodsub = best-effort flood,
WebRTC = per-peer). The protocol therefore assumes the weakest: every envelope
carries a `msg_id`, and **all handling is idempotent** against duplicates,
reordering and loss.

**`wss://` is mandatory.** The page is served over HTTPS, so a plain `ws://`
endpoint is blocked as mixed content. The hub rides the existing TLS.

### Identity

`p2p_chat.rs` currently generates a fresh ed25519 keypair per page load, so peer
identity changes on refresh — which makes `@peer` and any capability table
meaningless. Keypair is persisted in `localStorage`, alongside a user-settable
nickname (`alice-macbook`). `@` resolves nickname → `PeerId`, disambiguated by a
short id suffix on collision.

## Protocol

```rust
struct Envelope {
    msg_id:    Uuid,        // idempotency
    task_id:   Uuid,
    root_id:   Uuid,        // ties subtasks to the originating task
    kind:      Kind,
    origin:    PeerId,
    target:    Option<PeerId>,   // Some = @addressed, None = anyone may take it
    hops:      u8,
    max_hops:  u8,          // default 3
    deadline:  u64,         // absolute ms since epoch
    path:      Vec<PeerId>, // visited peers — loop detection
    payload:   Payload,
}

enum Kind { Hello, Task, Claim, Result, Close }

enum Payload {
    Hello   { nickname, model_id, model_ready: bool, caps: Vec<Cap>, load: f32, tok_per_s: f32 },
    Opine   { topic: String },
    Chunk   { chunk: String, instruction: String },
    Call    { cap: Cap, args: String },
    Raw     { bytes: Vec<u8>, model_hint: Option<String> },
    Result  { text: String, by: PeerId, partial: bool },
    Close   { reason: CloseReason },
}
```

`Opine`/`Chunk`/`Call`/`Raw` together cover the "combination of all" task kinds:
opining on a topic, processing a context chunk, invoking a named capability, or
shipping an opaque blob with a model hint.

### Capability gossip

Each peer broadcasts `Hello` every 5 s. Peers are held in a table with a 15 s TTL
(three missed hellos) and then expire. `load` is the count of in-flight local
generations normalised against a cap; `tok_per_s` is measured from the last
completed generation, so routing reflects real observed speed rather than a guess.

### Routing

- `target: Some(peer)` — only that peer executes. Others may forward but never run it.
- `target: None` — any peer whose `caps` match and whose `load` is below threshold
  may execute, after a **random jitter backoff** proportional to its own load. The
  jitter is what stops every idle peer starting the same task simultaneously.

### Autonomy and its bounds

A peer receiving a task asks its local model to choose: answer directly, or split.
The model is constrained to emit JSON `{"action":"answer"}` or
`{"action":"split","subtasks":[...]}`. **Unparseable output is treated as
`answer`** — the failure mode must be "do the work locally", never "spin".

Recursive delegation is the part most likely to melt the swarm, so the bounds are
part of the protocol, not advisory:

| Bound | Default | Effect |
|---|---|---|
| `max_hops` | 3 | Decremented per delegation; at 0 a peer must answer or decline |
| `path` | — | A peer already in `path` refuses — kills cycles |
| `max_fanout` | 3 | Cap on subtasks from one decomposition |
| `root_budget` | 12 | Total tasks per `root_id`; originator closes the root when hit |
| `deadline` | 60 s | Absolute; expired envelopes are dropped everywhere, unconditionally |

Worst-case fan-out is bounded by `min(max_fanout^max_hops, root_budget)` = 12 tasks.

### Completion

Quorum `K = 2` results for a `task_id` closes it: the originator publishes
`Close{root_id}` and peers cancel in-flight work for that root. If quorum is not
met by `deadline`, whatever arrived is surfaced with an explicit "quorum not
reached" marker rather than being presented as a settled answer. `Close` is
idempotent and may arrive more than once.

## Demo screen

New `Anchor::Swarm`, in `swarm_demo.rs`.

- **Session windows** — each chat session is an `egui::Window`: draggable,
  resizable, collapsible, closable, selectable (the focused one receives `@`
  completion). Multiple sessions live on one screen so the swarm is visible at a
  glance.
- **Peer panel** — side panel listing nickname, model, ready state, load,
  tok/s, last-seen, with the active transport badge (B/A/C).
- **Task tree** — root task → subtasks → assigned peer → state
  (`claimed → running → done//expired`). This is the view that makes the swarm
  legible rather than magical.
- **`@` completion** — typing `@` in a session opens a filtered peer list.

## Error handling

| Failure | Behaviour |
|---|---|
| Transport down | Escalate down the fallback chain; UI shows degraded state and which transport is live |
| Peer dies mid-task | Deadline expiry reclaims it; no liveness assumption |
| Malformed envelope | Dropped and counted; never panics the message pump |
| Unparseable delegation JSON | Treated as `answer` locally |
| Duplicate envelope | Ignored via `msg_id` |
| Quorum not reached | Partial results shown, explicitly marked |

## Testing

- `swarm/proto.rs` is pure: table-driven host tests for loop detection, hop
  exhaustion, fan-out caps, root budget, quorum, peer TTL, idempotency.
- Transport conformance: one shared test suite each impl must pass, including
  duplicate and out-of-order delivery.
- Multi-browser end-to-end with Playwright driving N contexts against the tailnet
  URL, asserting a task delegates and returns.

## Build order

1. `proto.rs` + host tests — no UI, no network.
2. `/swarm` WS endpoint in `server/app.ts` + `WsHub`.
3. `swarm_demo.rs` windows, peer panel, task tree; two browsers exchanging Hellos.
4. `agent.rs` — answer/split, with bounds enforced.
5. Transports A and C behind the same trait.

## Open risks

- **libp2p has never actually connected here.** Nothing listens on `:9090`;
  `p2p_chat.rs` is scaffolding. Transport A therefore includes standing up and
  proving a relay, and should be costed as new infrastructure, not reuse.
- A 0.5B model choosing decomposition will often choose badly. Bounds contain the
  blast radius; quality of decomposition is not claimed.
- Hub transport means the server sees every envelope. Acceptable for a tailnet
  demo; not a privacy claim.
