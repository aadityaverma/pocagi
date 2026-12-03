# Flow Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Execute the flow graphs in `docs/flows/examples/` — nodes do work, coloured links carry values — starting with the link types that need no structured output and are therefore fully reliable.

**Architecture:** A flow is a dataflow DAG, not a swarm task. The graph loader and the scheduler are pure Rust with no egui or wasm, so execution order, loop counts and cycle handling are unit-tested on the host; only the node executors touch the model. Link type comes from the link's colour and is already materialised as `linkType` in every example file.

**Tech Stack:** Rust, `serde_json` for graph loading, the `llm::` foundation from Plan 0, egui for the graph view.

**Spec:** `docs/flows/COLOR-SEMANTICS.md`, `docs/flows/LINK-RELIABILITY.md`, `docs/flows/examples/README.md`

## Global Constraints

- **Colour is the type.** Both `color` and the derived `nodeType`/`linkType` are present in every example; read the derived field, never discard either.
- **Sequencing is driven by measured reliability.** Plain links, content nodes and model nodes require no structured output and are fully reliable. Choice links are 2/10 clean and 5/10 routable with a permissive matcher. Field links are 2/10 with no cheap repair. Build in that order; do not start with field links.
- A flow must never stall. Any model failure resolves to a deterministic fallback, exactly as the swarm treats unparseable delegation JSON as "answer locally".
- One generation at a time through `GenQueue`; a flow with four model nodes runs them in sequence, not in parallel.
- Action nodes issue arbitrary HTTP and are CORS-bound in a browser. They are explicitly out of scope here.
- Rust lives in `~/wf/egui`; format with `cargo fmt -p egui_demo_app`.

---

### Task 1: Graph model and loader

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/flow/mod.rs`
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/flow/graph.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/mod.rs`

**Interfaces:**
- Produces: `NodeType`, `LinkType`, `FlowNode { id, node_type, text, label }`, `FlowLink { from, to, link_type, label }`, `Flow { nodes, links }`, `Flow::from_json(&str) -> Result<Flow, FlowError>`, `Flow::outgoing(&self, id: &str) -> Vec<&FlowLink>`, `Flow::roots(&self) -> Vec<&FlowNode>`.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    const HELLO: &str = r#"{
      "nodes":[
        {"id":"a","type":"text","text":"Hello world!","nodeType":"model"},
        {"id":"b","type":"text","text":"","color":"6","nodeType":"content"}
      ],
      "edges":[{"id":"e","fromNode":"a","toNode":"b","linkType":"plain"}]
    }"#;

    #[test]
    fn loads_nodes_and_links_with_their_types() {
        let f = Flow::from_json(HELLO).unwrap();
        assert_eq!(f.nodes.len(), 2);
        assert_eq!(f.nodes[0].node_type, NodeType::Model);
        assert_eq!(f.nodes[1].node_type, NodeType::Content);
        assert_eq!(f.links[0].link_type, LinkType::Plain);
    }

    #[test]
    fn a_root_is_a_node_with_no_incoming_link() {
        let f = Flow::from_json(HELLO).unwrap();
        let roots: Vec<_> = f.roots().iter().map(|n| n.id.clone()).collect();
        assert_eq!(roots, vec!["a"]);
    }

    #[test]
    fn link_type_falls_back_to_plain_when_absent() {
        let j = r#"{"nodes":[{"id":"a","type":"text","text":"x"}],
                    "edges":[{"id":"e","fromNode":"a","toNode":"a"}]}"#;
        assert_eq!(Flow::from_json(j).unwrap().links[0].link_type, LinkType::Plain);
    }

    #[test]
    fn an_unknown_link_type_is_surfaced_not_silently_treated_as_plain() {
        let j = r#"{"nodes":[{"id":"a","type":"text","text":"x"}],
                    "edges":[{"id":"e","fromNode":"a","toNode":"a","linkType":"telepathy"}]}"#;
        assert!(matches!(Flow::from_json(j), Err(FlowError::UnknownLinkType(_))));
    }

    #[test]
    fn groups_are_loaded_as_nodes_so_loop_counts_survive() {
        let j = r#"{"nodes":[{"id":"g","type":"group","label":"3","nodeType":"group"}],"edges":[]}"#;
        let f = Flow::from_json(j).unwrap();
        assert_eq!(f.nodes[0].node_type, NodeType::Group);
        assert_eq!(f.nodes[0].label.as_deref(), Some("3"));
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib flow::graph`
Expected: FAIL — `cannot find type Flow`.

- [ ] **Step 3: Write the implementation**

Model `NodeType` as `Model | Content | Action | Group | ParallelGroup | Error`
and `LinkType` as `Plain | Config | Choice | Field | Chat | List | Error`,
parsing from the `nodeType`/`linkType` strings. An unrecognised link type
returns `FlowError::UnknownLinkType` rather than defaulting, because silently
treating a choice link as plain changes what the graph means. Deserialise with
`serde_json` into intermediate structs mirroring the file shape
(`nodes[].id/type/text/label/color/nodeType`, `edges[].fromNode/toNode/label/linkType`).

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib flow::graph`
Expected: PASS, 5 tests.

- [ ] **Step 5: Load every shipped example as a corpus test**

```rust
    #[test]
    fn every_shipped_example_loads() {
        // The corpus is the real compatibility surface; a loader that only
        // handles hand-written fixtures is not a loader.
        let dir = concat!(env!("CARGO_MANIFEST_DIR"), "/../../../pocagi/docs/flows/examples");
        let mut checked = 0;
        for entry in walk_json(dir) {
            let text = std::fs::read_to_string(&entry).unwrap();
            Flow::from_json(&text)
                .unwrap_or_else(|e| panic!("{} failed to load: {e:?}", entry.display()));
            checked += 1;
        }
        assert!(checked >= 40, "expected the full corpus, found {checked}");
    }
```

If the relative path does not resolve, set the corpus directory from an env var
in the test rather than hardcoding a machine-specific path, and skip the test
when the var is unset.

- [ ] **Step 6: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/flow crates/egui_demo_app/src/apps/llm/mod.rs
git commit -m "feat(flow): load flow graphs with their colour-derived types

An unknown link type is an error rather than a silent downgrade to
plain: treating a choice link as plain changes what the graph means."
```

---

### Task 2: Scheduler for plain links

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/flow/schedule.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/apps/llm/flow/mod.rs`

**Interfaces:**
- Consumes: `Flow`, `FlowNode`, `LinkType` (Task 1).
- Produces: `Step { pub node_id: String, pub inputs: Vec<(String, String)> }`, `Schedule::new(&Flow) -> Result<Schedule, FlowError>`, `Schedule::next(&mut self, outputs: &HashMap<String, String>) -> Option<Step>`, `FlowError::Cycle`.

Plain links need no structured output, so this half of the engine is fully
reliable and is built first.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn chain() -> Flow {
        Flow::from_json(r#"{
          "nodes":[
            {"id":"a","type":"text","text":"first","nodeType":"model"},
            {"id":"b","type":"text","text":"second","nodeType":"model"},
            {"id":"c","type":"text","text":"","nodeType":"content"}
          ],
          "edges":[
            {"id":"e1","fromNode":"a","toNode":"b","linkType":"plain"},
            {"id":"e2","fromNode":"b","toNode":"c","linkType":"plain"}
          ]}"#).unwrap()
    }

    #[test]
    fn runs_nodes_in_dependency_order() {
        let f = chain();
        let mut s = Schedule::new(&f).unwrap();
        let mut out = HashMap::new();
        assert_eq!(s.next(&out).unwrap().node_id, "a");
        out.insert("a".to_owned(), "A".to_owned());
        assert_eq!(s.next(&out).unwrap().node_id, "b");
        out.insert("b".to_owned(), "B".to_owned());
        assert_eq!(s.next(&out).unwrap().node_id, "c");
    }

    #[test]
    fn a_node_receives_its_upstream_output_as_input() {
        let f = chain();
        let mut s = Schedule::new(&f).unwrap();
        let mut out = HashMap::new();
        s.next(&out);
        out.insert("a".to_owned(), "A".to_owned());
        let step = s.next(&out).unwrap();
        assert_eq!(step.inputs, vec![(String::new(), "A".to_owned())]);
    }

    #[test]
    fn a_labelled_link_names_its_value() {
        let f = Flow::from_json(r#"{
          "nodes":[{"id":"a","type":"text","text":"x","nodeType":"model"},
                   {"id":"b","type":"text","text":"{{animal}}","nodeType":"model"}],
          "edges":[{"id":"e","fromNode":"a","toNode":"b","label":"animal","linkType":"plain"}]}"#).unwrap();
        let mut s = Schedule::new(&f).unwrap();
        let mut out = HashMap::new();
        s.next(&out);
        out.insert("a".to_owned(), "cat".to_owned());
        assert_eq!(s.next(&out).unwrap().inputs, vec![("animal".to_owned(), "cat".to_owned())]);
    }

    #[test]
    fn a_cycle_is_rejected_rather_than_hanging() {
        let f = Flow::from_json(r#"{
          "nodes":[{"id":"a","type":"text","text":"x","nodeType":"model"},
                   {"id":"b","type":"text","text":"y","nodeType":"model"}],
          "edges":[{"id":"e1","fromNode":"a","toNode":"b","linkType":"plain"},
                   {"id":"e2","fromNode":"b","toNode":"a","linkType":"plain"}]}"#).unwrap();
        assert!(matches!(Schedule::new(&f), Err(FlowError::Cycle)));
    }

    #[test]
    fn a_floating_node_never_runs() {
        // Explanatory nodes carry no links and must not execute.
        let f = Flow::from_json(r#"{
          "nodes":[{"id":"a","type":"text","text":"a note","nodeType":"model"},
                   {"id":"b","type":"text","text":"run me","nodeType":"model"},
                   {"id":"c","type":"text","text":"","nodeType":"content"}],
          "edges":[{"id":"e","fromNode":"b","toNode":"c","linkType":"plain"}]}"#).unwrap();
        let mut s = Schedule::new(&f).unwrap();
        let mut out = HashMap::new();
        let mut ran = vec![];
        while let Some(step) = s.next(&out) {
            ran.push(step.node_id.clone());
            out.insert(step.node_id, "x".to_owned());
        }
        assert!(!ran.contains(&"a".to_owned()), "floating nodes do not execute");
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib flow::schedule`
Expected: FAIL — `cannot find type Schedule`.

- [ ] **Step 3: Write the implementation**

Topological order over nodes reachable by at least one link. A node is ready when
every upstream node has an entry in `outputs`. `Schedule::new` detects a cycle up
front and returns `FlowError::Cycle` rather than deadlocking at run time. Inputs
are `(link label, upstream output)`, with an empty label for unlabelled links.

- [ ] **Step 4: Run test to verify it passes**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib flow::schedule`
Expected: PASS, 5 tests.

- [ ] **Step 5: Commit**

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/flow
git commit -m "feat(flow): schedule plain-link graphs in dependency order

Cycles are rejected at construction rather than deadlocking, and
floating nodes never execute."
```

---

### Task 3: Template substitution

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/flow/template.rs`

**Interfaces:**
- Produces: `render_template(text: &str, inputs: &[(String, String)], loop_index: Option<usize>) -> String`.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    fn inputs(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs.iter().map(|(a, b)| (a.to_string(), b.to_string())).collect()
    }

    #[test]
    fn substitutes_a_named_placeholder() {
        let out = render_template("describe {{color}}", &inputs(&[("color", "red")]), None);
        assert_eq!(out, "describe red");
    }

    #[test]
    fn substitutes_the_loop_index() {
        assert_eq!(render_template("run {{#}}", &[], Some(2)), "run 2");
    }

    #[test]
    fn an_unmatched_placeholder_is_left_alone_rather_than_blanked() {
        // Blanking it would silently change the prompt's meaning.
        assert_eq!(render_template("hi {{nobody}}", &[], None), "hi {{nobody}}");
    }

    #[test]
    fn an_unlabelled_input_substitutes_nothing_but_is_still_available() {
        let out = render_template("no placeholders here", &inputs(&[("", "value")]), None);
        assert_eq!(out, "no placeholders here");
    }
}
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib flow::template`
Expected: FAIL.

- [ ] **Step 3: Write the implementation**

Replace `{{name}}` from matching input labels and `{{#}}` from the loop index.
Leave an unmatched placeholder untouched.

- [ ] **Step 4: Run and commit**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib flow::template` — expect PASS, 4 tests.

```bash
cd ~/wf/egui && cargo fmt -p egui_demo_app
git add crates/egui_demo_app/src/apps/llm/flow/template.rs crates/egui_demo_app/src/apps/llm/flow/mod.rs
git commit -m "feat(flow): substitute {{name}} and {{#}} in node text"
```

---

### Task 4: Choice links with a permissive matcher

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/flow/choice.rs`

**Interfaces:**
- Produces: `resolve_choice(reply: &str, options: &[String]) -> ChoiceOutcome`, `ChoiceOutcome { Exact(String), Recovered(String), Fallback(String) }`.

Measured: 2/10 replies are a clean label, 3/10 contain exactly one label inside
prose, 5/10 contain none or several. A permissive matcher lifts 20 % to 50 %
routable; the fallback covers the rest so a flow can always proceed. A wrong
branch is recoverable; a stalled flow is not.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    fn opts() -> Vec<String> {
        vec!["yes".to_owned(), "no".to_owned()]
    }

    #[test]
    fn a_clean_label_is_exact() {
        assert!(matches!(resolve_choice("yes", &opts()), ChoiceOutcome::Exact(l) if l == "yes"));
    }

    #[test]
    fn a_label_inside_prose_is_recovered() {
        // Observed: "Yes, you should take an umbrella."
        assert!(matches!(
            resolve_choice("Yes, you should take an umbrella.", &opts()),
            ChoiceOutcome::Recovered(l) if l == "yes"
        ));
    }

    #[test]
    fn an_echoed_prompt_falls_back_to_the_first_option() {
        // Observed: the model echoed the user's input verbatim.
        assert!(matches!(
            resolve_choice("The food was cold and late.", &opts()),
            ChoiceOutcome::Fallback(l) if l == "yes"
        ));
    }

    #[test]
    fn several_labels_are_ambiguous_and_fall_back() {
        assert!(matches!(
            resolve_choice("yes and no", &opts()),
            ChoiceOutcome::Fallback(_)
        ));
    }

    #[test]
    fn matching_is_case_insensitive_and_ignores_punctuation() {
        assert!(matches!(resolve_choice("NO.", &opts()), ChoiceOutcome::Exact(l) if l == "no"));
    }
}
```

- [ ] **Step 2–4: Implement, run, commit**

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib flow::choice` — expect PASS, 5 tests.

```bash
git commit -m "feat(flow): resolve choice links with a permissive matcher

Measured 2/10 clean and 5/10 routable, so exact matching alone would
stall half of all branches. Ambiguous and absent labels fall back to the
first option: a wrong branch is recoverable, a stalled flow is not."
```

---

### Task 5: Run a flow

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/flow/run.rs`

**Interfaces:**
- Consumes: `Schedule`, `render_template`, `resolve_choice`, `GenQueue`.
- Produces: `trait NodeRunner { fn run_model(&mut self, prompt: &str) -> String; }`, `run_flow<R: NodeRunner>(flow: &Flow, runner: &mut R) -> Result<HashMap<String, String>, FlowError>`.

The runner is a trait so the whole engine is testable with a stub and never needs
a model in tests.

- [ ] **Step 1: Write the failing test**

```rust
#[cfg(test)]
mod tests {
    use super::*;

    /// Echoes a marker so ordering and substitution are both observable.
    struct Stub { calls: Vec<String> }
    impl NodeRunner for Stub {
        fn run_model(&mut self, prompt: &str) -> String {
            self.calls.push(prompt.to_owned());
            format!("<{prompt}>")
        }
    }

    #[test]
    fn a_two_node_flow_runs_and_fills_the_content_node() {
        let f = Flow::from_json(r#"{
          "nodes":[{"id":"a","type":"text","text":"Hello world!","nodeType":"model"},
                   {"id":"b","type":"text","text":"","nodeType":"content"}],
          "edges":[{"id":"e","fromNode":"a","toNode":"b","linkType":"plain"}]}"#).unwrap();
        let mut stub = Stub { calls: vec![] };
        let out = run_flow(&f, &mut stub).unwrap();
        assert_eq!(stub.calls, vec!["Hello world!"]);
        assert_eq!(out["b"], "<Hello world!>", "content nodes store what reaches them");
    }

    #[test]
    fn a_content_node_never_calls_the_model() {
        let f = Flow::from_json(r#"{
          "nodes":[{"id":"a","type":"text","text":"x","nodeType":"model"},
                   {"id":"b","type":"text","text":"","nodeType":"content"}],
          "edges":[{"id":"e","fromNode":"a","toNode":"b","linkType":"plain"}]}"#).unwrap();
        let mut stub = Stub { calls: vec![] };
        run_flow(&f, &mut stub).unwrap();
        assert_eq!(stub.calls.len(), 1, "only the model node calls the model");
    }
}
```

- [ ] **Step 2–4: Implement, run, commit**

Model nodes call `runner.run_model` with their templated text; content nodes
store their input unchanged; group, action and error nodes are skipped for now
with a recorded reason.

Run: `cd ~/wf/egui && cargo test -p egui_demo_app --lib flow::` — expect all flow tests PASS.

```bash
git commit -m "feat(flow): execute model and content nodes over plain links"
```

---

### Task 6: Flow view in the app

**Files:**
- Create: `~/wf/egui/crates/egui_demo_app/src/apps/llm/flow/view.rs`
- Modify: `~/wf/egui/crates/egui_demo_app/src/wrap_app.rs`

**Interfaces:**
- Produces: `FlowView` with `ui(&mut self, ui: &mut egui::Ui)`, rendering the legend, a picker over the bundled examples, and each node with its colour.

- [ ] **Step 1: Write the failing test**

```rust
    #[test]
    fn renders_the_colour_legend_by_default() {
        let mut v = FlowView::default();
        let mut harness = egui_kittest::Harness::new_ui(move |ui| v.ui(ui));
        harness.run();
        use egui_kittest::kittest::Queryable as _;
        // The legend is shown without being asked for: colour is the type, so a
        // graph is unreadable without it.
        harness.get_by_label("model call");
        harness.get_by_label("content store");
        harness.get_by_label("choice — model picks a branch");
    }
```

- [ ] **Step 2–4: Implement, run, commit**

Render the legend from a static table matching `docs/flows/COLOR-SEMANTICS.md`,
using egui colours that match the canvas palette (1 red, 2 orange, 3 yellow,
4 green, 5 cyan, 6 purple). Add a `Flows` entry to `Anchor` and render it.

Refresh snapshots after confirming the diff is the new tab only.

```bash
git commit -m "feat(flow): flow view with the colour legend rendered by default"
```

---

## Done when

- `cargo test -p egui_demo_app` passes, including the corpus test that loads all
  42 shipped examples.
- `basics/hello-world` runs end-to-end in the browser and fills its content node.
- The legend renders without being asked for.

## Explicitly not in this plan

- **Field links.** Measured 2/10 with no cheap repair, so they need a larger
  model or constrained decoding; building on them now would produce a feature
  that mostly fails.
- **Action nodes.** Arbitrary HTTP from a browser page is CORS-bound; several
  examples cannot run client-side without a relay, which is a separate decision.
- **Sub-flows, parallel groups and chat links.** They depend on the scheduler
  above being solid first.
