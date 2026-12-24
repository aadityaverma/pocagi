# Visualisation element map

Sources: [`egui_plot`](https://github.com/emilk/egui_plot) (0.36, the release for egui 0.35),
[`egui_graphs`](https://blitzarx1.github.io/egui_graphs/) (0.31), [`egui-cfg`](https://github.com/teabound/egui-cfg)
(MIT, egui 0.33 only, so **vendored and ported** to egui 0.35 as `app/src/apps/ui_nodes/cfg_view.rs`),
and Rerun's [`plots`](https://github.com/rerun-io/rerun/tree/main/examples/python/plots) and
[`graphs`](https://github.com/rerun-io/rerun/tree/main/examples/python/graphs) examples as the
checklist of visualisations worth supporting.

Build: crates.io `egui_plot`/`egui_graphs` depend on the *registry* egui, so the workspace
`[patch.crates-io]` points every egui crate at the pinned upstream commit (one egui in the build; verified
with `cargo tree -d`). `build.sh` sets `--cfg getrandom_backend="wasm_js"` for
`egui_graphs` -> `rand` 0.9 -> `getrandom` 0.3 on wasm.

## Rerun plots example -> nodes

| Rerun | what it shows | node | egui piece |
|---|---|---|---|
| `BarChart` (gaussian) | bars over categories / bins | `bars` | `egui_plot::BarChart` |
| `Scalars` + `SeriesLines` (parabola) | a curve | `chart` series `style:"line"` | `Line` |
| trig (sin, cos) | several named series on one axis | `chart` with 2-4 series | `Line` + legend |
| spiral | parametric x/y curve | `chart` (points are (x, y), not sorted) | `Line` |
| classification | scatter of classes + a decision line | `chart` series `style:"scatter"` + `"line"` | `Points` + `Line` |
| `SeriesPoints` | markers only | `chart` series `style:"scatter"` | `Points` |
| step / filled series | stepped or filled | `chart` series `style:"step"` / `"area"` | `Line` (step) / `FilledArea` |
| `Measurements` with variance band | mean with uncertainty | `band` | `FilledArea` + `Line` |
| `log_states` | categorical state over time | `timeline` | `Span`/painter segments |
| (egui_plot) box plot | distribution summary | `boxplot` | `BoxPlot` |
| (egui_plot) heatmap | matrix of values | `heatmap` | `Heatmap` |

## Rerun graphs example + egui_graphs + egui-cfg -> nodes

| source | what it shows | node | egui piece |
|---|---|---|---|
| Rerun force-directed node-link | graph laid out by forces | `graph` `layout:"force"` | `egui_graphs` force-directed (Fruchterman-Reingold) |
| Rerun trees | rooted tree | `graph` `layout:"tree"` | `egui_graphs` hierarchical |
| Rerun lattice | grid graph | `graph` `layout:"grid"` | fixed positions computed in code |
| Rerun markov chain (fixed positions, self loops, edge labels) | state machine | `graph` `layout:"circle"`, `directed:true`, edge labels | fixed positions on a circle |
| egui_graphs random layout | scatter | `graph` `layout:"random"` | `egui_graphs` random |
| egui_graphs interaction | drag nodes, pan, zoom, select | all `graph` nodes | built in; selection feeds back |
| Rerun bubble chart (circle packing) | proportions | `bubbles` | deterministic circle packing, painter |
| egui-cfg control-flow graph | basic blocks with code, true/false edges, back edges | `cfg` | vendored `egui_cfg` (rust-sugiyama layered layout) |

## The nine new nodes (contract in `ui-node-contract.md`)

| node | fields | limits |
|---|---|---|
| `chart` | `title`, `x_label`, `y_label`, `series: [{name, style, points: [[x,y]]}]` | 1..4 series; 2..32 points (1 for scatter); style in `line step area scatter` |
| `bars` | `title`, `y_label`, `bars: [{label, value}]` | 1..16 bars |
| `boxplot` | `title`, `y_label`, `boxes: [{label, min, q1, median, q3, max}]` | 1..8 boxes |
| `band` | `title`, `x_label`, `y_label`, `name`, `points: [[x, mean, spread]]` | 2..32 points |
| `heatmap` | `title`, `x_labels`, `y_labels`, `values: [[n]]` | up to 12 x 12 |
| `timeline` | `title`, `rows: [{label, segments: [{start, end, state}]}]` | 1..6 rows, 1..8 segments |
| `graph` | `title`, `directed`, `layout`, `nodes: [{id, label}]`, `edges: [{from, to, label}]` | 2..20 nodes, 0..40 edges; layout in `force tree grid circle random` |
| `cfg` | `title`, `blocks: [{id, code: [line]}]`, `edges: [{from, to, kind}]` | 2..8 blocks, 1..6 lines each; kind in `next true false` |
| `bubbles` | `title`, `items: [{label, value, group}]` | 2..16 items |

## Not exposed

| thing | reason |
|---|---|
| `PlotImage`, `Arrows`, `Text` items, `Span` as free items | the nodes above already cover the information; free-form drawing is not model-fillable |
| linked axes, custom axis formatters, log/time axes | cosmetic for a first pass |
| Rerun time-scrubbing (`set_time`) and blueprints | Rerun's runtime, not a visual type |
| Fjadra force parameters | `layout:"force"` uses egui_graphs' own solver |
| egui_graphs folding / custom node shapes | interaction detail, not data |

## Profiles

`viz` = the original 11 core nodes + these 9 (20 types). `full` stays the 28 non-viz nodes and
`all` is 37. A distinct schema costs a ~10 s grammar compile, so the profile is a user setting
and the worker recreates its engine on a switch (several distinct compiles in one WASM
instance aborted it earlier; see `ui-harness.md`).
