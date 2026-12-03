// The engine contract the harness depends on. Anything that can load a model
// and stream a chat completion can drive the UI; constrained decoding is an
// optional capability, not a requirement.
//
//   interface Engine {
//     name: string
//     capabilities: { constrained: boolean }      // honours request.responseFormat
//     load(cfg, onProgress({text, progress})): Promise<void>
//     chat(request, onToken(text)): Promise<{ text, tokens?, elapsedMs }>
//     interrupt(): void
//     unload(): Promise<void>
//   }
//
//   request = { messages, temperature?, maxTokens?, seed?, responseFormat? }
//   responseFormat = { type:"json_object", schema:string }
//                  | { type:"grammar", grammar:string }
//
// An engine without `constrained` ignores responseFormat; the prompt and the
// deterministic layer carry the load instead, which the eval measures.

const METHODS = ["load", "chat", "interrupt", "unload"];

export function assertEngine(e) {
  for (const m of METHODS) {
    if (typeof e?.[m] !== "function") throw new Error(`engine "${e?.name}" is missing ${m}()`);
  }
  if (typeof e.capabilities?.constrained !== "boolean") {
    throw new Error(`engine "${e.name}" must declare capabilities.constrained`);
  }
  return e;
}
