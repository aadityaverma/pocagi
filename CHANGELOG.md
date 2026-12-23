# Pocagi Changelog

## [Unreleased] - 2026-12-23 (private spreadsheet analyst: share, apps, teams, paid lane)
### Added
- **Landing page** replaces the demo gallery (demos move to a menu). Three sample workbooks (GST invoice register, budget, loan EMI) open in one click; the privacy meter in the corner counts every byte that leaves the device by kind (files, model, peers).
- **Formula audit**: finds hard-coded numbers inside formula ranges, totals that stop short of their data, mixed units and broken references, with the cells highlighted. The GST sample has two planted faults to show it.
- **Share an analysis**: a signed, encrypted `pocagi.share/v1` copy of an answer (aggregates only, under the same privacy gate peers use), as a link to an encrypted server copy (the key stays in the `#fragment`), a peer-to-peer link (fetched only when you click "Fetch from peers") or a standalone HTML file with a strict CSP. Tampered copies show an error.
- **Make an app from a sheet**: pick inputs and outputs and export a self-contained HTML calculator. *Live* recalculates offline with a small built-in evaluator (~24 KB for the loan sample); *Snapshot* ships a precomputed grid. Every typed-in value the file would reveal must be approved one by one.
- **Formula widgets**: generated UI can show a `stat` computed by a whitelisted formula (16 functions), evaluated in JS and Rust with shared fixtures.
- **Team rooms**: a private room from an invite link whose secret lives only in the `#fragment` (132-bit secrets) and is mixed into sealing. A browser without WebGPU can borrow a team member's GPU; the borrowed turn carries only the chat text and goes only to the lender you chose (document context only if you tick a box for that turn).
- **Benchmarking circles**: 5+ members learn the average of a column without anyone seeing anyone else's value (pairwise masks over signed, sealed frames). Every member computes the result itself and a mismatch marks it disputed; repeat rounds with a slightly changed membership are refused so nobody can be singled out by subtraction.
- **Paid Priority lane (mock credits only, no money)**: vouchers, signed receipts and escrowed holds between peers, a local reputation score per provider (validator results, speed, spot checks) and failover to the free swarm. Shown only with `paid=1`; credits are a per-browser mock.
- **Model picker**: tiers (fast / balanced / best) with sizes, a one-tap upgrade chip, and switching models without a reload.
- **Installable app (PWA)**: manifest, icons and an offline service worker with a kill switch.
- **Calculation fallback** for word problems the model gets wrong (off by default; evaluated on 58 problems + 26 negatives, deterministic only).
- **Delete a published link.** The Share dialog has "Delete from server" (with a confirm step) next to a new encrypted link, and a "Your links on pocagi.com" list of every copy this browser published and can still delete. The delete tokens stay in this browser (localStorage) and are never shown; a copy the server no longer has (expired) is simply forgotten. Opening a share always asks the server (never the browser's HTTP cache), so a deleted link stops opening at once, even in a browser that just viewed it.

### Fixed
- LLM Chat no longer sticks on the last progress line ("done") with Send disabled when a model fails to load: every load failure (worker error, worker crash, a load replaced by a newer one, unload) now rejects the load, so the chat shows the reason and "Load model" works again. The next load always starts on a fresh worker. Found by the pocagi chat-fix session; tested with a real failing load in Chrome (`webllm_init.spec.cjs`).
- The peer-to-peer model transfer now works (peers first, Helia capped at 8 s, ordered chunks); its browser test passes.
- Sample workbooks store real computed values instead of `#ERROR!`.
- **Paid lane: a Priority seller that split the task into sub-tasks was never paid** (the assembled answer went out without streaming on the paid channel, so the buyer signed no receipt). The assembled answer now streams through the receipt window before the Result.
- `build.sh` with a custom `OUT_DIR` left the bridge scripts out.
- Two bridges imported functions with the same Rust name (`preview`, `call`); wasm-bindgen merged them, so the share dialog called the documents bridge and the wallet called the circles bridge. Renamed, with a test that refuses such clashes.

### Security
- Review of everything that leaves the device (`specs/W4-security-review.md` in the planning notes): 0 critical, 2 high, 7 medium, 6 low, all fixed:
  - circles: churn/cooldown keyed by what is measured (not the question id), no single combiner, aborted rounds no longer lock everyone out, replayed `open` frames and request floods refused, per-day routing tags and 4 KiB padding;
  - borrowed GPU turns no longer send document answers or attachments, and no longer go to the whole room;
  - share redaction rebuilt from structured parts and checked against the original values (sheet names with spaces, any number format); Snapshot exports need the same approval as Live; multi-query shares can't difference out a row; the standalone viewer says "Signature not checked" when it can't verify;
  - mock credits are conserved (renewals capped at the hold, earnings idempotent and capped);
  - the privacy meter now counts circle contributions, borrowed turns, peer file answers, HTML exports and spot checks;
  - test hooks are compiled out unless built with `POCAGI_TEST_HOOKS=1`; the service worker only caches this build's real `index.html`.

### Deployed (2026-12-23, build 20261223182205)
- Server: `server/share_api.ts` (encrypted share blobs: 29 B to 192 KiB, 7 or 30 days, delete token, per-IP rate limits, 20 GB cap, files owner-only outside the web root) mounted in `app.ts`; `sw.js` served `no-store` so Cloudflare can't stretch it to a 4 h browser cache.
- Browser suites can run against the deployed site with `E2E_LIVE=https://pocagi.com` (private `e2e-…` rooms); all pass there, except the paid "garbage provider" case, which needs a test hook deploy builds leave out. `live_share.spec.cjs` publishes, opens and deletes a real share.

### Known gaps
- Saved team rooms with secrets shorter than 22 characters are dropped and must be re-created.
- A circle invite rides in `?circle=` (removed from the address bar on load, but seen once by the server); the owner still approves each member.
- A provider can't check a buyer's wallet, so a fresh mock identity can still earn up to one voucher's cap.
- The calculation fallback has no real-model evaluation yet; reputation weights are untuned.

## [Unreleased] - 2026-12-20 (chat with your spreadsheets and documents)
### Added
- **Ask questions about your own files**: drop or pick Excel (`.xlsx`/`.xls`), CSV, Word (`.docx`), PDF and images (PNG/JPEG) into the new Documents panel and tick "Ask my documents". Everything is parsed in a worker in your browser; files never leave the device. Answers cite their source (sheet and cell range, page, section) and the chips open a preview at that place.
- **Questions over data are answered by code, not by the model**: a resolver builds candidate queries (totals, group-bys, averages, filters, top-N, single cells, defined names) and the model only chooses among them with a tiny grammar. Numbers the model writes that are not in the results are replaced. Tables and bar charts render in the chat. Works with no model loaded for questions the code can decide.
- **What-if**: "what if the growth rate were 8%?" recalculates the workbook with our own formula engine (MIT `fast-formula-parser` + `formulajs` + a dependency graph). It matches Excel on 461 of 466 reference cells; recalculation is budgeted (≤ 1M cells per range, 8 s) and falls back to saved values past it.
- **OCR** for scanned PDFs and images (tesseract.js, English, self-hosted under `/ocr/`), about 2–6 s per page, capped at 50 pages, with confidence shown.
- **Hybrid search** over documents: BM25 plus a small embedding model (bge-small-en-v1.5, 32 MB, cached after first use). On reworded questions it finds the right passage in the top 3 for 88% vs 44% with BM25 alone.
- **Ask peers about their documents** (needs signed + sealed swarm): "use peers' documents" sends the question to the swarm; the owner's browser answers under that file's policy and only the answer and citations come back. Per file and off by default: answer peers, share the file name, allow up to 20 rows, allow what-if, a column allowlist. By default peers get aggregates only, never over fewer than 3 rows, with protection against differencing, complementary totals, minted peer ids, replays and walking a document; every request is listed under "Requests answered".
- **Relay carries Helia**: `pocagi-relay` also forwards Helia's gossipsub topics (`pocagi/signal/<room>`, `pocagi/shards/v1`), and the public site points Helia at it, so the Helia backup works between browsers over the internet.
- Browser tests use their own signalling room (`room=`) and never join the public one.

### Fixed
- **Local model replies came back empty** (since 2026-12-18): the worker read the request id from the payload instead of the message, so the page dropped every token.
- **`build.sh` shipped a stale wasm** when `CARGO_TARGET_DIR` pointed elsewhere; it now packages what cargo built and refuses a target without a build.
- Cross-sheet `INDEX` read the wrong sheet in the formula engine.
- The demo's "Dropped files" window no longer opens over the chat.

### Security
- Review of the documents feature and a second pass over the peer path (`docs/security-review-docs.md`): document text is fenced as data and the fence can't be forged, nothing in a document can trigger an action, hostile files are capped (zip bombs, huge sheets, image size, parse timeout, safe pdf.js options), and text from files or peers is cleaned before display. The peer path has 57 tests (30 for the policy, 27 attacks); 17 of the attacks broke the first policy and are fixed.

### Measured
- Download, gzipped, each loaded only when first needed: documents core ~12 KB, spreadsheets ~122 KB, Word ~89 KB, PDF ~131 KB plus its worker, search runtime ~225 KB, OCR ~7 MB (engine + English data), embedding model 32 MB.
- Evaluation (`docs/eval-docs-2026-12.md`), correct of 40 scoreable original / 38 held-out questions: no model 32/24, SmolLM2-360M 33/21, Llama-3.2-1B 34/23, Qwen2.5-1.5B 37/28. Only Qwen2.5-1.5B handles document questions well; recommended for documents.

### Known gaps
- 20 cell/what-if gold answers still wait for an Excel recalculation (Excel automation hung); they are excluded from scores.
- The peer-to-peer model transfer browser test (`E2E_MODEL=1`) fails; cause not established.
- With every file loaded together, a few questions still pick the wrong file (e.g. two workbooks with similar tables).

### Tests
- egui: 577 unit tests by default, 627 with leases, signing and sealing; 0 warnings native and wasm.
- pocagi: 519 JS tests (518 pass, 1 skipped); relay 7; browser (Playwright, Chrome) suites: swarm 9, transports 8, Helia 3, Helia through the Rust relay 1, docs search 1, documents 9 (+1 needs a model), swarm extras 5 (+1 needs a model).

## [Unreleased] - 2026-12-18 (swarm backlog, waves 1–3)
### Added
- **Shared, sealed swarm sessions**: one swarm session per tab, used by both the swarm demo and chat ("Ask the swarm"). Envelopes are signed with ed25519 (`swarm-signed`) and end-to-end sealed per recipient with X25519 + ChaCha20-Poly1305 (`swarm-sealed`); forged, unsigned and undecryptable messages are dropped and counted. Both features are on in `build.sh`.
- **Roles and multi-holder leases**: peers take roles by device strength; a task can be leased to up to 3 holders, with failover when a holder disappears, and answers are merged by vote (shown as "2/2 agree" style badges).
- **Private shared files**: peers can answer from their own files (BM25 retrieval) without sending the files; if no peer finds anything relevant, chat answers on the local model instead.
- **Shared widgets**: polls and checklists that update for everyone in the swarm (sealed CRDT ops).
- **Model sharing between peers** (`share_model=1`): a new peer can get the ~500 MB model shards from other browsers instead of Hugging Face. Every shard is checked against the Hugging Face SHA-256 before use.
- **Signalling over Trystero**: WebRTC setup over Nostr, BitTorrent trackers and MQTT, with our libp2p relay as a backup; setup messages are signed. Transports fall back WS hub → libp2p relay → WebRTC mesh.
- **Helia (in-browser IPFS), opt-in**: model shards by CID (still verified by SHA-256) and a fifth signalling backup (`signal=helia`). Loaded on demand as a separate 1.24 MB bundle. Tested against a local libp2p node only; over the public IPFS network it likely needs our relay to carry its topics.
- **Streaming**: token acks and resend, so partial answers stream live from remote peers.

### Fixed
- **A stray peer could close anyone's task**: every client shares the public Nostr room, and Close was honoured from any sender. Now only the peer that started a task can close it.
- **First task after a relay failure was lost**: after falling back to WebRTC, a task sent before any WebRTC link was authenticated went to nobody. The mesh now queues messages until a link is up.
- Chat messages were signed with the demo's key; each sender now signs with its own identity.
- Task labels no longer show the raw `[[swarm:files]]` marker.
- `egui_demo_app` builds with zero compiler warnings (native, all feature mixes, and wasm).

### Tests
- egui: 507 unit tests by default, 557 with leases, signing and sealing.
- pocagi: 184 JS tests; browser (Playwright, Chrome) suites for the swarm (9), transports (8) and Helia (3).

## [Unreleased] - 2026-12-04 (models, memory, context)
### Added
- **Model picker** ("Choose a model"): WebLLM's 167 chat models plus 5 CPU (transformers.js) models, grouped by family with search, a "compatible with this device" filter (WebGPU, shader-f16, storage-buffer limit, max buffer size) and a context check for generative UI. Switching models starts a fresh worker. Measured on 30 prompts: Llama-3.2-1B builds richer UIs than SmolLM2-360M (3.9 vs 2.7 nodes per reply, 21 element types) at 4.3 s vs 2.7 s per reply.
- **Conversations survive a reload**: turns, widget values, pins and attachments are saved to localStorage (last 60 turns; files over 64 KB keep only name and size). Verified in the browser.
- **Pins** on any message or reply: pinned items are never dropped from the model's context.
- **Text-file drop**: drop UTF-8 files (≤256 KB) to attach them to your next message, which is pinned by default.
- **Device-aware context** (`src/ui/context.js`): the model is loaded with a context window sized to the device (`navigator.deviceMemory`), the CPU engine gets a shorter prompt budget, and history is trimmed oldest-first except pinned messages; oversized pinned files are shortened in the middle. A context line shows tokens used, the budget and how many older messages were left out.

### Fixed
- **Nothing was ever saved in the browser**: `build.sh` compiled with `--no-default-features`, which turned off the `persistence` feature. Host tests run with default features, so only the browser check caught it.

## [Unreleased] - 2026-12-04 (conversations)
### Added
- **The generative-UI chat is a conversation.** Every reply stays on screen and interactive; changes you make to any reply's widgets (checkbox, switch, slider, number, radio, combo, input, colour, date, rating, sortable order, checklist items, tabs, graph/cfg selection, section children) are captured against what was last sent and go to the model with your next message as `My changes to your UI:` lines. A note shows how many changes are pending (with discard); a generated button sends immediately. Verified in the browser: a two-turn lighting conversation, with the second reply responding to the user's slider change.
- History sent to the model: the last 6 messages within 6,000 characters, assistant turns as compact validated JSON. Intent routing reads only what the user typed.
- **Multi-turn eval** (`src/ui/eval/conversation.js`): 8 two-turn conversations whose follow-ups carry changes simulated from the model's own first reply. On SmolLM2-360M: all 8 second turns validated with zero issues; 94% strict parse and 88% validation pass across all 16 replies. The model's prose sometimes parrots the change lines.
- **CPU fallback engine** when the GPU can't run WebLLM (Firefox and Safari on Apple Silicon report `maxStorageBuffersPerShaderStage=9`, WebLLM needs 10), plus `?engine=transformers` to force it.
- **Versioned asset URLs** per build: Cloudflare's 4-hour browser cache had kept stale workers alive after deploys.

## [Unreleased] - 2026-12-04 (charts, graphs and diagrams)
### Added
- **9 visualisation elements** (37 total): `chart bars boxplot band heatmap timeline graph cfg bubbles`, built on **egui_plot 0.36**, **egui_graphs 0.31**, a port of **egui-cfg** (MIT, vendored as `cfg_view.rs`) and deterministic circle packing, chosen from Rerun's `plots` and `graphs` examples (`docs/viz-element-map.md`). Verified in the browser: line/area/step/scatter plots, bars, box plot, uncertainty band, heatmap, timeline, force/tree/circle/grid graphs, a control-flow graph with true/false edges and self-loops, and bubbles.
- **Four profiles** (core 11, full 28, viz 20, all 37) behind an **Elements** selector; a profile change starts a fresh worker (several grammar compiles in one WASM instance abort it).
- **Dynamic few-shot**: one example per visualisation, and only the routed types' examples go into the prompt. On 20 viz prompts the right visualisation appeared in 13/20 replies instead of 8/20, with 100% strict parse (was 85%), 0% cut-offs (was 15%) and half the latency.
- Router rules for visualisation keywords; hints are now filtered to the active profile's types.
- `VIZ_PROMPTS` (20) and a visualisation-rate metric; the eval runs each profile in its own worker.
- 16 new golden fixtures (60 total) and three new gallery pages.

### Fixed
- **Graphs scrolled into view were blank** and partly-visible graphs were fitted against a clipped area; both found only in the real browser. Graphs skip work while off-screen and have a "Fit view" button.
- The release wasm build failed once the new crates enabled egui's `serde` (`egui_extras` date-picker state needs it); `cargo check` did not catch it. `egui_extras/serde` is now enabled.

### Notes
- Workspace `[patch.crates-io]` points the egui crates at this checkout so third-party widgets share one egui; `pocagi/build.sh` sets the `getrandom` wasm backend.
- The model still picks `chart` for bar-chart and timeline requests (0/2 each), and the numbers it fills in are its own (browser-share bubbles summed to 310).

## [Unreleased] - 2026-12-03 (28 UI elements)
### Added
- **17 more generative-UI elements** (28 total): `switch radio number input color date rating sortable divider spinner callout stat kv table tabs tree code`, mapped from every egui widget, container and demo window (`docs/egui-element-map.md`). Rust renderer, JS validator and 44 golden fixtures cover all of them; `date` uses egui_extras' `DatePickerButton`, `sortable` is drag-and-drop (verified in the browser), `code` is syntax-highlighted.
- **Node gallery (no model needed)** in the LLM Chat tab: all 28 elements from `test/fixtures/gallery.json`, page by page.
- **"All elements" toggle** (core 11 vs full 28). Measured: core passes validation 97% vs 87% and is ~1 s faster on simple prompts; full gives more variety.
- **Intent router** (`src/ui/route.js`): keyword rules pick fitting element types and hint them to the model. On 20 form/data/code prompts it raised validation pass 85% -> 95%, and 11 of 20 replies used the routed element (the model otherwise never produced `input`, `date`, `table`, `sortable` or `tree`).
- **Grammar warm-up** at model load, so the first message does not pay a ~10 s compile.
- A second frozen eval set (`RICH_PROMPTS`, 20), an interactive-node metric, per-arm `profile` / `route` options, and the eval engine moved into a worker so a slow compile cannot freeze the page.

### Fixed
- **Bare `Name`, `Title` and `Value` were treated as placeholders** and dropped. They are normal labels and table headers; only numbered forms (`Name 2`) count now.
- Section children were capped before de-duplication, so repeats could crowd out real children; the contract order (de-duplicate, then cap) is now followed on both sides.
- **The 28-type schema aborted the WASM grammar compiler.** Nodes are now defined once in `$defs` (28.7 KB -> 9.9 KB).

### Notes
- Narrowing the schema per request is implemented (`route: "narrow"`) but off: each distinct schema costs a 10-15 s compile and several in a row abort the runtime. Routing only hints.
- 9 of 20 rich prompts still ignore the hint (e.g. "book a dentist appointment" returned checkboxes and a combo, no `date`).

## [Unreleased] - 2026-12-03 (structured UI from a 360M model)
### Added
- **Generative UI from structured output.** SmolLM2-360M, run through WebLLM with a JSON-schema `response_format`, returns a node list (text, heading, badge, checklist, checkbox, slider, combo, button, progress, link, section) that renders as live egui widgets in the LLM Chat tab. Prose streams while the reply generates; widgets render after validation; an unparseable reply falls back to plain text. See `docs/ui-harness.md` and `docs/ui-node-contract.md`.
- **Model-agnostic harness** (`src/ui/`): catalog -> schema, prompt, `Engine` interface (WebLLM and transformers.js adapters), deterministic validator. Rust `ui_nodes` mirrors the validator and passes the same 25 golden fixtures.
- **Eval harness** (`src/ui/eval/`, `eval/index.html`): 30 fixed prompts, parse / validation / placeholder / node-count metrics, arms for grammar on vs off. Measured on the real model: strict parse 0% -> 100%, replies with a widget 7% -> 100%, validation pass 37% -> 87%.

### Changed
- **The worker now runs `@mlc-ai/web-llm` 0.2.89 (WebGPU)**; it was transformers.js, which has no constrained decoding. transformers.js stays as `engine: "transformers"`.
- In the eval harness (WebGPU, main thread) replies average ~2 s, against 8-30 s on the old wasm path. In-app latency was not separately measured: the first in-app generation took roughly 15 s by eye, which may include warm-up.

### Removed
- Stale duplicate `pocagi/pocagi/src/webllm_bridge.js` (older copy; nothing referenced it).

## [Unreleased] - 2026-09-21 (transport C)
### Added
- **Transport C: WebRTC data channels, verified.** Two browsers negotiate peer-to-peer and gossip with **no server in the data path**. Status reads `C · webrtc [webrtc-mesh]` with peers discovered over the channel.
- **Independent signalling** (`pocagi/signal/server.ts`), run on the Mac and exposed at `wss://<mac>.<tailnet>.ts.net:8443/signal` via `tailscale serve`. It is deliberately **not** on the VPS that serves the page: WebRTC cannot negotiate without signalling, so co-locating them would mean C could never survive the failure it exists for. The server relays opaque JSON, never inspecting an offer, answer or candidate, and **stamps `from` server-side** so a peer cannot forge its identity (verified: a forged `from: "IMPERSONATED"` was rewritten to the real sender).
- Glare avoidance without a round trip: the lexicographically lower peer id offers, the higher answers, so two peers never both offer.

### Fixed
- **ICE candidates were rejected, so no channel ever opened.** Offers and answers exchanged correctly and candidates flowed both ways, but only the candidate *string* was being sent. `addIceCandidate` rejects a candidate carrying neither `sdpMid` nor `sdpMLineIndex`, so every one was discarded and negotiation stalled at "connecting" with nothing in the console. Both fields now survive the trip.

### Notes
- STUN only, no TURN. A TURN relay would put a server back in the data path, which is precisely what this transport exists to avoid; peers that cannot traverse simply never open a channel and the chain reports it rather than silently degrading.
- Signalling lives on the Mac, so transport C is only available while the Mac is up. The HP laptop would be a better long-term host; it needs this key authorized first:
  `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAID95j2fM8q4ls6FzRtaihX1BXjufCCbwgzENa5755qXB`

## [Unreleased] - 2026-09-21 (later)
### Added
- **Cross-peer generation verified end to end.** Over the tailnet, a peer with **no model loaded at all** sent `@peer#e948 …`; the addressed peer generated on its local Qwen and the answer came back. Loading the model on only one peer both avoids the two-ORT-in-one-browser abort and makes the test stricter — the originator provably could not have produced the text itself.
- **Transport A is real and verified.** `pocagi/relay` is a libp2p node (floodsub over WebSocket) built on the Mac and shipped as a static 4.8 MB musl binary to oracle, under systemd with `MemoryMax=180M`, fronted by `tailscale serve --https=8443`. Two browsers pinned to the libp2p rung discover each other through it and hold the connection; the relay idles at 4.8 MB.
- **Transport picker** in the toolbar, and `Chain::start_at`, so a rung the chain would never reach (because B works) can be demoed directly. Escalation from a pinned rung still follows the normal order.
- The status line now shows **why earlier rungs failed**, not just the current one; escalating used to discard the only explanation.

### Fixed
- **The app died at boot once libp2p was added.** `instant` (pulled by libp2p) emits a bare `env.now` import on wasm unless its `wasm-bindgen` feature is on. That unresolved import makes wasm-bindgen emit `require("env")`, which throws immediately in a browser — the page never got past "Loading pocagi…".
- **`std::time::Instant` panicked on wasm** ("time not implemented on this platform") once connections lived long enough to reach libp2p's idle timer. `futures-timer` also needs its `wasm-bindgen` feature; pinned to `=3.0.2` because 3.0.4's version of that feature requires a `gloo-timers` that was never published.
- **Browsers hung up on the relay after ~10 s.** libp2p's default idle-connection timeout, and floodsub holds no long-lived substream. The browser swarm now sets `with_idle_connection_timeout(600s)` to match the relay.
- **The relay multiaddr was unusable.** `libp2p-websocket-websys` matches only `Protocol::Ws`/`Protocol::Wss`, so `/tls/ws` silently fails to dial; it must be `/wss`.
- **A worker's own task tree stayed empty** — it recorded only tasks it published, not ones it accepted, so the peer doing all the work appeared idle.
- **Typed input was scrambled** by the `@`-completion row appearing and disappearing mid-keystroke and reflowing the window under the caret. The row is now always present and merely empty.

### Known gaps
- **Transport C (WebRTC) is still not built.** You chose "upgrade + independent signalling", which needs a signalling host that is not oracle. There is no SSH key on the HP laptop and no Cloudflare tooling installed; the one usable independent host is this Mac, over the tailnet.
- libp2p 0.53's `websocket` feature does not compile without `dns` also enabled — unrelated to wasm, but it blocks the relay build.

## [Unreleased] - 2026-09-21
### Added
- **Cross-browser LLM swarm** (`Anchor::Swarm`, `/#swarm`). Browsers gossip capability, accept each other's tasks, may recursively delegate, and return results under a quorum. Design: `docs/superpowers/specs/2026-09-21-swarm-chat-design.md`.
  - `swarm/proto.rs` — the protocol, deliberately pure: no I/O, no `wasm32`, no clock (every function takes `now_ms`). The autonomy bounds are therefore *proved on the host*, not hoped for in a browser: `max_hops=3`, `path`-based cycle refusal, `max_fanout=3`, `root_budget=12`, and absolute deadlines that delegation cannot extend. Worst case is bounded at 12 tasks, asserted by a test.
  - `swarm/agent.rs` — answer-or-split routing with inference injected behind a trait, so decisions are tested against a scripted model. Unparseable routing JSON means *answer locally*; the failure mode is never "spin".
  - `swarm/transport.rs` / `swarm/fallback.rs` — `SwarmTransport` plus a B→A→C chain that escalates on failure. A transport reports `Up` only after traffic round-trips; an open socket is not evidence of a working path.
  - `swarm_demo.rs` — draggable, resizable, selectable session windows, peer panel, live task tree, `@peer` completion.
  - **49 host unit tests**, runnable with plain `cargo test`.
- **`/swarm` WebSocket hub** in `server/app.ts`. A dumb rebroadcaster that never parses an envelope, so swapping transports changes no protocol code. Excludes the sender (gossip must not echo) and caps frames at 256 KB.

### Fixed
- **`cargo test` could not compile this crate at all.** `browser_llm.rs` was compiled unconditionally but depends on wasm-only `js_sys`, so no host test in `egui_demo_app` could ever run. Now gated behind `#[cfg(target_arch = "wasm32")]`.
- **Peers vanished exactly when busiest.** Gossip is driven by the UI frame loop, and a browser downloading ~500 MB stalls that loop well past the 15 s TTL — so every peer disappeared mid-demo and the swarm looked broken. Silent peers are now kept and shown as `quiet` until a 180 s forget window.
- **Two tabs were the same peer.** Identity lived in `localStorage`, which is per-origin, so two tabs claimed one `PeerId` and each saw the other as itself. Moved to `sessionStorage`: per-tab, and still survives a reload, which is what `@peer` needs.
- **A peer with no model announced itself as usable.** The swarm never called `init_model`, so `model_ready` was permanently false and unaddressed work was always declined. Added an explicit model load with progress.
- **ONNX Runtime aborts were unreadable.** ORT throws a bare number, for which `.message` is undefined and `.toString()` gives e.g. `1043688272`. The worker now reports the thrown type and the phase it failed in.

### Known gaps
- Transports **A (libp2p relay)** and **C (WebRTC/matchbox)** are declared rungs of the chain but not built. They report `Down { "not implemented yet" }` and the chain escalates into and past them — deliberately visible rather than silently inert. Transport A remains new infrastructure: nothing has ever listened on `:9090`.
- Full LLM-backed delegation between two peers is **not yet verified end to end**. Two threaded ORT instances in one browser contend, and one aborted with the numeric code above. Gossip, discovery, hub relay and the task pipeline are verified; the cross-peer generation itself needs two separate machines.

## [Unreleased] - 2026-09-20
### Added
- **Tailnet demo endpoint**: `https://<vps>.<tailnet>.ts.net/` serves the chat to the tailnet with no Cloudflare in the path, via `tailscale serve --bg --https=443 http://127.0.0.1:80`. HTTPS is mandatory rather than cosmetic — `SharedArrayBuffer` requires a secure context, so plain `http://<tailnet-ip>/` renders the page but leaves `crossOriginIsolated === false` and the threaded ONNX runtime dead. This is `serve`, not `funnel`: tailnet only, not public.
- **`server/app.ts` routes by a `POCAGI_HOSTS` list** instead of a single hardcoded `host.includes("pocagi.com")`. The tailnet name does not contain "pocagi.com", so the demo previously fell through to the "Oracle Mumbai Server Active" catch-all. `pocagi.com` still matches `pocagi.com.localhost` for local testing, and the other vhosts (`bhole.dev` et al.) are unaffected.

### Fixed
- **Progress-event flood made the page look hung for the whole cold load.** `transformers.js` fires `progress_callback` per chunk per file; a cold load of this model emitted **14,177** `progress` messages. Each one crossed the worker boundary, invoked a wasm-bindgen `Closure` and called `request_repaint()`, so the main thread spent the entire ~100 s download servicing repaints. The worker now coalesces progress and only posts when the visible text actually changes: **14,177 → 117 messages**, a 121× reduction, with no loss of displayed detail.
- **Dangling callback references into dropped Rust closures.** `webllm_bridge.js` kept `onProgressCallback`/`onTokenCallback` in module globals and never cleared them, but the Rust side drops its `Closure` as soon as the matching future settles. Late `progress` events therefore called freed closures, producing floods of `closure invoked recursively or after being dropped` (186 observed in one cold run). The bridge now releases each callback when its promise settles, and routes every invocation through `safeCall` so a stale closure can never kill the message pump.
- **`Worker error:` messages were unusable.** The handler read only `event.message`, which was once seen carrying the bare number `1682407232` and is empty for cross-origin/compile failures. It now includes `filename`/`lineno` so the failing module is identifiable.

### Verified
- Cold start (cleared `transformers-cache` + `localStorage`) → init → ready → generate → streamed tokens → finished, with **0 console errors**, confirmed through the real UI on both production and a local `server/app.ts` instance at `pocagi.com.localhost:8787` (`crossOriginIsolated === true`).

## [Unreleased] - 2026-09-19
### Fixed
- **Client-side inference was completely broken end-to-end.** Two independent root causes, both now fixed at source:
  - `webllm_worker.js` set `env.onnx.wasm.wasmPaths`, a **transformers.js v2** API. The project ships v3.8.1, where `env.onnx` is `undefined` and the ONNX runtime env lives at `env.backends.onnx`. The assignment threw at *module scope*, so the worker never reached `self.onmessage`. Every `postMessage` was silently dropped and the UI hung on "Initializing..." forever with no error.
  - Only the ONNX Runtime `.wasm` files had been copied into `web_demo/`; their paired `.mjs` glue modules were missing, producing `no available backend found. ERR: [wasm] Failed to fetch dynamically imported module: ort-wasm-simd-threaded.jsep.mjs`. `build.sh` now copies all four ORT artifacts from `node_modules/onnxruntime-web/dist` and fails loudly if they are absent, so the set cannot drift again.
- **Silent-hang class of bug.** `webllm_bridge.js` never observed worker-level failures, so a module-scope throw left callers awaiting a promise that could never settle. The bridge now handles `onerror`/`onmessageerror`, rejects anything pending, and clears settled handlers so a late error cannot re-reject a resolved promise.
- **Chat UI restored blank.** `State` is serde-persisted, so the running app gets `ChatApp::default()` and never `ChatApp::new()` — every field came back empty (no prompt, no status text). `ChatApp` now has a real `Default`; runtime fields are `#[serde(skip)]` and only the prompt persists.
- **Stop button did nothing.** The worker's `interrupt` branch was a no-op. It now drives an `InterruptableStoppingCriteria`, reset before each run.
- **Heading claimed the wrong model** ("LFM2.5-350M") while the code loaded `Xenova/Qwen1.5-0.5B-Chat`. Both now derive from one `MODEL_ID`/`MODEL_LABEL` constant.
- **`webserver.service` was in a permanent crash loop** (34,501 restarts): a manually started `nohup bun` held port 80, so systemd's copy died on `EADDRINUSE` every 3 seconds. The stray process was stopped and the unit now owns the port; `NRestarts` is back to 0 and the server survives reboot.

### Infrastructure
- **Tailscale connected** on `oracle-mumbai` (2026-09-19): `<tailnet-ip>`,
  MagicDNS `<vps>.<tailnet>.ts.net`, `tailscaled` enabled so it survives reboot.
  The origin is now reachable over the tailnet (`curl -H 'Host: pocagi.com' http://<tailnet-ip>/`),
  which isolates Cloudflare issues from Bun server issues when debugging.
  Reachable as the `oracle-tailnet` SSH alias alongside the existing `oracle-mumbai`;
  both present host key `SHA256:vknj1OGkQYVwVJK0KrpumA3/qGnXSCxtLPkTa5tWXHw`.

### Changed
- **pocagi.com now lands on the LLM chat** instead of the egui demo gallery (`Anchor::LlmChat` is `#[default]`). Deep links such as `/#demo` still work.
- **Page shell rebranded**: real title, description, favicon link, theme-color and Open Graph tags; loading and failure copy now say "pocagi" instead of "egui".
- **Server caching reworked.** Everything was `no-store`, so ~41 MB of wasm re-downloaded on every visit. Static runtime assets now use `no-cache` + `ETag`/`Last-Modified` and answer `304` with an empty body; `index.html` stays `no-store` so deploys land immediately.
- **Server hardened**: path-traversal guard on the static handler (there was none), `X-Content-Type-Options: nosniff`, and explicit content types for `.mjs`.
- **`app.ts` is now version-controlled** at `server/app.ts` and deployed from the repo. Editing it in place on the VPS will be overwritten by the next deploy.
- **`deploy.sh` now syncs the server, restarts the unit, and verifies the origin returns 200**, failing the deploy if it does not.

## [Unreleased] - 2026-09-18
### Added
- **WebGPU LLM Client-Side Inference**: Integrated local LLM inference in the egui WASM application using Web Workers and Transformers.js / WebLLM.
- **Oracle Mumbai VPS Hosting**: Deployed Bun HTTP server on `oracle-mumbai` (`/home/ubuntu/egui_demo/web_demo/`) to serve compiled WASM, JS bridge, worker, and static assets.
- **Cloudflare Proxy & Domain Configuration**: Configured `pocagi.com` routing through Cloudflare to secure and serve the egui web demo live.
- **Automated Build & Deploy Pipeline**: Established `build.sh` (Rust WASM compilation, wasm-bindgen, asset copying) and `deploy.sh` (rsync to Oracle Mumbai VPS).
- **Architecture Planning**: Created comprehensive implementation plan in `pocagi/PLAN.md`.
