# Flow graph colour semantics

```
┌───────────────────┬─────────────────────────┬─────┬────────┬────────────────────────────────┐
│       node        │         meaning         │     │  link  │            meaning             │
├───────────────────┼─────────────────────────┼─────┼────────┼────────────────────────────────┤
│ none/green/yellow │ model call              │     │ none   │ plain pass-through             │
├───────────────────┼─────────────────────────┼─────┼────────┼────────────────────────────────┤
│ purple            │ content store           │     │ orange │ config (temperature)           │
├───────────────────┼─────────────────────────┼─────┼────────┼────────────────────────────────┤
│ orange            │ action (HTTP, sub-flow) │     │ yellow │ choice — model picks a branch  │
├───────────────────┼─────────────────────────┼─────┼────────┼────────────────────────────────┤
│ cyan group        │ parallel expansion      │     │ purple │ field — names a structured key │
├───────────────────┼─────────────────────────┼─────┼────────┼────────────────────────────────┤
│ red               │ runtime error           │     │ green  │ chat history                   │
├───────────────────┼─────────────────────────┼─────┼────────┼────────────────────────────────┤
│                   │                         │     │ cyan   │ list → parallel copies         │
└───────────────────┴─────────────────────────┴─────┴────────┴────────────────────────────────┘
```

A flow is a graph. Nodes do work, links carry values between them. **The colour of a
node or a link is not decoration — it is the type.** A graph stripped of its colours
loses its meaning, so any importer, renderer or editor must preserve them.

Colours are stored as the digits `"1"`–`"6"`, with an absent field meaning "no colour".

## Node colours

| Colour | Digit | Node type | Behaviour |
|--------|-------|-----------|-----------|
| none / green / yellow | *(absent)*, `4`, `3` | **Model node** | Sends its text to the language model as a user message and becomes the reply. The three variants are interchangeable; authors use green and yellow purely to group related steps by eye. |
| purple | `6` | **Content node** | Stores and displays text. Written by an incoming link, read by an outgoing one. Holds no logic. |
| orange | `2` | **Action node** | Performs an effect rather than a completion: an HTTP request, a named built-in action such as `[image]`, or a reference to another flow file to run as a sub-flow. |
| cyan | `5` | **Parallel group** | On a group, marks it for parallel expansion — one copy per item delivered by an incoming list link. |
| red | `1` | **Error** | Produced at runtime, never authored. Carries the failure text, e.g. `Error: choice call has no arguments`. |

A group with no colour and a positive integer in its label is a **loop group**: the
integer is the iteration count.

## Link colours

| Colour | Digit | Link type | Behaviour |
|--------|-------|-----------|-----------|
| none | *(absent)* | **Plain link** | Passes the source's output to the target unchanged. |
| orange | `2` | **Config link** | Sets a parameter on the target rather than feeding it content. The label names the setting, e.g. `temperature`. |
| yellow | `3` | **Choice link** | Offers the model a branch. Every choice link out of a node is a candidate, its label is the option, and **only the link whose label the model picks activates**. |
| purple | `6` | **Field link** | Names one field of a structured response. The model fills each labelled field, so several field links out of one node yield one object with those keys. |
| green | `4` | **Chat link** | Carries conversational turns, accumulating history rather than replacing it. |
| cyan | `5` | **List link** | Carries a list. Pointed at a parallel group, it hands each copy a different item. |
| red | `1` | **Error** | Runtime only, marking the edge a failure travelled along. |

## Why this matters for an importer

Two graphs can be structurally identical and behave completely differently. These
differ only in one link colour:

```
[model node] --("rigatoni")--> [content A]      yellow: the model picks one branch
[model node] --("rigatoni")--> [content A]      purple: "rigatoni" is a field to fill
```

So colour must be read as a first-class field, never dropped as styling, and an
unrecognised colour is better surfaced than silently treated as a plain link.

## Labels

A link's label is meaningful for config, choice, field and list links, and is the
variable name for a plain variable link. Template placeholders inside node text use
`{{name}}`, resolved from incoming labelled links. `{{#}}` is the current loop index.
