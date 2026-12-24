// Tool calling for LFM3-Omni-2B in the browser (lane L1-lfm3-tools).
//
// The official chat_template.jinja lists tools in the system turn inside <tools>...</tools> and the model
// answers a call as
//
//   <tool_call>
//   <function=web_search>
//   <parameter=query>
//   weather in Pune
//   </parameter>
//   </function>
//   </tool_call>
//
// (the tags are ordinary vocabulary tokens, so they survive decoding). This module prepares the agent's
// OpenAI-style history for the template, hides call text from the live stream, and turns the reply into
// the same {text, toolCalls} shape the server engines return (openai_compat.js): toolCalls =
// [{id, name, arguments}] with `argumentsError` instead of arguments when a value can't be read.

const OPEN = "<tool_call>";

/**
 * OpenAI-style messages -> what the template accepts. Assistant tool_calls carry arguments as JSON
 * strings in OpenAI form, but the template refuses strings ("parse arguments with json.loads()"), so
 * they become objects; an unreadable string becomes {}.
 */
export function prepareMessages(messages) {
  return (messages ?? []).map((m) => {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls) || !m.tool_calls.length) return m;
    return {
      ...m,
      content: m.content ?? "",
      tool_calls: m.tool_calls.map((c) => {
        const fn = c.function ?? c;
        return { id: c.id, type: "function", function: { name: fn.name, arguments: toObject(fn.arguments) } };
      }),
    };
  });
}

function toObject(a) {
  if (a && typeof a === "object" && !Array.isArray(a)) return a;
  if (typeof a !== "string" || !a.trim()) return {};
  try {
    const v = JSON.parse(a);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** Neutral tool specs ({name, description, parameters}) or OpenAI ones -> the template's tool list. */
export function templateTools(tools) {
  if (!Array.isArray(tools)) return [];
  return tools
    .map((t) => t?.function ?? t)
    .filter((f) => f && typeof f.name === "string" && f.name)
    .map((f) => ({ type: "function", function: { name: f.name, description: f.description ?? "", parameters: f.parameters ?? { type: "object", properties: {} } } }));
}

/**
 * Live-stream filter: pass text through until a tool call starts, then show nothing more. Holds back a
 * tail that could be the start of "<tool_call>" so a half tag never flashes on screen.
 * push(delta) -> the part of delta safe to show.
 */
export function createStreamFilter() {
  let shown = 0;
  let all = "";
  let stopped = false;
  return {
    push(delta) {
      if (stopped || !delta) return "";
      all += delta;
      const at = all.indexOf(OPEN);
      let end;
      if (at >= 0) {
        stopped = true;
        end = at;
      } else {
        end = all.length;
        // Longest suffix of `all` that is a proper prefix of OPEN.
        for (let k = Math.min(OPEN.length - 1, all.length); k > 0; k--) {
          if (OPEN.startsWith(all.slice(all.length - k))) { end = all.length - k; break; }
        }
      }
      const out = all.slice(shown, end);
      shown = Math.max(shown, end);
      return out;
    },
    /** The rest of the visible text once generation has ended (a held-back tail that was not a tag). */
    flush() {
      if (stopped) return "";
      const out = all.slice(shown);
      shown = all.length;
      return out;
    },
  };
}

const typeOf = (schema) => {
  const t = schema?.type;
  return Array.isArray(t) ? t.find((x) => x !== "null") : t;
};

/** One parameter's text -> a value, guided by its JSON-schema type. Throws on a value that can't be read. */
function readValue(raw, schema) {
  const t = typeOf(schema);
  if (t === "string") return raw;
  if (t === "number" || t === "integer") {
    const n = Number(raw.trim());
    if (raw.trim() === "" || !Number.isFinite(n)) throw new Error(`not a number`);
    if (t === "integer" && !Number.isInteger(n)) throw new Error(`not an integer`);
    return n;
  }
  if (t === "boolean") {
    const v = raw.trim().toLowerCase();
    if (v === "true") return true;
    if (v === "false") return false;
    throw new Error(`not true or false`);
  }
  if (t === "object" || t === "array") {
    const v = JSON.parse(raw);
    if (t === "array" ? !Array.isArray(v) : !v || typeof v !== "object" || Array.isArray(v)) throw new Error(`not a JSON ${t}`);
    return v;
  }
  // No declared type: JSON when it reads as JSON, else the text itself (as the template writes strings).
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * Reply text -> {text, toolCalls}. `text` is everything before the first call (trimmed). Calls are read
 * in order; a call cut off before </tool_call> or naming no function still appears, with argumentsError,
 * so the loop can tell the model rather than run something half-written.
 */
export function parseToolCalls(reply, tools = []) {
  const s = String(reply ?? "");
  const first = s.indexOf(OPEN);
  if (first < 0) return { text: s.trim(), toolCalls: [] };
  const specs = new Map(templateTools(tools).map((t) => [t.function.name, t.function]));
  const text = s.slice(0, first).trim();
  const toolCalls = [];
  const tail = s.slice(first);
  const re = /<tool_call>([\s\S]*?)(<\/tool_call>|$)/g;
  let m;
  while ((m = re.exec(tail)) !== null) {
    const body = m[1];
    const closed = m[2] === "</tool_call>";
    const call = { id: `call_${toolCalls.length + 1}`, name: "", arguments: {} };
    toolCalls.push(call);
    const fn = /<function=([^>\n]+)>/.exec(body);
    if (!fn) {
      call.argumentsError = "The tool call names no function.";
      if (!closed) break;
      continue;
    }
    call.name = fn[1].trim();
    if (!closed || !/<\/function>/.test(body)) {
      call.argumentsError = "The tool call was cut off before it ended.";
      break;
    }
    const props = specs.get(call.name)?.parameters?.properties ?? {};
    const pr = /<parameter=([^>\n]+)>\n?([\s\S]*?)\n?<\/parameter>/g;
    let p;
    try {
      while ((p = pr.exec(body)) !== null) {
        const key = p[1].trim();
        try {
          call.arguments[key] = readValue(p[2], props[key]);
        } catch (e) {
          throw new Error(`Parameter "${key}" is ${e.message}.`);
        }
      }
    } catch (e) {
      call.arguments = {};
      call.argumentsError = e.message;
    }
    if (m[0].length === 0) break; // guard against a zero-length match
  }
  return { text, toolCalls };
}
