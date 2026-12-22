# UI node contract (v1 + v2 + v3 visualisations)

The single contract between the model, the JS harness (`pocagi/src/ui/`) and the
Rust renderer (`egui_demo_app/src/apps/ui_nodes/`). Both validators must produce
identical output for every case in `pocagi/test/fixtures/ui_nodes_cases.json`.

## Reply shape

A JSON array of at most **6** nodes. The first node is a `text` node. When decoding is
constrained the grammar additionally requires the second node to be an interactive widget
(anything except `text`/`heading`); the validator itself accepts a lone `text` node. Every node
is an object whose **first key is `type`**. Key order is fixed (the grammar emits it
in this order).

| type | fields (in order) | limits |
|------|-------------------|--------|
| `text` | `md` | md <= 200 chars, markdown subset below |
| `heading` | `md` | <= 60 chars |
| `badge` | `label`, `color` | label <= 24; color in `gray red orange yellow green blue purple` |
| `checklist` | `items: [{label, checked}]` | 1..8 items, label <= 60 |
| `checkbox` | `label`, `checked` | label <= 60 |
| `slider` | `label`, `min`, `max`, `value` | numbers |
| `combo` | `label`, `options: [string]`, `selected` | 1..6 options |
| `button` | `label` | label <= 40 |
| `progress` | `label`, `value` | value 0..1 |
| `link` | `label`, `url` | url must be http(s) |
| `section` | `title`, `open`, `children: [node]` | 1..4 children, **no nested `section`** |
| `switch` | `label`, `checked` | label <= 60 |
| `radio` | `label`, `options`, `selected` | same rules as `combo` |
| `number` | `label`, `value`, `min`, `max`, `unit` | unit <= 8 (may be empty) |
| `input` | `label`, `value`, `hint`, `kind` | value <= 120, hint <= 60 (both may be empty); kind in `text multiline password` |
| `color` | `label`, `value` | value `#rrggbb` |
| `date` | `label`, `value` | value `YYYY-MM-DD`, a real calendar date, year 1900..2100 |
| `rating` | `label`, `value` | integer 0..5 |
| `sortable` | `label`, `items: [string]` | 1..8 items, each <= 40 |
| `divider` | (none) | |
| `spinner` | `label` | <= 40 |
| `callout` | `kind`, `md` | kind in `info success warning error`; md <= 160 |
| `stat` | `label`, `value`, `delta`, `trend` | label <= 30, value <= 16, delta <= 12 (may be empty); trend in `up down flat` |
| `kv` | `items: [{key, value}]` | 1..8 items; key <= 30, value <= 60 |
| `table` | `columns: [string]`, `rows: [[string]]` | 2..4 columns (<= 20 chars); 1..6 rows; cells <= 40 |
| `tabs` | `tabs: [{title, md}]` | 1..4 tabs; title <= 24, md <= 160 |
| `tree` | `title`, `items: [{label, children: [string]}]` | 1..6 items, label <= 40; 0..6 children each <= 40 |
| `code` | `lang`, `code` | lang in `rust python javascript json bash html sql text`; code <= 300 |

| `chart` | `title`, `x_label`, `y_label`, `series: [{name, style, points: [[x,y]]}]` | title <= 40; labels <= 24 (may be empty); 1..4 series; name <= 24; style in `line step area scatter`; 2..32 points (1.. for scatter) |
| `bars` | `title`, `y_label`, `bars: [{label, value}]` | 1..16 bars; label <= 20 |
| `boxplot` | `title`, `y_label`, `boxes: [{label, min, q1, median, q3, max}]` | 1..8 boxes; label <= 20 |
| `band` | `title`, `x_label`, `y_label`, `name`, `points: [[x, mean, spread]]` | 2..32 points; name <= 24 |
| `heatmap` | `title`, `x_labels`, `y_labels`, `values: [[n]]` | <= 12 x 12; labels <= 12 chars |
| `timeline` | `title`, `rows: [{label, segments: [{start, end, state}]}]` | 1..6 rows; 1..8 segments; label <= 20; state <= 16 |
| `graph` | `title`, `directed`, `layout`, `nodes: [{id, label}]`, `edges: [{from, to, label}]` | 2..20 nodes (id <= 12, label <= 20); 0..40 edges (label <= 12, may be empty); layout in `force tree grid circle random` |
| `cfg` | `title`, `blocks: [{id, code: [string]}]`, `edges: [{from, to, kind}]` | 2..8 blocks (id <= 10); 1..6 lines each <= 40; 0..14 edges; kind in `next true false` |
| `bubbles` | `title`, `items: [{label, value, group}]` | 2..16 items; label <= 16; group <= 12 (may be empty) |

`section` children may be any node except `section`.

## Markdown subset (`text.md`, `heading.md`)

`**bold**`, `*italic*`, `==highlight==`, `` `code` ``, `~~strike~~`. Emoji pass
through untouched. Anything else (links, lists, headers) is literal text. An
unmatched marker is literal text. `\n` is a line break. No nesting of markers.

## Deterministic layer (`validate`)

Input: the raw model text. Output: `{ nodes, issues }` where `issues` is a sorted,
de-duplicated list of codes. Rules, applied in this order:

1. **Parse.** Strip a code fence if present; take the first top-level JSON array
   found in the text (prose before/after is ignored). A bare object is wrapped
   in an array. If it does not parse, **salvage**: keep every complete leading
   top-level object of the array (issue `salvaged`). If nothing survives, return a
   single `text` node containing the trimmed raw text (issue `parse_failed`).
2. **Unknown type / non-object** -> dropped (`unknown_type`).
3. **Placeholder strings** (see below) in a `label`, `title`, `md`, a checklist
   item label, or a combo option -> the node is dropped (`placeholder`); for
   checklist items / combo options only the item is dropped, and the node is
   dropped if none remain.
4. **Empty** (blank md/label/title, no items/options/children) -> dropped (`dropped_empty`).
5. **Clamping.** `progress.value` into [0,1]; `slider`: if `min > max` swap, if
   `min == max` set `max = min + 1`, clamp `value` into [min,max] (all `clamped`);
   non-finite numbers count as 0.
6. **Combo.** De-duplicate options (keep first), cap at 6 (`truncated`); if
   `selected` is not in options set it to `options[0]` (`selected_fixed`).
7. **Caps.** checklist items cap 8, section children cap 4 (`truncated`);
   a `section` child of a `section` is dropped (`nested_section`); children
   are validated by the same rules; a section left with no children is dropped.
8. **Links.** `url` not starting with `http://` or `https://` -> node dropped (`bad_url`).
9. **Order.** If the first surviving node is not `text` but a `text` node exists,
   move the first `text` node to the front (`reordered_text`).
10. **Duplicates.** A node deep-equal to an earlier one is dropped (`duplicate`); applied to
    top-level nodes (before the order step) and to a section's children (before its cap check).
11. **Top-level cap.** Keep the first 6 nodes (`too_many_nodes`).

Text fields are trimmed. Over-long text is truncated to its limit (`truncated`).
Lengths count Unicode code points (Rust `chars()`, JS `Array.from`).

Clarifications (added while implementing the JS side; Rust must match):

- **Non-number** (or non-finite) `min`/`max`/`value` -> `0`, silently. A non-boolean
  `checked`/`open` -> `false`, silently. `clamped` is raised only when a *number* was moved.
- **Badge** `color` not in the enum -> `gray` (`clamped`).
- **Checklist / combo** filtering happens before capping: drop placeholder/blank
  items (`placeholder` / `dropped_empty`), then cap (`truncated`). Combo options are
  de-duplicated silently before the cap. A non-array / empty `items`/`options`/`children`
  -> node dropped (`dropped_empty`).
- **Link** `url` longer than 200 code points -> `bad_url`.
- **Wrapper object**: `{"nodes":[...]}` (no `type` key) is unwrapped, also while salvaging.
- **Nothing survives** (no nodes after validation, or nothing parseable): return a
  single `text` node holding the trimmed raw reply and add `parse_failed`
  (kept alongside any other issues raised). An empty/blank raw reply yields no nodes
  and no `parse_failed`.

### Placeholder test

Case-insensitive, after trimming. A string is a placeholder if it equals one of:
`string`, `label`, `text`, `item`, `option`, `example`, `placeholder`, `todo`, `...`,
`…`, `xxx`, `tbd`, `n/a`, `lorem ipsum`; or matches `^(item|option|label|text|name|title|value)\s*\d+$`
(a number is required, so a bare `Name`, `Title` or `Value` is a normal label); or
contains `lorem ipsum`, contains `{{` or `}}`, contains an HTML tag (regex
`</?[a-z][a-z0-9]*(\s[^>]*)?>`, case-insensitive), or is wrapped in `<...>` / `[...]` / `{...}`.

## Issue codes

`salvaged parse_failed unknown_type placeholder dropped_empty clamped truncated
selected_fixed nested_section bad_url reordered_text too_many_nodes duplicate`

## Streaming

Tokens are raw JSON text. While streaming, the UI shows the prose of the first
`text` node (the `md` string, JSON-unescaped, as far as it has arrived).
Widgets render only after the generation finishes and `validate` runs.

## Rust <-> JS boundary

`webllm.generate(messagesJson, onToken, optionsJson?)` where
`optionsJson = {"ui":"json","constrain":true,"temperature":0.3,"maxTokens":400}`.
With `ui:"json"` the harness prepends the system prompt itself; `messages` carry
only `user`/`assistant` turns. `constrain:false` disables the grammar/schema
(for the eval's "off" arm). `webllm.uiSystemPrompt()` returns the prompt text
for display. Omitting `optionsJson` keeps today's behaviour (plain chat / 7-tag DSL).

## v2 node rules

Applied by the same pipeline (steps above) with these per-type rules. "Text field"
means: trimmed, truncated to its limit (`truncated`), blank -> node dropped
(`dropped_empty`), placeholder -> node dropped (`placeholder`).

- **switch** - as `checkbox`.
- **radio** - exactly the `combo` rules (de-dup, cap 6, `selected` fixed).
- **number** - `label` text field; `min`/`max`/`value` exactly as `slider`; `unit`
  trimmed and cut to 8 code points (silently), non-string -> `""`.
- **input** - `label` text field. `value` and `hint` are trimmed and cut to their
  limits (`truncated`); a *placeholder* value/hint is blanked (`placeholder`), the
  node is kept. Non-string -> `""`. `kind` not in the enum -> `text` (`clamped`).
- **color** - `label` text field; `value` must match `^#[0-9a-fA-F]{6}$` after
  trimming, else the node is dropped (`bad_value`); valid values are lower-cased silently.
- **date** - `label` text field; `value` must be `YYYY-MM-DD`, a real date (leap
  years honoured), year 1900..=2100, else dropped (`bad_value`).
- **rating** - `label` text field; `value` non-number -> 0; rounded to nearest
  integer (half away from zero), then clamped into 0..=5 (`clamped` only when the
  *rounded* value was outside the range).
- **sortable** - `label` text field; items: text fields (blank/placeholder items
  dropped with the usual issues), de-duplicated silently, capped at 8
  (`truncated`); none left -> dropped.
- **divider** - always valid. Extra keys ignored.
- **spinner** - `label` text field (limit 40).
- **callout** - `kind` not in the enum -> `info` (`clamped`); `md` text field (limit 160).
- **stat** - `label`, `value` text fields (placeholder test applies); `delta`
  trimmed/cut to 12 (silently), non-string -> `""`; `trend` not in the enum ->
  `flat` (`clamped`).
- **kv** - items must be objects; key and value are text fields (a bad item is
  dropped with the usual issue, the node survives while any item remains);
  cap 8 (`truncated`); none left -> dropped (`dropped_empty`).
- **table** - each column is a text field; a placeholder/blank column drops the
  whole node. Columns cap 4 (`truncated`); fewer than 2 survive -> dropped
  (`dropped_empty`). Each row must be an array; cells are trimmed, cut to 40
  (`truncated`), non-string -> `""`, a placeholder cell is blanked (`placeholder`).
  A row is padded with `""` or cut to exactly `columns.len()` (cut -> `truncated`;
  padding silent). All-blank rows are dropped (`dropped_empty`). Rows cap 6
  (`truncated`); none left -> dropped.
- **tabs** - each tab needs a title and md (text fields; a bad tab is dropped);
  duplicate titles dropped silently (keep first); cap 4 (`truncated`); none -> dropped.
- **tree** - `title` text field; each item `label` is a text field (a bad item is
  dropped); its `children` are text fields (bad ones dropped), de-duplicated
  silently, cap 6 (`truncated`); items cap 6 (`truncated`); none left -> dropped.
- **code** - `lang` not in the enum -> `text` (`clamped`). `code` is trimmed of
  trailing whitespace only, must be non-blank (`dropped_empty`), cut to 300
  (`truncated`). The placeholder test is **not** applied to `code` (braces and
  tags are legitimate there).

### Stat formulas (A6)

A `stat` may carry an optional `formula` (not in the constrained-decoding grammar;
models do not emit it yet, shares and sheet-to-app do), e.g.
`"=PMT(rate/12, years*12, -amount)"`. Names are the slugged labels of the reply's
`slider` and `number` nodes (`Interest rate (%)` -> `interest_rate`, repeats get
`_2`). Rules, identical in `deterministic.js` and `validate.rs` (golden cases in
`ui_nodes_cases.json`, evaluator cases in `ui_formula_cases.json`): <= 200 chars,
<= 120 tokens, nesting <= 8, numbers / `%` / `+ - * / ^` / comparisons, functions
PMT FV PV NPER SUM AVERAGE MIN MAX ABS ROUND SQRT POWER EXP LN MOD IF with their
argument counts, no strings, cell references or volatile functions. A formula that
fails is removed (the stored `value` stays) and `bad_formula` is raised. Inputs
are never formulas, so cycles cannot be written. Viewers recompute on every input
change and show `#DIV/0!` / `#NUM!` / `#VALUE!` plus a short reason inline.

### New issue codes

`bad_formula` - a stat's formula failed the rules above and was removed.

`bad_value` - a value that cannot be repaired (color, date) and dropped the node.

### Profiles (harness only, not part of the Rust contract)

The harness can restrict a reply to a subset of node types (`core` = the original
11, `full` = all 28) when building the schema and prompt. The validator always
accepts every type.

When decoding is constrained, the node that follows the leading `text` must be an
*interactive* type: anything except `text heading divider spinner badge callout`.

## v3 visualisation node rules

`title` is always a text field (blank -> `dropped_empty`, placeholder -> `placeholder`, node dropped).
Axis/label strings (`x_label`, `y_label`, `group`, edge `label`) are optional: trimmed, cut to the
limit silently, non-string -> `""`, a placeholder blanked (`placeholder`). A *number* means a JSON
number that is finite; anything else is "not a number". Dropped list entries raise `dropped_empty`
unless stated; caps raise `truncated`. Every node is dropped (`dropped_empty`) if nothing survives.

- **chart** - `series`: each needs a `name` text field (bad -> series dropped), `style` not in the
  enum -> `line` (`clamped`), `points`: each point must be an array whose first two entries are
  numbers (extras ignored) else dropped; cap 32 points; a series left with fewer than 2 points
  (1 for `scatter`) is dropped; cap 4 series. Points keep their order (parametric curves).
- **bars** - a bar needs a label text field (limit 20) and a number `value` else it is dropped; cap 16.
- **boxplot** - a box needs a label text field and numbers `min q1 median q3 max` else dropped;
  the five numbers are sorted ascending (`clamped` if that changed anything); cap 8.
- **band** - `name` text field; a point is an array whose first three entries are numbers
  `[x, mean, spread]` else dropped; a negative spread becomes its absolute value (`clamped`);
  cap 32; fewer than 2 points -> node dropped.
- **heatmap** - `values` is an array of arrays; a row that is not an array is dropped; a
  non-number cell becomes `0` silently; width = the longest row, at most 12 (rows cut to 12 ->
  `truncated`); shorter rows are padded with `0`; at most 12 rows (`truncated`); no rows -> dropped.
  `x_labels` / `y_labels`: strings trimmed and cut to 12, then padded with `""` or cut to exactly the
  width / row count, silently; non-array -> all `""`.
- **timeline** - a row needs a label text field and >= 1 valid segment else dropped; a segment needs
  numbers `start`, `end` and a `state` text field (limit 16) else dropped; `end < start` are swapped
  (`clamped`); `end == start` -> segment dropped; cap 8 segments, 6 rows.
- **graph** - `directed` non-boolean -> `false`; `layout` not in the enum -> `force` (`clamped`).
  A node needs an `id` text field (limit 12); a blank `label` becomes the id, otherwise trimmed and
  cut to 20; duplicate ids are dropped silently; cap 20 (`truncated`); fewer than 2 -> dropped.
  An edge needs `from` and `to` naming surviving node ids (else dropped); duplicate (from, to)
  pairs are dropped silently; self-loops are kept; cap 40 (`truncated`).
- **cfg** - a block needs an `id` text field (limit 10) and >= 1 non-blank code line (lines trimmed
  on the right only, cut to 40 `truncated`, blank lines dropped silently, cap 6 -> `truncated`), else
  dropped; duplicate ids dropped silently; cap 8; fewer than 2 -> dropped. An edge needs known `from`
  and `to`, `kind` not in the enum -> `next` (`clamped`), duplicate (from, to, kind) dropped silently;
  cap 14. The first block is the entry. The placeholder test is **not** applied to code lines.
- **bubbles** - an item needs a label text field (limit 16) and a number `value` > 0 else dropped;
  duplicate labels dropped silently; cap 16; fewer than 2 -> dropped.

### Profiles (harness)

`core` (11), `full` (the 28 non-visualisation nodes), `viz` (core + the 9 above = 20) and `all`
(all 37). The Rust validator accepts every type regardless of profile.
