// Plain text (.txt) -> ParsedFile (lane H). Paragraphs are separated by blank lines; the same shape the store
// uses for imported legacy attachments.
import { LIMITS, MODEL_VERSION, ParseError, contentId } from "../model/types.js";

export async function parseText(bytes, name) {
  const u8 = bytes instanceof ArrayBuffer ? new Uint8Array(bytes) : bytes;
  if (u8.length > LIMITS.maxFileBytes) throw new ParseError("The file is too large (limit 20 MB).", "too_large");
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(u8);
  } catch {
    throw new ParseError("This file is not UTF-8 text.", "unsupported");
  }
  const paras = text.split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean);
  const issues = [];
  if (!paras.length) issues.push({ level: "warning", message: "No text found in this file." });
  return {
    version: MODEL_VERSION,
    id: await contentId(u8),
    name,
    kind: "text",
    size: u8.length,
    parsedAt: Date.now(),
    doc: { blocks: paras.map((t, i) => ({ id: `b${i + 1}`, kind: "paragraph", text: t, prov: { source: "text" } })) },
    issues,
  };
}
