# Link-type reliability, measured

How often can a small local model actually produce what a choice link or a field link
needs? Measured, not estimated — an earlier estimate that choice links "should work
well" was wrong, and wrong in the optimistic direction.

**Setup:** `SmolLM2-360M-Instruct` q4f16, greedy decoding, no repetition penalty,
in-browser wasm. Ten trials each, prompts taken from the example corpus rather than
invented. Choice budget 12 tokens, field budget 260.

## Choice links — model picks one label from a closed set

| Outcome | Count | Meaning |
|---|---|---|
| exact | **2/10** | Replied with one label and nothing else |
| recoverable | 3/10 | Exactly one label appeared inside prose, so routing can still resolve it |
| invalid | 5/10 | No label at all, or several |

Routable with a permissive matcher: **5/10**. Clean: **2/10**. Latency 0.5–1.6 s.

Failures are not near-misses. The model echoes its input or its instructions:

```
prompt: "The food was cold and late."   options: positive | negative
reply:  "The food was cold and late."

prompt: "Which pasta is better for a red sauce?"   options: penne | orzo
reply:  "Reply with one of those words only. No punctuation,"

prompt: "What's the most difficult pasta to make?"  options: rigatoni | linguini
reply:  "The most difficult pasta to make is probably spaghetti alla"
```

The last one ignores the closed set entirely and invents an option.

## Field links — model fills several named keys

| Outcome | Count | Meaning |
|---|---|---|
| exact | **2/10** | A JSON object with exactly the requested keys |
| truncated | 1/10 | Valid JSON began but never closed, even at 260 tokens |
| invalid | 7/10 | No JSON at all, or unparseable |

Clean: **2/10**. Latency 1.3–12.7 s.

Seven of ten replies contain no JSON whatsoever — the model answers in prose. Raising
the budget from 110 to 260 tokens changed almost nothing, so this is refusal to emit
structure, not truncation:

```
fields: primary, secondary      reply: "A sunset is a beautiful event that occurs when…"
fields: pro, con                reply: "Yes, we should use WebAssembly."
fields: subject, verb, object   reply: "Split this into parts: the cat sat on the mat"
```

## Field links, per-field instead of per-object

Asking for the whole object scored 2/10. Asking for **one field at a time** --
N small generations, each for a single value -- was measured on the same ten
cases:

| measure | per-object | per-field |
|---|---|---|
| cases with every field filled (automated) | 2/10 | 7/10 |
| cases genuinely usable (inspected) | 2/10 | **3-4/10** |
| individual fields filled | — | 19/25 |
| latency per case | 1.3-12.7 s | 9.8-53.0 s |

The automated figure flatters it, and the gap is worth stating plainly: a check
for "non-empty, short, not the question echoed back" passes plenty of junk.
Reading the values shows the real rate is closer to 3-4/10:

```
authors.scifi  = "The most popular authors in each category are:"   preamble, not an answer
book.title     = "The Martian Chronicles by Asimov."
book.author    = "The Martian Chronicles by Asimov."                the same value twice
meals.dinner   = "- Apple for breakfast"                            answers the wrong field
pros.con       = "Yes"                                              not a con
```

Two failure shapes were mechanical rather than cognitive and are now repaired in
`clean_field_value`: a bullet marker (`- Breakfast: Apple`) and a restated label
in spaced form (`Battle 1: Gettysburg`). The rest -- answering the wrong field,
repeating one value across fields, emitting a preamble -- are the model not
tracking which field it was asked for, and no post-processing fixes that.

So per-field extraction roughly doubles the usable rate at four to five times
the latency. It makes field links worth offering; it does not make them
dependable.

## What this means for a flow engine

Both link types land at **20 % clean**, worse than the 50 % measured for the widget
DSL. The two are not equally salvageable, though, and that asymmetry is the useful
finding:

- **Choice links are rescuable.** The output space is a closed set, so a permissive
  matcher that looks for any single label inside the reply lifts 20 % to 50 %. Add a
  deterministic fallback — take the first label, or re-ask once naming the options
  again — and a flow can always proceed. A wrong branch is recoverable; a stalled flow
  is not.
- **Field links are not rescuable cheaply.** There is no closed set to match against,
  and 7/10 replies contain no structure at all, so there is nothing to repair. Field
  links need either a materially larger model or constrained decoding, and
  transformers.js offers no grammar support today.

Practical consequence: a flow engine on a 360M model should treat choice links as
usable with fallbacks, and treat field links as best-effort — a flow that depends on a
field link succeeding first time will mostly fail.

Latency also separates them: choice is roughly 1 s, field 1.3–12.7 s. Choice links are
cheap enough to retry; field links are not.
