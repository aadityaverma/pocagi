# B2: LFM3-Omni (2B) on this PC's CPU, through the OpenAI-compatible engine

Measured 2026-12-23/24, CPU only (`CUDA_VISIBLE_DEVICES=""`, `build-cpu`, `taskset -c 0-3`, 3 threads).
No GPU, browser or WebGPU was used. Summaries: `docs/eval/2026-12-24-lfm3-omni-cpu-{base,rich,viz}-summary.json`.

## Setup

```bash
/home/aditya/wf/lfm3-omni/start.sh                      # http://127.0.0.1:8091, alias lfm3-omni, 16k ctx
curl -s http://127.0.0.1:8091/v1/models                 # -> data[0].id = "lfm3-omni"
for s in base rich viz; do
  node src/ui/eval/openai_node.js --base-url http://127.0.0.1:8091 --model lfm3-omni --ctx 16384 \
    --set $s --arms schema,ebnf,none --out /path/lfm3-$s.json     # also writes lfm3-$s-records.jsonl as it goes
done
kill <server pid>
```

Flags / env: `--base-url` (`POCAGI_EVAL_BASE_URL`), `--model` (`POCAGI_EVAL_MODEL`, empty = server's first model),
`--api-key` (`POCAGI_EVAL_API_KEY`), `--set base|rich|viz`, `--quick`, `--limit N`, `--arms schema,ebnf,none`,
`--temperature`, `--max-tokens`, `--seed`. Arms: `schema` = `response_format` json_schema, `grammar` = GBNF
`grammar`, `unconstrained` = neither. Same harness defaults as the browser runs (temp 0.3, 400 tokens,
penalties 0.4, route hint, focus examples, profile `full`).

## Code changes

- `src/ui/catalog_models.js`: preset `LFM3_LOCAL_ENTRY` "LFM3-Omni (this computer)", engine `openai`, `http://127.0.0.1:8091`,
  model `lfm3-omni`, ctx 16384, `allowCloud:false`, `offDevice:true`, `localOnly:true`, `autoModel:true`. Listed before the generic BYO entry; never recommended or in a tier.
- `src/ui/engines/openai_compat.js`: `autoModel` (use the server's first listed model if the name is empty/unknown);
  **`toGbnf`**: pocagi's grammar names rules `text_node`; llama.cpp GBNF allows only letters, digits and dashes and
  answered every request with HTTP 400 "failed to parse grammar". Rule names are now rewritten for llama.cpp.
- `src/ui/eval/openai_node.js`: the Node CLI. Tests: `test/ui_eval_openai.test.js` (fakes only).

## Results (LFM3-Omni-2B Q4_K_M, llama.cpp CPU)

validity = strict JSON parse; schema match = no validator issue; repair = parsed but the deterministic layer had to fix it;
fallback = nothing usable.

| set (n) | arm | validity | schema match | repair | fallback | >=1 widget | avg latency | tok/s* |
|---|---|---|---|---|---|---|---|---|
| base (30) | schema | 100% | 93% | 7% | 0% | 100% | 10.5 s | 7.8 |
| base | grammar | 100% | 97% | 3% | 0% | 100% | 23.5 s | 4.0 |
| base | unconstrained | 83% | 53% | 30% | 17% | 73% | 20.3 s | 4.3 |
| rich (20) | schema | 100% | 95% | 5% | 0% | 100% | 7.5 s | 10.7 |
| rich | grammar | 100% | 85% | 15% | 0% | 100% | 7.6 s | 12.4 |
| rich | unconstrained | 85% | 35% | 40% | 25% | 65% | 11.8 s | 7.1 |
| viz (20) | schema | 95% | 95% | 5% | 0% | 100% | 43.9 s | 2.7 |
| viz | grammar | 100% | 95% | 5% | 0% | 100% | 11.9 s | 8.4 |
| viz | unconstrained | 65% | 25% | 50% | 25% | 50% | 9.0 s | 13.5 |

\* **Latency and tok/s are not trustworthy.** The PC was shared with other sessions' compilers (load average 10-35 on 6
cores; the server's cores 0-3 were contended). A probe under that load gave 0.6 tok/s against the 20 tok/s the server
does when idle. Quality columns are unaffected (seeded, temperature 0.3); the speed columns vary by arm mostly with
the load at that moment, not with the arm. Re-measure on a quiet machine before quoting speed. Avg tokens per reply: 80-120.
The viz set was run with the default `full` profile, so 0% of replies contain a visualisation node for every arm; a run with `profile: "viz"` is not done.

### Baseline: SmolLM2-360M (recorded, not run here)

Not run in Node: `engines/transformers.js` is browser-bound (wasm paths, browser cache) and would download the model.
Recorded browser/WebGPU numbers from `docs/eval/2026-12-03-v2-records.json` (base 30 prompts):

| arm | validity | schema match | repair | fallback | >=1 widget | avg latency | avg tokens |
|---|---|---|---|---|---|---|---|
| SmolLM2-360M, grammar on (full + hint) | 97% | 87% | 13% | 0% | 100% | 2.7 s (GPU) | 111 |
| SmolLM2-360M, grammar off | 3% | 27% | 20% | 53% | 20% | 3.8 s (GPU) | 164 |

(repair/fallback derived: repair = lenient parse - schema match; fallback = 1 - lenient parse.)

Reading: constrained, LFM3-Omni is at least as valid as SmolLM2-360M (100% vs 97% strict) with a similar schema-match
rate (93-97% vs 87%). Unconstrained it is far better (83% parse, 73% with a widget, vs 3% and 20%), so a server that
cannot constrain is still usable with LFM3-Omni and not with SmolLM2. Node counts are close (2.2-2.7 vs 2.7 per reply).
The two were run on different hardware and engines, so speed is not comparable. Content quality (truthful values) was not judged.

## Chat template finding

The server loads `chat-airi.jinja`. Compared with the model's own template (read back from the GGUF through `/props`),
the only difference is a 13-line prelude that strips `\n[Context]\n` from user messages and `\n## Instruction: Widget
Spawning` from system messages. pocagi never emits either string (`grep` over `src/`), and `/apply-template` renders a
system + user + assistant + user conversation byte-identically for both (`<|im_start|>` turns, empty `<think></think>`
added for the assistant turn). So the AIRI template is fine for pocagi and a second instance on 8092 was only used
to read the template; no eval was run on it. Using the model's own template (omit `--chat-template-file`) works equally.

## What egui needs to show the preset

The catalogue entry `lfm3-omni-local` has `engine:"openai"`, `byo:true`, `preset:true`, `localOnly:true`, `offDevice:true`,
`label:"LFM3-Omni (this computer)"`, and `config` = exactly what to pass to the worker's `load` (`baseUrl`, `modelId`,
`autoModel`, `provider:"llamacpp"`, `contextWindow`, `allowCloud:false`). The UI should: list it next to "Your own
server"; label it "runs on your own computer, chats leave the browser but stay on this machine"; show base URL and
context as editable; not show the cloud opt-in; show the readable `load()` error when the server is not running (the
text explains Chrome's Local network access prompt and the `--cors` flag). The server must be started by the user
(llama-server with `--cors` or same-origin) and, being plain http on localhost, is only reachable from a page that may
call local addresses.
