# Pocagi WebGPU LLM Implementation Plan

## Objective
Run a small language model fully client-side in the `pocagi` egui application — no
server inference, no API key, nothing leaving the visitor's machine.

## Architecture
- **Frontend**: `egui` (Rust) compiled to WASM (`wasm32-unknown-unknown`, Glow/WebGL2).
- **Bridge**: `wasm-bindgen` interface between Rust and JS (`src/webllm_bridge.js`,
  bundled as an IIFE under the global `webllm`, which Rust binds via
  `#[wasm_bindgen(js_namespace = webllm)]` in `crates/egui_demo_app/src/apps/browser_llm.rs`).
- **Inference**: Transformers.js v3 in a dedicated Web Worker (`src/webllm_worker.js`).
- **Acceleration**: ONNX Runtime threaded WASM. Requires `SharedArrayBuffer`, hence the
  COOP/COEP headers on the origin.
- **Model**: `Xenova/Qwen1.5-0.5B-Chat` (q4). Defined once as `MODEL_ID` in `chat_app.rs`.

## Status
1. [x] **JS Infrastructure** — worker + bridge, esbuild pipeline.
2. [x] **Rust Integration & Web App** — WASM target, bindings, chat UI.
3. [x] **Build & Deploy** — `build.sh`, `deploy.sh`, Bun server, Cloudflare proxy.
4. [x] **Inference verified working end-to-end in production** (2026-09-19).
       Init → ready → streamed tokens → finished, confirmed through the real UI
       on https://pocagi.com and at the worker/bridge boundaries.

## Invariants — things that have already broken once
- **Transformers.js v3 uses `env.backends.onnx`, not `env.onnx`.** The v2 spelling is
  `undefined` and throws at worker module scope, which silently kills the worker before
  `self.onmessage` is registered: the UI then hangs on "Initializing..." with no error
  anywhere. If inference ever hangs with no message, check the worker's `onerror` first.
- **Each ORT `.wasm` needs its paired `.mjs` glue module** in the web root. Shipping only
  the `.wasm` files yields `no available backend found. ERR: [wasm] Failed to fetch
  dynamically imported module: ...jsep.mjs`. `build.sh` copies all four and hard-fails if
  any are missing — do not hand-copy them.
- **Port 80 belongs to `webserver.service`.** Starting a second `bun app.ts` by hand wins
  the bind and leaves systemd crash-looping on `EADDRINUSE` indefinitely (this happened:
  34,501 restarts). Use `sudo systemctl restart webserver`, never `nohup bun`.
- **`app.ts` lives in this repo at `server/app.ts`** and is deployed from here. Editing it
  in place on the VPS is silently reverted by the next `./deploy.sh`.
- **`ChatApp` is restored by serde**, so `ChatApp::default()` is what the app actually gets;
  `new()` is not called. Defaults belong in the `Default` impl.
- **COOP/COEP must stay on every response.** Dropping them costs `SharedArrayBuffer` and the
  threaded ONNX runtime silently falls back or fails.
- **Never forward `progress_callback` events one-for-one.** transformers.js fires one per chunk
  per file — 14,177 on a cold load of this model. Each forwarded event costs a worker hop, a
  wasm-bindgen closure call and a `request_repaint()`, which pins the main thread for the whole
  download and reads as a hung page. Coalesce in the worker (`postProgress`); only post when the
  displayed text changes.
- **The bridge must release a callback when its promise settles.** Rust drops its `Closure` as
  soon as the future completes, so a retained JS reference points at freed memory and throws
  `closure invoked recursively or after being dropped` on the next late event. Null
  `onProgressCallback` on `ready`, `onTokenCallback` on `finished`, and both in `failPending`.

## Swarm transports

| Rung | What it is | Where it runs | State |
|---|---|---|---|
| B `ws-hub` | `/swarm` WebSocket on the origin | oracle (same box as the page) | working |
| A `libp2p` | floodsub via `relay/` over `wss` | oracle `:8443`, systemd `pocagi-relay` | working |
| C `webrtc` | browser-to-browser data channels | signalling on the Mac `:8443` | working |

Pick a rung from the toolbar; the chain still escalates B→A→C on failure, and the
status line names every rung already tried and why it failed.

**C's signalling must not live on the box serving the page.** WebRTC cannot
negotiate without signalling, so co-locating them means C can never survive the
failure it exists for. It currently runs on the Mac, which means C is only
available while the Mac is up.

Landmines, all of which fail silently:
- `libp2p-websocket-websys` matches only `Protocol::Ws`/`Wss` — `/tls/ws` never dials, use `/wss`.
- libp2p's default idle timeout (~10 s) closes the relay connection; floodsub holds no substream. Set `with_idle_connection_timeout`.
- `instant` needs `features = ["wasm-bindgen"]` or it emits a bare `env.now` import, which makes wasm-bindgen emit `require("env")` and kills the app at boot.
- `futures-timer` needs the same feature or `std::time::Instant` panics on wasm; pinned `=3.0.2` because 3.0.4's wasm-bindgen feature wants an unpublished `gloo-timers`.
- libp2p 0.53's `websocket` feature does not compile without `dns`.
- `addIceCandidate` rejects a candidate with neither `sdpMid` nor `sdpMLineIndex`; send both or negotiation stalls with an empty console.

## Demoing over Tailscale
`https://<vps>.<tailnet>.ts.net/` — tailnet only, no Cloudflare in the path.

Two things make this work, and both are easy to get wrong:
- **It must be HTTPS.** `SharedArrayBuffer` needs a secure context, so plain
  `http://<tailnet-ip>/` loads the page but leaves `crossOriginIsolated === false` and the
  threaded ONNX runtime fails. `tailscale serve --bg --https=443 http://127.0.0.1:80` terminates
  TLS with a real ACME cert and proxies to the Bun server.
- **The tailnet host must be in `POCAGI_HOSTS`** in `server/app.ts`. Routing is by `Host`, and
  `<vps>.<tailnet>.ts.net` does not contain "pocagi.com", so without it the demo serves
  the "Oracle Mumbai Server Active" catch-all.

The first TLS handshake provisions the cert lazily and can exceed a 25 s client timeout; run
`sudo tailscale cert <vps>.<tailnet>.ts.net` once to warm it. Serve config persists in
tailscaled state and `tailscaled` is enabled at boot. This is `serve`, not `funnel` — it is not
exposed publicly.

## Testing locally
`server/app.ts` routes by `Host`, so plain `localhost` falls through to the catch-all. Chrome
resolves any `*.localhost` to 127.0.0.1, so this exercises the real vhost, headers and COOP/COEP
without touching `/etc/hosts`:
```bash
POCAGI_ROOT=$PWD/web_demo PORT=8787 bun server/app.ts
# then open http://pocagi.com.localhost:8787/#llmchat  (crossOriginIsolated === true)
```

## Build & Deploy
Always build locally (the 1 GB VPS OOMs compiling Rust):
```bash
./build.sh    # JS bundles, ORT assets, WASM, wasm-bindgen, wasm-opt
./deploy.sh   # rsync web_demo + server/app.ts, restart unit, verify origin 200
```

## Changelog
See [CHANGELOG.md](./CHANGELOG.md) for detailed release history and milestone tracking.
