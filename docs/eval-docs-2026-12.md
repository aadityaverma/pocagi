# Documents chat: evaluation and tuning (Wave 3, lane L)

Branch `docs/l-eval`. Raw results are in `docs/eval-docs-data/`; every number below can be regenerated with the scripts listed at the end.

## 0. Read this first: model replies are dropped in the shipped app

`src/webllm_bridge.js` posts `{type:"generate", req:job.id, data:{messages, options}}`, with `req` at the top level. `src/webllm_worker.js` reads `data.req`, which is undefined, and echoes `req:null`. The bridge then discards every token because `req === running.id` fails, and `webllm.generate` resolves with stats only (`{elapsedMs, tokens, context}`) and no text. It came in with commit 776d640 ("Stage 0: key every generation"). The unit test (`test/webllm_bridge_queue.test.js`) uses a fake worker that reads `message.req`, so it passes.

Effect: with the code as it stands, every model step (choice, narrate, answer) returns empty text. My first SmolLM run showed this as "NOT IN DOCUMENTS" for every document question. I did not touch either file (not my lane). My harness patches a temporary copy of the worker (`scripts/eval_docs_build.sh`, marked EVAL-ONLY). Someone who owns the bridge should fix it, and the N/e2e lane should check a real reply end to end. All model numbers below are with that patch.

## 1. What was measured

- **Question sets.** Original 60 (25 data, 10 cell, 10 what-if, 15 document). 40 are scoreable. 20 cell/what-if questions are `gold_pending: excel` and are excluded from every score. The held-out set has 38 questions (17 data, 3 cell, 3 what-if, 10 document, 5 unanswerable), written before any tuning with gold computed independently from raw XML (`scripts/eval_docs_rawxlsx.py`, `scripts/eval_docs_heldout_gold.py`), and never used for tuning.
- **Pending-Excel list (not scored):** cell-01 to cell-10, whatif-loan-rate-9, whatif-loan-amount-60l, whatif-loan-tenure-20, whatif-loan-tenure-10, whatif-loan-income, whatif-sales-commission-7, whatif-budget-contingency-5, whatif-budget-eng-jan, whatif-inv-safety-1.5, whatif-inv-safety-2. As a diagnostic only, the engine agrees with the stored gold on 19 or 20 of them (cell-07 differs).
- **Flow.** `src/ui/eval/docs_flow.js` is a JS port of the Rust `DocsRun` machine (`docs_chat.rs`): resolve, then the choice step when undecided, then run, then narrate; or search, then answer. Same model options, the same "narrative kept only if its numbers are grounded" filter, and the same fall back to candidate 0. Differences: `cap_quotes` is not ported, and tables and charts are reduced to text for scoring.
- **Models** (WebLLM, q4f16, 4096 context, headless Chrome with WebGPU): SmolLM2-360M, Llama-3.2-1B, Qwen2.5-1.5B, plus the no-model path. One model at a time under the machine lock.
- **Metrics.** Correct = number within tolerance (data, cell, what-if) or the gold text or value in the shown answer (documents); a refusal question is correct only if the answer says it is not in the documents. Cited (strict) = a citation inside the gold range, section, or a passage holding the gold quote. Cited (lenient) = strict, or the answer is correct and a cell of the right file is cited. Data answers usually cite the workbook's own `Summary!Bxx` cell, which the strict range misses, so both are shown. Latency is the whole turn including model calls.
- **Settings.** Each question is run with only its own files enabled ("per-file") unless marked "mixed". Mixed means all fixtures enabled at once, which is the realistic setting and is reported in section 4.

## 2. Headline results (per-file, tuned)

Original 60, 40 scoreable (25 data + 15 document, 3 of which are refusals):

| run | correct | data | document | refusals | cited strict | cited lenient | latency median / p95 (ms) |
|---|---|---|---|---|---|---|---|
| no model | 32/40 | 25/25 | 7/15 | 0/3 | 27/37 | 37/37 | 1 / 30 |
| SmolLM2-360M | 33/40 | 25/25 | 8/15 | 0/3 | 27/37 | 37/37 | 855 / 1749 |
| Llama-3.2-1B | 34/40 | 25/25 | 9/15 | 1/3 | 25/37 | 35/37 | 2649 / 8809 |
| Qwen2.5-1.5B | 37/40 | 25/25 | 12/15 | 1/3 | 27/37 | 37/37 | 3870 / 16784 |

Held-out, 38 questions (33 answerable and 5 refusals; the category columns are the eval's own grouping):

| run | correct | data | cell | what-if | document | refusals | cited strict | latency median / p95 (ms) |
|---|---|---|---|---|---|---|---|---|
| no model | 24/38 | 11/19 | 2/3 | 2/3 | 9/13 | 1/5 | 27/33 | 1 / 21 |
| SmolLM2-360M | 21/38 | 11/19 | 2/3 | 2/3 | 6/13 | 1/5 | 27/33 | 1059 / 1921 |
| Llama-3.2-1B | 23/38 | 11/19 | 2/3 | 2/3 | 8/13 | 1/5 | 25/33 | 4010 / 14493 |
| Qwen2.5-1.5B | 28/38 | 12/19 | 2/3 | 2/3 | 12/13 | 5/5 | 26/33 | 6448 / 25832 |

Model-call time is 94 to 98 percent of every model turn; resolve, run and search together take well under 100 ms. Per step medians (tuned, original 60): SmolLM choice 540 ms, narrate 680 ms, answer 872 ms; Llama 2040 / 2163 / 3180 ms; Qwen 2462 / 2931 / 5356 ms.

### Per-model recommendation

- **Qwen2.5-1.5B** is the only model that handles documents: 12/15 on the original set and 12/13 answerable plus 5/5 refusals on held-out. It is the recommended default where the device can afford about 4 to 6 s per answer (p95 17 to 26 s). Its two remaining misses on the original set are wrong values read from tables (Pro storage "25 GB", the marketing spend).
- **Llama-3.2-1B** is a middle option: 2.6 s median, but 9/15 on documents and one refusal in eight. Not recommended over Qwen unless memory forces it.
- **SmolLM2-360M** is the speed tier (under 1 s) and is fine for spreadsheet questions, where the resolver does the work (25/25 on data). It cannot be trusted with documents (it reads the wrong table cell, and it never refuses). Use it with the cosine gate below and with the "show the passage" fallback for documents.
- **No model** is correct on every data question in the original set because the resolver and the engine do the work. For documents it shows the top passage and never refuses.
- Data and number questions do not need the model to choose or to word the answer. The best value for a small model is the document answer.

## 3. Before and after tuning

Baseline = the code at the start of the lane, tuned = after the changes in section 5. The held-out set was never used to choose a change.

| run | original 60 (40) before | after | held-out (38) before | after |
|---|---|---|---|---|
| no model | 32 | 32 | 21 | 24 |
| SmolLM2-360M | 27 | 33 | 16 | 21 |
| Llama-3.2-1B | 26 | 34 | 20 | 23 |
| Qwen2.5-1.5B | 31 | 37 | 24 | 28 |

Latency fell at the same time, mostly because the model no longer rewrites the fence: SmolLM 2233 to 855 ms median, Llama 5786 to 2649, Qwen 6755 to 3870.

### Held-out drop vs the tuned set

| run | original 60 (tuned) | held-out (tuned) | drop |
|---|---|---|---|
| no model | 80% | 63% | 17 points |
| SmolLM2-360M | 83% | 55% | 28 points |
| Llama-3.2-1B | 85% | 61% | 24 points |
| Qwen2.5-1.5B | 93% | 74% | 19 points |

The held-out set is harder in different ways (see section 6), so part of the drop is simply difficulty, but part is overfitting: the resolver gains on the original 60 were bigger than on the held-out set. The data failures on held-out are resolver misses on question shapes the 60 did not have (counting orders versus summing, "lowest unit cost", "average units per order", a department name that is also a column value). Caveat: the held-out set was written by the same author as the tuned set's analysis, so its phrasing is not independent of mine; a truly independent set would likely drop more.

## 4. Mixed corpus (all fixtures enabled at once)

Lane N's browser tests showed that with workbooks and documents loaded together, document questions were answered from a workbook ("what interest do they charge if we pay late?" returned the loan model's interest rate; doc-09 went to a budget table), and a file named in the question did not narrow the search. Both are fixed (section 5). The eval now has a `--mixed` flag for the Node and browser runners.

No-model, mixed corpus:

| set | before fix | after fix | per-file (for comparison) |
|---|---|---|---|
| original 60 (40) | 29/40 (doc 5/15, data 24/25) | 31/40 (doc 7/15, data 24/25) | 32/40 |
| held-out (38) | 22/38 | 22/38 | 24/38 |

With models, mixed corpus, after the fix (browser runs, same prompts):

| run | original 60 (40) | held-out (38) | document questions (original / held-out) | refusals (original / held-out) | latency median / p95 (ms), original |
|---|---|---|---|---|---|
| SmolLM2-360M | 33/40 | 17/38 | 9/15 / 4/13 | 0/3 / 0/5 | 797 / 1677 |
| Qwen2.5-1.5B | 36/40 | 22/38 | 12/15 / 9/13 | 1/3 / 3/5 | 2569 / 6406 |

Compared with per-file, Qwen loses one question on the original set (37 to 36) and six on held-out (28 to 22): with every file enabled, held-out document questions meet competing workbook candidates and the model chooses less reliably, and its refusals fall from 5/5 to 3/5 because the search now finds something loosely related in a workbook. SmolLM2 loses four on held-out. Llama was not run mixed (lock time). The mixed setting is the realistic one, so these are the numbers to plan around; the per-file tables in section 2 are an upper bound. Held-out mixed failures were not used to tune anything.

Still wrong in the mixed setting: data-20 ("which item do we have the most money tied up in?") ties a sales and an inventory candidate and is left for the model; doc-15 ("marketing spend in the quarter") is a real ambiguity, because both the budget workbook and the Q3 report talk about marketing. The per-file results are unchanged by the routing fix (the Node no-model run is identical before and after: 32/40 and 24/38).

## 5. Tuning changes (all from the original 60 only)

Resolver (`src/docs/query/`):
1. A decimal point no longer ends a what-if clause ("at 9.5% interest" kept its number). "at N" and "at a N% rate" now count as a change phrase.
2. A percent value cannot replace a cell holding a large non-percent figure unless the phrase is a relative change.
3. A what-if whose output clause is a pronoun ("what would it be") scores slightly higher.
4. A change with no comma before the question ("if I choose a 10 year tenure what is the monthly EMI") splits at the question word. "furthest over budget" reads as a maximum of the variance.
5. A proper noun that appears in no workbook ("the Paris region") is no longer matched to something else. With documents enabled it goes to search; with none, the resolver asks which sheet or label was meant.
6. Mixed corpus: a cell or table candidate that explains less than 60% of the question's content words, with a score under 0.55, loses to a document passage that holds at least as much of the question (and at least half of it). A clear gap decides for the document; a tie puts search first and leaves the choice open.
7. A file name in the question (with extension, or a two-word stem such as "sales ledger", or a one-word stem next to words like file or sheet) restricts everything to that file. The search candidate keeps the user's original text.

Prompts (`src/ui/prompt.js`), with unit tests and the injection fence unchanged:
- **Narrate**: the system text now forbids repeating the result block or writing "DOCUMENT" or "Facts", and carries one worked example. On SmolLM, narrations clean of fence text rose from 6/45 to 38/45, and answers shown to the user from 3/45 to 34/45 (grounded numbers 38 to 41 of 45).
- **Choice**: option 0 is labelled "best guess" and the model is told to keep it unless another option is clearly better. Baseline SmolLM picked option 1 for 44/44 checked items where the resolver's candidate 0 was right, losing 6 to 7 of 25 data questions in each model. With the prior it keeps option 0 in 44/44. The cost is that SmolLM now ignores the options: on items where the gold was moved to option 1 it still picks 0 (0/44). Since the resolver's top candidate was right in all 44 checked items, this is a net win, but it means the model choice does nothing when the resolver is wrong. Llama and Qwen variant runs were not completed (the Llama run hung under load and I dropped it); the end-to-end runs above are their evidence.
- **Answer** variants (stricter wording, a table-row reader, a few-shot refusal) did not beat the shipped prompt on SmolLM (10/15 against 8 to 10/15) so the answer prompt is unchanged. Small models cannot refuse by prompting alone.

## 6. Failure categories (tuned, after the changes)

| category | examples | what fixes it |
|---|---|---|
| Choice step overrides the right candidate (fixed by the prior) | data-08, -09, -15, -20, -23, -24 baseline | done |
| Model echoes the fence ("DOCUMENT", "Facts") in the narration | baseline, all three models | done |
| Wrong value read from a table passage | doc-02 (Pro storage, 25 GB instead of 2,000 GB), doc-03, doc-15 | a table-row reader (tried, no gain on 360M), a bigger model |
| Cannot refuse | refusals 0/3 to 1/3 (original), 1/5 to 5/5 (held-out; Qwen only) | a relevance floor before the answer step (section 7) |
| Wrong measure or aggregation (held-out) | "number of orders" answered with revenue, "lowest unit cost" with a quantity sum, "average units per order" | resolver measure matching for counts and averages; not tuned on purpose |
| Entity versus column ambiguity (held-out) | "Finance over budget" answered with the total budget | resolver |
| Search returns a workbook card for a document question (mixed) | doc-15 | restrict search to documents when routed to doc |
| No-model document answers | the top passage is shown, never a refusal | needs a model or a floor |

## 7. Search: BM25 versus hybrid (BM25 + bge-small + RRF)

Node, with bge-small q8 through onnxruntime-node (the same model, pooling and prefix as the browser embedder). The corpora are tiny, about 10 to 15 chunks per file, so recall@3 is easy on the original questions. I added 16 paraphrased questions with little word overlap to make the test meaningful, plus 12 off-topic negatives.

| set | arm | recall@1 | recall@3 | MRR | n |
|---|---|---|---|---|---|
| original document questions | BM25 | 0.80 | 1.00 | 0.88 | 10 |
| | semantic only | 1.00 | 1.00 | 1.00 | 10 |
| | hybrid | 0.80 | 1.00 | 0.90 | 10 |
| held-out document questions | BM25 | 0.90 | 1.00 | 0.95 | 10 |
| | semantic only | 0.90 | 1.00 | 0.95 | 10 |
| | hybrid | 1.00 | 1.00 | 1.00 | 10 |
| paraphrases | BM25 | 0.44 | 0.44 | 0.45 | 16 |
| | semantic only | 0.63 | 0.94 | 0.79 | 16 |
| | hybrid | 0.63 | 0.88 | 0.75 | 16 |
| pooled | BM25 | 0.67 | 0.75 | 0.71 | 36 |
| | semantic only | 0.81 | 0.97 | 0.89 | 36 |
| | hybrid | 0.78 | 0.94 | 0.86 | 36 |

Verdict: the embeddings earn their 32 MB, but only for paraphrased questions: recall@3 goes from 0.44 (BM25) to 0.88 (hybrid) there, and 0.75 to 0.94 pooled. On questions that reuse the document's words BM25 alone is already at 1.00, so with no embedder the app still works for most users. Equal-weight RRF is slightly behind semantic-only on the pooled set (0.94 against 0.97 recall@3); doubling the semantic weight did not change recall@3. With a corpus this small I would not change the fusion; revisit it on a real corpus.

### Cosine floor

Top-1 cosine of the best chunk for the question:

| class | n | min | p10 | median | max |
|---|---|---|---|---|---|
| answerable | 36 | 0.469 | 0.540 | 0.624 | 0.748 |
| unanswerable | 18 | 0.392 | n/a | 0.519 | 0.699 (p90 0.622) |

| floor | answerable kept | unanswerable refused |
|---|---|---|
| 0.47 | 100% | about 39% |
| 0.50 | 94% | 39% |
| 0.54 | 89% | 72% |

Recommended floor: **0.50** as the safe default (loses 1 in 17 answerable questions, never an easy one), **0.54** if you would rather refuse more (balanced accuracy 0.81). A floor only catches off-topic questions. Near-topic unanswerable ones score high ("who is the CEO of Acme Cloud" 0.70, "Q3 offsite attendance" 0.62, "Platinum plan price" 0.59), so the answer step still has to refuse, and only Qwen did so reliably. The negative sample is small (18) and the Node embedder differs slightly from the browser's WASM one, so check the floor against the browser embedder before hard-coding it.

## 8. Caveats

- The harness is not the Rust app: `cap_quotes` is not ported, tables and charts are scored as text, and the model call comes from the browser bridge with the worker patch described in section 0.
- Temperature is 0.2 for answers, so repeated runs differ by about one question. A 1-question difference is noise (SmolLM documents 9, then 8).
- The held-out set shares an author with the tuning analysis. I also looked at a handful of held-out failures while preparing this report, after the tuning was finished and frozen; nothing was changed after that.
- The Llama prompt-variant run hung under load and was dropped; the choice and answer variants were tested on SmolLM only.
- The mixed model runs and the per-file model runs use the same code. Per-file model runs were made before the mixed-corpus resolver change. The Node no-model per-file results are identical before and after it, so I did not rerun them.
- Excel was not automated. Pending questions are a diagnostic only.

## 9. Reproduce

- `node scripts/eval_docs.mjs nomodel [--mixed] --tag T`, `report <file> --detail`, `compare <files>`, `latency <files>`, `search`.
- `scripts/eval_docs_build.sh` builds the browser bundle into `web_demo/` (gitignored); then `~/egui-wt/heavy-locked.sh node scripts/eval_docs_browser.mjs --model <id|none> --tag T [--mixed] --sets main,heldout`.
- `scripts/eval_docs_prompts.mjs capture | run | score` for the prompt variants.
- Tests: `test/docs_l_*.test.js`.
