// The one extra grammar the documents chat needs: pick one of the resolver's
// candidate queries by number (or "none"). W0.3 (docs-w0/grammar/REPORT.md):
// a second grammar fits next to the UI grammar in one worker, but a THIRD big
// one aborts the WASM instance. So this module owns exactly one tiny grammar,
// written as compact EBNF (no free whitespace for a small model to waste tokens
// on), selected by NAME per request, and unknown names are an error: nothing
// here ever compiles a grammar built from user data (column names, workbooks).

/** `{"choice":0}` .. `{"choice":3}` or `{"choice":"none"}`. */
export const DOCS_CHOICE_EBNF = [
  'root ::= "{\\"choice\\":" choice "}"',
  'choice ::= [0-3] | "\\"none\\""',
].join("\n");

export const DOCS_GRAMMARS = Object.freeze({ docs_choice: DOCS_CHOICE_EBNF });

/** The WebLLM `response_format` for a named grammar. Throws on an unknown name. */
export function grammarResponseFormat(name) {
  const grammar = DOCS_GRAMMARS[name];
  if (!grammar) throw new Error(`unknown grammar: ${String(name)}`);
  return { type: "grammar", grammar };
}

/**
 * A generate request constrained by a named grammar. Messages go through
 * untouched apart from the device budget: the docs prompts are built by the
 * caller (prompt.js `docsMessages`) and are already short. An engine that
 * cannot constrain (the CPU engine) gets no response_format; the prompt asks
 * for the same JSON, and the caller parses leniently.
 */
export function prepareGrammarRequest(engine, messages, options = {}, { contextBudget, trim } = {}) {
  const responseFormat = engine.capabilities?.constrained ? grammarResponseFormat(options.grammar) : undefined;
  if (!responseFormat) grammarResponseFormat(options.grammar); // still reject unknown names
  const trimmed = contextBudget && trim ? trim(messages, contextBudget) : null;
  return {
    request: {
      messages: trimmed ? trimmed.messages : messages,
      temperature: options.temperature ?? 0,
      maxTokens: options.maxTokens ?? 24,
      responseFormat,
    },
    context: trimmed ? { used: trimmed.used, budget: trimmed.budget, dropped: trimmed.dropped, shortened: trimmed.shortened } : null,
  };
}

/** Compile the choice grammar once, so the first docs question is not a cold compile. */
export async function warmDocsGrammar(engine) {
  if (!engine.capabilities?.constrained) return;
  await engine.chat(
    {
      messages: [{ role: "user", content: "Reply with a choice." }],
      temperature: 0,
      maxTokens: 1,
      responseFormat: grammarResponseFormat("docs_choice"),
    },
    () => {},
  );
}
