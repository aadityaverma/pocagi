# Flow examples

42 example graphs, grouped by concept. Each is a standalone JSON graph: `nodes`, `edges`,
and the positions needed to draw it.

Every node carries a `nodeType` and every edge a `linkType`, derived from its colour and
stored alongside the original `color` field. See [COLOR-SEMANTICS.md](../COLOR-SEMANTICS.md)
for what each colour means — the colour *is* the type, so neither field may be dropped.

Explanatory nodes in these graphs are uncoloured and therefore typed `model`, but most are
floating (no attached links) and so never execute. `nodes/floating-nodes` covers that rule.

## Basics

| Example | What it shows | Types used | Nodes/Links |
|---|---|---|---|
| [`branching`](basics/branching.json) | One node fanning out to several targets, including parallel chat branches. | `content` | 16/9 |
| [`hello-world`](basics/hello-world.json) | One model node writing into one content node — the smallest complete flow. | `content` | 8/1 |
| [`plain-links`](basics/plain-links.json) | Uncoloured links passing output straight through to the next node. | `content` | 9/3 |
| [`plain-links-alt`](basics/plain-links-alt.json) | A second take on plain links. | `content` | 9/3 |
| [`system-messages`](basics/system-messages.json) | Supplying a system message ahead of the user turn. | `content` | 11/5 |
| [`variable-links`](basics/variable-links.json) | Labelled links binding values into `{{name}}` placeholders. | `content` | 21/9 |

## Link types

| Example | What it shows | Types used | Nodes/Links |
|---|---|---|---|
| [`chat-links`](links/chat-links.json) | Green links accumulating conversational history across turns. | `content`, `chat`, `config` | 20/6 |
| [`choice-links`](links/choice-links.json) | Yellow links offering the model a branch; only the chosen label activates. | `content`, `error`, `choice`, `config`, `error` | 27/17 |
| [`config-links`](links/config-links.json) | Orange links setting parameters such as `temperature` on the target. | `content`, `config` | 16/6 |
| [`field-links`](links/field-links.json) | Purple links naming fields the model must fill, giving one structured object. | `content`, `config`, `field` | 22/10 |
| [`provider-config`](links/provider-config.json) | Selecting and configuring the model provider from the graph. | `content`, `config` | 7/3 |

## Node types

| Example | What it shows | Types used | Nodes/Links |
|---|---|---|---|
| [`action-nodes`](nodes/action-nodes.json) | Orange nodes performing HTTP requests instead of completions. | `action`, `content` | 27/11 |
| [`floating-nodes`](nodes/floating-nodes.json) | Unconnected nodes, which never execute and act as notes or definitions. | `content` | 10/2 |
| [`floating-nodes-alt`](nodes/floating-nodes-alt.json) | A variant of the floating-node example. | `content` | 10/2 |
| [`formatter-nodes`](nodes/formatter-nodes.json) | Nodes that assemble text from incoming values without calling a model. | `content` | 9/4 |
| [`formatter-nodes-alt`](nodes/formatter-nodes-alt.json) | A variant of the formatter example. | `content` | 9/4 |
| [`reference-nodes`](nodes/reference-nodes.json) | Nodes referencing content held elsewhere. | `content`, `config` | 26/7 |
| [`reference-nodes-alt`](nodes/reference-nodes-alt.json) | A variant of the reference-node example. | `content`, `config` | 26/7 |

## Groups

| Example | What it shows | Types used | Nodes/Links |
|---|---|---|---|
| [`basic-groups`](groups/basic-groups.json) | Grouping nodes so they execute as a unit. | `content`, `config` | 15/6 |
| [`loop-group-features`](groups/loop-group-features.json) | Nested loops and inner/outer indices. | `content`, `choice`, `config` | 22/12 |
| [`loop-groups`](groups/loop-groups.json) | A group with an integer label, run that many times; `{{#}}` is the index. | `content`, `parallel-group`, `config` | 26/8 |
| [`parallel-groups`](groups/parallel-groups.json) | A cyan list link fanning items across parallel copies of a group. | `content`, `error`, `parallel-group`, `config`, `error`, `list` | 30/10 |

## Document interaction

| Example | What it shows | Types used | Nodes/Links |
|---|---|---|---|
| [`creating-documents`](documents/creating-documents.json) | Creating a new document from a flow. | `content` | 15/7 |
| [`creating-documents-alt`](documents/creating-documents-alt.json) | A variant of document creation. | `content` | 16/7 |
| [`creating-documents-alt2`](documents/creating-documents-alt2.json) | A further variant of document creation. | `content` | 16/7 |
| [`dynamic-references`](documents/dynamic-references.json) | Choosing which document to read at run time. | `content`, `config` | 21/9 |
| [`embedding-search`](documents/embedding-search.json) | Retrieving related documents by embedding similarity. | `content`, `config` | 15/7 |
| [`query-nodes`](documents/query-nodes.json) | Pulling a set of documents in via a query. | `content`, `config` | 19/7 |
| [`referencing-documents`](documents/referencing-documents.json) | Reading an external document into the graph. | `content`, `error`, `config`, `error` | 46/16 |
| [`referencing-selections`](documents/referencing-selections.json) | Operating on a user's current selection. | `content` | 10/2 |
| [`writing-to-documents`](documents/writing-to-documents.json) | Writing a node's output back out to a document. | `content`, `field` | 27/9 |

## Sub-flows

| Example | What it shows | Types used | Nodes/Links |
|---|---|---|---|
| [`input-output-nodes`](subflows/input-output-nodes.json) | Declaring the inputs and outputs a reusable flow exposes. | `content` | 11/3 |
| [`sub-flows`](subflows/sub-flows.json) | Referencing another flow file and running it as one step. | `action`, `content` | 12/4 |
| [`sub-flows-alt`](subflows/sub-flows-alt.json) | A variant of the sub-flow example. | `action`, `content` | 13/5 |

## Actions

| Example | What it shows | Types used | Nodes/Links |
|---|---|---|---|
| [`email-action`](actions/email-action.json) | Sending mail from a flow. | `action`, `content`, `field` | 10/4 |
| [`embedding-search-action`](actions/embedding-search-action.json) | Embedding search invoked as an action. | `action`, `content` | 12/6 |
| [`image-generation`](actions/image-generation.json) | Generating an image from a templated prompt. | `action`, `content` | 13/6 |
| [`modal-maker`](actions/modal-maker.json) | Building an input form — text, toggle, dropdown, date — and reading the answers back. | `action`, `content`, `error`, `error` | 17/7 |
| [`query-action`](actions/query-action.json) | Running a query as an action node. | `action`, `content` | 12/6 |
| [`remote-evaluate`](actions/remote-evaluate.json) | Evaluating code on a remote runner. | `action`, `content` | 14/6 |

## Extras

| Example | What it shows | Types used | Nodes/Links |
|---|---|---|---|
| [`running-subsets`](extras/running-subsets.json) | Executing only part of a graph. | `content` | 19/5 |
| [`vision`](extras/vision.json) | Passing an image to a vision-capable model. | `content`, `config` | 11/3 |
