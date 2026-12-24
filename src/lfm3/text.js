// Tokenizer and chat template for LFM3-Omni-2B (text path). Uses the standalone @huggingface/tokenizers
// (no ONNX runtime inside) and @huggingface/jinja for the official chat_template.jinja.
import { Tokenizer } from "@huggingface/tokenizers";
import { Template } from "@huggingface/jinja";
import { prepareMessages, templateTools } from "./tools.js";

// The official template wraps assistant turns in {% generation %} ... {% endgeneration %}, a training-only
// marker (assistant-token masks) that @huggingface/jinja does not parse. Removing it changes no output.
export function stripGenerationTags(src) {
  return src.replace(/\{%-?\s*(end)?generation\s*-?%\}/g, "");
}

/**
 * @param {object} files {tokenizerJson, tokenizerConfig, chatTemplate (string)}
 */
export function createText({ tokenizerJson, tokenizerConfig, chatTemplate }) {
  const tok = new Tokenizer(tokenizerJson, tokenizerConfig);
  const template = new Template(stripGenerationTags(chatTemplate));
  const special = {
    bos_token: tokenizerConfig.bos_token,
    eos_token: tokenizerConfig.eos_token,
    pad_token: tokenizerConfig.pad_token,
  };

  /**
   * Chat messages -> prompt text, ending with the assistant header (thinking off). OpenAI-style history
   * with tool calls and tool results is accepted; `tools` ({name, description, parameters}) are listed
   * in the system turn the way the official template does it.
   */
  function prompt(messages, { enableThinking = false, tools } = {}) {
    const list = templateTools(tools);
    return template.render({
      messages: prepareMessages(messages),
      ...(list.length ? { tools: list } : {}),
      add_generation_prompt: true,
      enable_thinking: enableThinking,
      ...special,
    });
  }

  /** Prompt text -> token ids. The template already holds the BOS and role tokens. */
  function encode(text) {
    return tok.encode(text, { add_special_tokens: false }).ids;
  }

  /** Token ids -> text, dropping special tokens. */
  function decode(ids) {
    return tok.decode(ids, { skip_special_tokens: true });
  }

  /** Streams text deltas: feed every generated id, get back the newly completed text. */
  function streamer() {
    const ids = [];
    let shown = "";
    return (id) => {
      ids.push(id);
      const text = decode(ids);
      // Hold back while the tail is an incomplete UTF-8 sequence (shown as U+FFFD).
      if (text.endsWith("\uFFFD")) return "";
      const delta = text.slice(shown.length);
      shown = text;
      return delta;
    };
  }

  return { prompt, encode, decode, streamer };
}
