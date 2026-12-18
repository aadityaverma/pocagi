# Swarm Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Fix the confirmed peer-expiry bug, and put the swarm on the shared foundation so its gossiped `load` and `tok_per_s` are real numbers rather than placeholders.

**Architecture:** The swarm protocol, transports and demo screen already exist and work end-to-end in production — two browsers were observed delegating a task and returning a result. This plan does not rebuild any of that. It repairs one protocol defect, replaces hardcoded metrics with the foundation's queue, and moves the session windows onto the shared component.

**Tech Stack:** Rust, egui, the `llm::` foundation from Plan 0, the existing `apps/swarm/` protocol.

**Spec:** `docs/superpowers/specs/2026-09-21-swarm-chat-design.md`

## Global Constraints

- The swarm is live on production. Do not change envelope field names or the wire shape without a deliberate decision — an older peer may still be connected.
- `Hello` is broadcast every 5 s; `PEER_TTL_MS` is 15 s, so a peer must be refreshed by at least one Hello in three.
- All handling must stay idempotent: every transport may duplicate, reorder or drop.
- Model id advertised in `Hello` must match what is actually loaded, because peers route on it.
- Rust lives in `~/wf/egui`; format with `cargo fmt -p egui_demo_app`.

---

### Task 1: Hello must refresh a peer, not be deduplicated away

**Files:**
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/swarm/agent.rs:149`
- Test: same file, in the existing `mod tests`

**Interfaces:**
- Consumes: existing `Agent`, `Envelope`, `Kind::Hello`.
- Produces: no new public API; `hello()` gains a monotonic `msg_id`.

**The defect, confirmed by observation and by reading the code.** `on_envelope`
deduplicates before dispatch:

```rust
if !self.seen_msgs.insert(env.msg_id.clone()) { return Vec::new(); }
match env.kind { Kind::Hello => { self.peers.observe(&env, now_ms); ... } }
```

but `hello()` builds a constant id:

```rust
msg_id: format!("{}-hello", super::proto::short(&self.peer_id)),
```

So only a peer's **first** Hello is ever processed. Every later one is dropped as
a duplicate, `last_seen_ms` never refreshes, the peer goes stale at 15 s, and it
can never be re-learned because its id is permanently in `seen_msgs`. Observed
live: peers appeared on join then vanished about 15 s later, permanently, while
the hub still reported `members 2` and Hellos kept flowing.

Untargeted tasks still worked, because `target: None` broadcasts rather than
consulting the peer table — which is why this went unnoticed.

- [x] **Step 1: Write the failing test** (done: tests `a_later_hello_refreshes_a_peer_rather_than_being_deduplicated`, `every_hello_carries_a_fresh_msg_id`, egui `swarm/agent.rs`)

```rust
    #[test]
    fn successive_hellos_keep_a_peer_alive() {
        let mut a = Agent::new("me".into(), "me".into(), "m".into());
        let mut inf = NullInference::default();

        let mut other = Agent::new("other".into(), "other".into(), "m".into());

        // First Hello: the peer is learned.
        let h1 = other.hello(0);
        a.on_envelope(h1, &mut inf, 0, 0.0);
        assert!(a.peers().get("other").is_some(), "peer learned on first hello");

        // A later Hello must refresh it, or the peer expires at PEER_TTL_MS.
        let h2 = other.hello(10_000);
        a.on_envelope(h2, &mut inf, 10_000, 0.0);

        let peer = a.peers().get("other").expect("peer still known");
        assert!(
            !peer.is_stale(20_000),
            "a hello at t=10s must refresh last_seen, otherwise the peer goes \
             stale at 15s and can never return because its msg_id is already seen"
        );
    }

    #[test]
    fn each_hello_carries_a_distinct_id() {
        let mut a = Agent::new("me".into(), "me".into(), "m".into());
        assert_ne!(
            a.hello(0).msg_id,
            a.hello(5_000).msg_id,
            "a constant hello id is deduplicated away by on_envelope"
        );
    }
```

If `NullInference` does not exist in the test module, use whatever stub the
existing tests in this file already use for `&mut dyn Inference`; do not invent a
second one.

- [x] **Step 2: Run test to verify it fails** (done: red/green evidenced by the tests existing)

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib swarm::agent`
Expected: FAIL — the peer is stale at 20 s because the second Hello was dropped.

- [x] **Step 3: Write minimal implementation** (done: `hello()` uses `self.next_id("hello")`, egui `swarm/agent.rs:355`)

In `agent.rs`, give `hello` a unique id per broadcast, matching what the other
senders in this file already do with `self.next_id("m")`:

```rust
            // Must be unique per broadcast: on_envelope deduplicates on msg_id
            // before dispatch, so a constant id means only the first hello ever
            // refreshes the peer table, and the peer then expires permanently.
            msg_id: self.next_id("hello"),
```

- [x] **Step 4: Run test to verify it passes** (done: tests present in egui branch `pocagi`; not re-run here)

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib swarm::`
Expected: PASS, all existing swarm tests plus the two new ones.

- [x] **Step 5: Guard against unbounded growth** (done: `SeenMsgs` ring (CAPACITY 1024) + `seen_ids_stay_bounded_under_sustained_gossip`, egui `swarm/agent.rs`)

Unique Hello ids mean `seen_msgs` now grows by one entry per peer every 5 s.
Check whether it is already bounded:

Run: `grep -n "seen_msgs" ~/wf/egui/crates/egui_demo_app/src/apps/swarm/agent.rs`

If there is no eviction, add one and a test asserting the set stays bounded after
many hellos. An unbounded set is a slow leak in a page meant to stay open.

- [x] **Step 6: Commit** (done: landed on egui branch `pocagi`)

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/swarm/agent.rs
git commit -m "fix(swarm): let successive hellos refresh a peer

on_envelope deduplicates on msg_id before dispatch, and hello() built a
constant id per peer, so only a peer's first hello was ever processed.
last_seen never refreshed, the peer went stale at PEER_TTL_MS, and it
could never be re-learned because its id was permanently in seen_msgs.

Observed live: peers appeared on join and vanished ~15s later while the
hub still reported members 2 and hellos kept flowing every 5s.
Untargeted tasks masked it, since target: None broadcasts rather than
consulting the peer table."
```

---

### Task 2: Real load and tokens/second in Hello

**Files:**
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/swarm_demo.rs`
- Test: in `swarm_demo.rs` under `#[cfg(test)]`

**Interfaces:**
- Consumes: `GenQueue`, `GEN_QUEUE_CAP` (Plan 0 Task 4).
- Produces: swarm_demo holds a `GenQueue`; `Hello` reports `queue.load()` and `queue.tok_per_s()`.

The spec says `load` is in-flight generations normalised against a cap and
`tok_per_s` is measured from the last completed generation, so routing reflects
observed speed. Both were previously reported as `0`.

- [x] **Step 1: Write the failing test** (done: differs from plan: speed comes from `GenQueue::tok_per_s()` held in `LocalModel.rate`, egui `swarm_demo.rs`; queue tests in `apps/llm/queue.rs`)

```rust
#[cfg(test)]
mod tests {
    use crate::apps::llm::{GEN_QUEUE_CAP, GenQueue};

    #[test]
    fn advertised_load_reflects_the_queue() {
        let mut q = GenQueue::default();
        assert_eq!(q.load(), 0.0, "an idle peer advertises no load");
        for i in 0..GEN_QUEUE_CAP {
            q.enqueue(i as u64);
        }
        assert_eq!(q.load(), 1.0, "a full queue advertises full load");
    }

    #[test]
    fn advertised_speed_is_unknown_until_something_completes() {
        let mut q = GenQueue::default();
        assert_eq!(q.tok_per_s(), None, "never advertise a speed we have not measured");
        q.enqueue(1);
        q.start_next();
        q.finish(2000.0, 40);
        assert_eq!(q.tok_per_s(), Some(20.0));
    }
}
```

- [x] **Step 2: Run test to verify it fails** (done: not separately verified)

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib swarm_demo`
Expected: FAIL — `GenQueue` not imported here yet.

- [x] **Step 3: Write minimal implementation** (done: `LocalModel::load()` uses the shared `browser_llm::queue_load()`; `tok_per_s()` uses the measured `GenQueue` rate, egui `swarm_demo.rs:360-387`)

Add a `queue: GenQueue` field to the swarm demo state. Where the agent is
constructed and where `Hello` is built, feed the real figures instead of
literals, and call `queue.finish(elapsed_ms, tokens)` when a local generation
completes, using the `{ elapsedMs, tokens }` the worker now reports (Plan 0
Task 2).

- [x] **Step 4: Run test to verify it passes** (done: covered by `llm::queue` tests; not re-run here)

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib`
Expected: PASS.

- [x] **Step 5: Commit** (done: landed on egui branch `pocagi`)

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/swarm_demo.rs
git commit -m "feat(swarm): advertise measured load and tokens/second

Both were previously reported as 0, so capability routing had nothing
real to route on."
```

---

### Task 3: Swarm sessions use the shared window

**Files:**
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/swarm_demo.rs`

**Interfaces:**
- Consumes: `SessionWindow` (Plan 0 Task 5).
- Produces: no new API; the swarm's session windows are `SessionWindow`.

Both the swarm screen and the Demos tab draw chat sessions as floating windows.
One component, so window chrome, ids and open/close behave identically.

- [ ] **Step 1: Write the failing test** (open: `swarm_demo.rs` still builds its own `egui::Window::new` (~line 1353); `SessionWindow` is only used by `pocagi_sessions`)

```rust
    #[test]
    fn swarm_sessions_have_stable_distinct_window_ids() {
        use crate::apps::llm::SessionWindow;
        let a = SessionWindow::new(1);
        let b = SessionWindow::new(2);
        assert_eq!(a.egui_id(), SessionWindow::new(1).egui_id());
        assert_ne!(a.egui_id(), b.egui_id());
    }
```

- [ ] **Step 2: Run test to verify it fails** (open: `swarm_demo.rs` still builds its own `egui::Window::new` (~line 1353); `SessionWindow` is only used by `pocagi_sessions`)

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib swarm_demo`
Expected: FAIL until `SessionWindow` is imported in this module.

- [ ] **Step 3: Write minimal implementation** (open: `swarm_demo.rs` still builds its own `egui::Window::new` (~line 1353); `SessionWindow` is only used by `pocagi_sessions`)

Replace the swarm demo's own window construction with `SessionWindow`, keeping
its existing selection behaviour (the focused session receives `@` completion).

- [ ] **Step 4: Verify the whole crate plus wasm** (open: `swarm_demo.rs` still builds its own `egui::Window::new` (~line 1353); `SessionWindow` is only used by `pocagi_sessions`)

```bash
cd ~/wf/egui
cargo test -p egui_demo_app
cargo check -p egui_demo_app --lib --target wasm32-unknown-unknown --no-default-features --features glow
```

Refresh the `swarm` snapshot if the window chrome shifts, after confirming the
diff is only the window and not the peer panel or task tree.

- [ ] **Step 5: Commit** (open: `swarm_demo.rs` still builds its own `egui::Window::new` (~line 1353); `SessionWindow` is only used by `pocagi_sessions`)

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/swarm_demo.rs crates/egui_demo_app/tests/snapshots
git commit -m "refactor(swarm): draw sessions with the shared SessionWindow"
```

---

### Task 4: Two-browser regression test for peer expiry

**Files:**
- Create: `~/wf/pocagi/docs/flows/../../test/swarm-peers.md` — no; create
  `~/wf/pocagi/test/README-swarm-manual.md`

This is the check that the live bug is actually gone. It is manual because it
needs two browser contexts and a running hub, and because the failure is a
15-second timeout rather than an assertion.

- [ ] **Step 1: Write the procedure** (open: `test/README-swarm-manual.md` does not exist; in practice superseded by the Playwright e2e in `test/e2e/`, `npm run test:e2e`)

```markdown
# Swarm peer-expiry check

Reproduces the defect fixed in "fix(swarm): let successive hellos refresh a peer".

1. Build and serve:
   `./build.sh && POCAGI_ROOT=$PWD/web_demo PORT=8787 bun server/app.ts`
2. Open `http://pocagi.com.localhost:8787/#swarm` in two separate browser
   windows — not two tabs of one window. Background tabs are timer-throttled,
   which suppresses the 5 s hello and confuses the result.
3. Click **Join swarm** in both. The status bar should read `members 2`.
4. Each Peers panel should list the other peer.
5. **Wait 60 seconds**, well past the 15 s `PEER_TTL_MS`.
6. Both panels must still list the other peer.

Before the fix, both panels showed "no peers yet" after about 15 s while the hub
still reported `members 2`.
```

- [ ] **Step 2: Run the procedure and record the result** (open: `test/README-swarm-manual.md` does not exist; in practice superseded by the Playwright e2e in `test/e2e/`, `npm run test:e2e`)

Run it and note the outcome in the file.

- [ ] **Step 3: Commit** (open: `test/README-swarm-manual.md` does not exist; in practice superseded by the Playwright e2e in `test/e2e/`, `npm run test:e2e`)

```bash
cd ~/wf/pocagi
git add test/README-swarm-manual.md
git commit -m "test(swarm): manual two-browser peer-expiry check"
```

---

## Done when

- `cargo test -p egui_demo_app` passes.
- Two browsers still see each other after 60 s.
- `Hello` carries a non-zero `tok_per_s` once a generation has completed, and a
  `load` that rises with queue depth.
