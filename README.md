# pocagi

A small LLM that runs **entirely in your browser** and answers with **live UI**.

**Live:** [pocagi.com](https://pocagi.com) · CV widget: [adityav.dev](https://adityav.dev)

- The model ([SmolLM2-360M](https://huggingface.co/HuggingFaceTB/SmolLM2-360M-Instruct)) runs on
  **WebGPU** through [WebLLM](https://github.com/mlc-ai/web-llm); nothing leaves the device.
- The app is **Rust + [egui](https://github.com/emilk/egui) compiled to WebAssembly**.
- Replies are **schema-constrained JSON** (xgrammar via WebLLM) that render as **37 widget types**:
  text and forms (checkbox, slider, date picker, colour, rating, drag-to-reorder…), tables, tabs and
  trees, plots ([egui_plot](https://github.com/emilk/egui_plot)), node-link graphs
  ([egui_graphs](https://github.com/blitzarx1/egui_graphs)), control-flow diagrams (a port of
  [egui-cfg](https://github.com/teabound/egui-cfg)) and bubble charts.
- A peer-to-peer mode gossips over WebSockets, libp2p and WebRTC.

## What was measured

The harness in `src/ui/eval/` runs fixed prompt sets against the real model in the browser.
With SmolLM2-360M on WebGPU:

| | grammar off | grammar on |
|---|---|---|
| strict JSON validity | 0% | **100%** |
| replies with a usable widget | 7% | **100%** |
| validation pass (no repair) | 37% | **87%** |

Deterministic intent routing plus dynamic few-shot then raised the right chart type from 8 to 13
of 20 visualisation requests while halving latency. Details, raw records and the reasoning behind
each design choice: [`docs/ui-harness.md`](docs/ui-harness.md).

## Layout

| path | what |
|---|---|
| `app/` | the Rust app (egui, compiled to WASM): chat, renderers, swarm, CV tab. Began as egui's `egui_demo_app` |
| `crates/swarm-core/` | swarm wire types, identity and sealing, shared by the app and `agent/` |
| `web/index.html` | the page `build.sh` stamps and ships |
| `src/ui/` | model-agnostic harness: node catalog → JSON schema, prompt, router, deterministic validator, engines (WebLLM, transformers.js), eval |
| `src/webllm_worker.js`, `src/webllm_bridge.js` | worker + the bridge the Rust app calls |
| `test/` | `node --test` suites and the 60 golden fixtures shared with the Rust validator |
| `docs/` | contract (`ui-node-contract.md`), element maps, harness write-up, eval records |
| `cv/` | single-source CV: `cv.json` → Word/PDF (`render.mjs`) and the egui CV tab |
| `server/`, `signal/`, `relay/` | Bun web server, WebRTC signalling, libp2p relay (Rust) |

egui is an ordinary dependency, pinned to one upstream commit in `Cargo.toml`. Until December 2026 the app lived in a fork,
`aadityaverma/egui`; older notes and commit ids refer to it.

## Build

```bash
npm install && npm test          # JS harness tests
./build.sh                       # JS bundles + egui WASM (needs Rust 1.95, wasm-bindgen matching Cargo.lock, wasm-opt)
```

This repository is a sanitised public mirror: deployment details are replaced with placeholders
such as `<origin-ip>` (see `scripts/publish_public.py`).
