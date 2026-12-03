# egui element map

Every element found by scanning `egui/src/widgets`, `egui/src/containers`, the `Ui`
helper methods, `egui_extras`, and all demo windows (`egui_demo_lib/src/demo/*`:
widget gallery, Misc Demos, sliders, table, text_edit, toggle_switch, tooltips,
password, drag_and_drop, code_editor, frame_demo, modals, popups, panels, scene,
painting, paint_bezier, multi_touch, ...).

Status: **v1** = shipped in the first node set; **v2** = added in this pass;
**no** = deliberately not exposed to the model (reason given). A node is only
worth exposing if a 360M model can fill it with sensible values from a short
request, the user can act on it or it carries information, and its state can be
summarised back to the model.

## Text and labels

| egui element | source | node | status | notes |
|---|---|---|---|---|
| `Label` + `RichText` (strong, italics, underline, strikethrough, monospace, small, weak, colour, background) | gallery, misc `label_ui` | `text{md}` | v1 | markdown subset: `**b**` `*i*` `==hl==` `` `code` `` `~~s~~` |
| `ui.heading` | misc | `heading{md}` | v1 | |
| `ui.colored_label` / badge pill | misc | `badge{label,color}` | v1 | |
| `ui.code`, syntax highlighting | misc ui_stack, `highlighting.rs`, `egui_extras::syntax_highlighting` | `code{lang,code}` | v2 | highlighted block |
| `Frame` with fill + stroke | `frame_demo.rs` | `callout{kind,md}` | v2 | info / success / warning / error |
| big number + delta (RichText sizes) | misc | `stat{label,value,delta,trend}` | v2 | KPI tile |
| `Separator` | gallery | `divider{}` | v2 | |
| `Spinner` | gallery | `spinner{label}` | v2 | "working..." status |
| `Hyperlink`, `ui.link` | gallery | `link{label,url}` | v1 | http(s) only |
| `on_hover_text` / tooltips | `tooltips.rs` | - | no | needs an optional `hint` on every node; adds tokens for little value |
| `ui.small`, `weak`, `monospace` | misc | via `text` markdown | v1 | |

## Inputs

| egui element | source | node | status | notes |
|---|---|---|---|---|
| `Button`, `small_button` | gallery | `button{label}` | v1 | press feeds back |
| `Checkbox` | gallery, misc Checkboxes | `checkbox{label,checked}` | v1 | |
| list of checkboxes | misc Checkboxes | `checklist{items}` | v1 | |
| iOS toggle | `toggle_switch.rs` | `switch{label,checked}` | v2 | |
| `RadioButton` / `radio_value` | gallery, misc | `radio{label,options,selected}` | v2 | |
| `ComboBox` | gallery | `combo{label,options,selected}` | v1 | |
| `SelectableLabel` / `selectable_value` / `toggle_value` | gallery | used by `tabs`, `rating` | v2 | not its own node: same information as radio |
| `Slider` (suffix, integer, step) | gallery, `sliders.rs` | `slider{label,min,max,value}` | v1 | log/vertical/trailing-fill are cosmetic |
| `DragValue` (+ suffix) | gallery | `number{label,value,min,max,unit}` | v2 | |
| `TextEdit` single/multi-line, hint, password | gallery, `text_edit.rs`, `password.rs` | `input{label,value,hint,kind}` | v2 | kind: text / multiline / password |
| `color_edit_button_*` | gallery, misc Colors | `color{label,value}` | v2 | `#rrggbb` |
| `egui_extras::DatePickerButton` | gallery | `date{label,value}` | v2 | `YYYY-MM-DD` |
| star rating (SelectableLabel row) | gallery | `rating{label,value}` | v2 | 0-5 |
| drag and drop reorder | `drag_and_drop.rs` | `sortable{label,items}` | v2 | user order feeds back |
| `ui.drag_angle` | misc | - | no | niche; `number` with unit "deg" covers it |
| `ProgressBar` | gallery | `progress{label,value}` | v1 | |

## Containers and structure

| egui element | source | node | status | notes |
|---|---|---|---|---|
| `CollapsingHeader` | gallery, misc | `section{title,open,children}` | v1 | no nesting |
| nested collapsing = tree | misc Tree | `tree{title,items}` | v2 | two levels |
| `Grid` (striped key/value) | gallery | `kv{items}` | v2 | |
| `egui_extras::TableBuilder` | `table_demo.rs` | `table{columns,rows}` | v2 | |
| tab bar (selectable_value + content) | gallery | `tabs{tabs}` | v2 | each tab holds markdown |
| `ScrollArea`, `Resize`, `Sides`, `Strip`, `columns` | scrolling, strip_demo | - | no | layout chrome the app owns, not content |
| `Window`, `Area`, `Modal`, `Popup`, `Panel`, `Tooltip`, `menu_button` | window_options, modals, popups, panels | - | no | chrome; a model opening windows is a UX hazard |

## Not exposed

| egui element | reason |
|---|---|
| `Image` + loaders (file/http/svg/gif/webp) | arbitrary network fetch from model output is an exfiltration and content risk; revisit with an allow-list |
| Painting, bezier, dancing strings, scene, fractal clock, multi-touch, custom3d | custom drawing, not model-fillable content |
| `egui_plot` | **now integrated** (v3): see `docs/viz-element-map.md` |
| `code_editor`, `undo_redo`, `font_book`, `extra_viewport`, `screenshot`, `interactive_container` | developer tools or app features |

## Totals

v1: 11 nodes. v2 adds 17: `switch radio number input color date rating sortable
divider spinner callout stat kv table tabs tree code`. v3 adds 9 visualisations
(`chart bars boxplot band heatmap timeline graph cfg bubbles`, see `viz-element-map.md`). **37 node types**.
The contract for each is in `ui-node-contract.md`.
