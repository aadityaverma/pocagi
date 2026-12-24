# Mobile tier runs (M1)

Device runs record what the model said; scoring happens afterwards with the same code everywhere:

    npm run validate:tier -- bench/mobile-runs/ --json bench/mobile-<date>.json

One JSON object per line (`.jsonl`). Lines starting with `//` are comments.

| Field | Kind | Meaning |
|---|---|---|
| `tier` | all | `T1` or `T2` (from `pocagiDevice.choose()`) |
| `model` | all | model id as loaded, e.g. `LFM2.5-350M-q4f16_1-MLC` |
| `device` | all | optional, e.g. `pixel-7a-chrome-131` |
| `promptId` | all | an id from `DEVICE_UI_PROMPT_IDS` or `DEVICE_TOOL_PROMPTS` (`src/mobile/validate_outputs.js`) |
| `kind` | all | `ui` (Generative UI turn) or `tool` (Agent turn) |
| `profile` | ui | the catalog profile the turn was constrained with (default `full`) |
| `raw` | ui | the model's reply text, exactly as generated |
| `finish`, `elapsedMs`, `tokens` | ui | from the engine's chat() result |
| `toolCalls`, `expectTool` | tool | the engine's `toolCalls` and the tool a correct answer calls first |

A UI turn passes when `raw` is strict JSON and valid against the reply schema; a tool turn passes
when the expected tool is called with valid arguments. Below 90%, Generative UI / the Agent is
turned off for that tier and model. `test/fixtures/mobile/recorded_sample.jsonl` is a synthetic
example (hand-written, not model output).
