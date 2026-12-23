// Standalone HTML export: CSP, no network, escaping of hostile strings, signature check inside the file.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { renderShareHtml, exportFileName } from "../src/share/html.js";
import { VIEWER_SOURCE, viewerSource } from "../src/share/viewer_script.js";
import { signShare, newSeedHex, peerId } from "../src/share/sign.js";
import { canon } from "../src/share/canon.js";

const golden = JSON.parse(readFileSync(new URL("./fixtures/share_golden_v1.json", import.meta.url), "utf8"));
const signed = (edit = (e) => e) => signShare(edit(structuredClone(golden.envelope)), golden.seed_hex);

// a tiny DOM: enough for the viewer, and innerHTML / outerHTML / insertAdjacentHTML / document.write throw
class El {
  constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this._text = ""; this.className = ""; }
  set textContent(v) { this._text = String(v); this.children = []; }
  get textContent() { return this._text + this.children.map((c) => c.textContent).join(""); }
  appendChild(c) { this.children.push(c); return c; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  set innerHTML(_) { throw new Error("innerHTML used"); }
  set outerHTML(_) { throw new Error("outerHTML used"); }
  insertAdjacentHTML() { throw new Error("insertAdjacentHTML used"); }
  all() { return [this, ...this.children.flatMap((c) => c.all())]; }
}
async function view(html) {
  const json = /<script type="application\/json" id="share">([\s\S]*?)<\/script>/.exec(html)[1];
  const script = /<script>([\s\S]*?)<\/script>\s*<\/body>/.exec(html)[1];
  const root = new El("div"), data = new El("script");
  data.textContent = json;
  let settle;
  const done = new Promise((r) => { settle = r; });
  const origSet = root.setAttribute.bind(root);
  root.setAttribute = (k, v) => { origSet(k, v); if (k === "data-state") settle(v); };
  const prev = globalThis.document;
  globalThis.document = { getElementById: (id) => (id === "root" ? root : id === "share" ? data : null), createElement: (t) => new El(t), write() { throw new Error("document.write used"); } };
  try { new Function(script)(); await done; } finally { globalThis.document = prev; }
  return { root, state: root.attrs["data-state"], text: root.textContent, tags: root.all().map((e) => e.tagName) };
}
// a JSON data block unescapes back to the envelope: used to tamper with the file like an attacker would
const tamper = (html, from, to) => { assert.ok(html.includes(from)); return html.replace(from, to); };

test("a signed share renders: header, question, table cells, sources, and the signature state", async () => {
  const html = await renderShareHtml(await signed());
  const v = await view(html);
  assert.equal(v.state, "valid");
  assert.match(v.text, new RegExp(`Shared by ${golden.peer_id} on 2026-12-22T10:00:00Z, built with abcd1234`));
  assert.match(v.text, /Signature valid\. Not changed since signing\./);
  assert.match(v.text, /Total revenue by region/);
  assert.match(v.text, /East3,000West2,500/);
  assert.match(v.text, /a shared file \(A1:E25\)/);
  assert.ok(v.tags.includes("table") && v.tags.includes("tr"));
  assert.match(exportFileName("2026-12-22T10:00:00Z"), /^pocagi-share-2026-12-22\.html$/);
});

test("CSP: hashes match the inline blocks, nothing is allowed from the network", async () => {
  const html = await renderShareHtml(await signed());
  const csp = /Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  const hash = (s) => "sha256-" + createHash("sha256").update(s).digest("base64");
  const script = /<script>([\s\S]*?)<\/script>\s*<\/body>/.exec(html)[1];
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  assert.ok(csp.includes(`script-src '${hash(script)}'`));
  assert.ok(csp.includes(`style-src '${hash(style)}'`));
  for (const d of ["default-src 'none'", "img-src data:", "connect-src 'none'", "form-action 'none'", "base-uri 'none'"]) assert.ok(csp.includes(d), d);
  assert.ok(!/unsafe-/.test(csp));
  assert.equal((html.match(/<script/g) || []).length, 2);
});

test("no network and no dynamic code in the file", async () => {
  const html = await renderShareHtml(await signed());
  // the spec greps for "http", but the CSP meta tag itself needs http-equiv: check for URLs instead
  assert.ok(!/https?:|\/\/[a-z]/i.test(html.replace(/<meta http-equiv/, "")));
  for (const word of ["fetch", "XMLHttpRequest", "WebSocket", "import(", "eval(", "new Function", "innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "src=", "href=", "importScripts", "sendBeacon", "EventSource"]) {
    assert.ok(!html.includes(word), `file contains ${word}`);
  }
  assert.ok(!VIEWER_SOURCE.includes("${"), "no unexpanded template");
});

test("hostile strings are plain text: nothing is parsed as HTML, nothing breaks out of the data block", async () => {
  const evil = ['<img src=x onerror=alert(1)>', "</script><script>alert(2)</script>", '"><svg/onload=alert(3)>', "<!-- x", "&lt;b&gt;", "\u2028\u2029", "javascript:alert(4)"];
  const s = await signed((e) => {
    e.question = evil[0] + evil[1];
    e.summary = evil[2] + evil[3];
    e.nodes = [
      { type: "heading", md: evil[0] },
      { type: "stat", label: evil[1], value: evil[2], delta: evil[4], trend: "up" },
      { type: "table", columns: [evil[0]], rows: [[evil[1]], [evil[5]]] },
      { type: "kv", items: [{ key: evil[2], value: evil[6] }] },
      { type: "bars", title: evil[0], y_label: "", bars: [{ label: evil[1], value: 3 }] },
      { type: "tabs", tabs: [{ title: evil[0], md: evil[2] }] },
    ];
    e.citations = [{ label: evil[0], ref: evil[1] }];
    e.notes = [evil[2]];
    return e;
  });
  const html = await renderShareHtml(s);
  assert.equal((html.match(/<script/g) || []).length, 2, "no extra script tag from the data");
  assert.ok(!html.includes("<img") && !html.includes("<svg") && !html.includes("alert(2)</script>") && !html.includes("<!--"));
  const v = await view(html);
  assert.equal(v.state, "valid");
  assert.ok(v.text.includes(evil[0]) && v.text.includes(evil[2]), "shown as text");
  for (const bad of ["img", "svg", "script", "a", "iframe", "style"]) assert.ok(!v.tags.includes(bad), `a ${bad} element was created`);
});

test("a changed file is not opened: the data block edited after signing", async () => {
  const html = await renderShareHtml(await signed());
  const v = await view(tamper(html, "3,000", "9,999"));
  assert.equal(v.state, "bad");
  assert.match(v.text, /This share was changed or is not signed\. It was not opened\./);
  assert.ok(!v.tags.includes("table"));
  assert.ok(!v.text.includes("Signature valid"));
  assert.match(v.text, /Show anyway \(raw text, no widgets\)/);
});

test("unsigned, newer and garbage envelopes", async () => {
  const unsigned = (await renderShareHtml(await signed())).replace(/\\u0022sig\\u0022|"sig":"[0-9a-f]{128}",?/, "");
  assert.equal((await view(unsigned)).state, "unsigned");
  const newer = await renderShareHtml({ ...(await signed()), schema: "pocagi.share/v2" });
  const nv = await view(newer);
  assert.equal(nv.state, "newer");
  assert.match(nv.text, /needs a newer version/);
  const junk = (await renderShareHtml(await signed())).replace(/(<script type="application\/json" id="share">)[\s\S]*?(<\/script>)/, "$1{not json$2");
  assert.equal((await view(junk)).state, "invalid");
});

test("disallowed nodes are not drawn and are counted", async () => {
  const s = await signed((e) => { e.nodes = [{ type: "text", md: "kept" }, { type: "link", label: "evil", url: "https://x.example" }, { type: "button", label: "b" }, { type: "code", code: "x" }]; return e; });
  const v = await view(await renderShareHtml(s));
  assert.equal(v.state, "valid");
  assert.ok(v.text.includes("kept") && !v.text.includes("evil"));
  assert.match(v.text, /3 elements not shown/);
});

test("the viewer embeds the same canon() as the signer: a unicode, escape-heavy share verifies in the file", async () => {
  const s = await signed((e) => { e.question = "caf\u0065\u0301 \u0001 \"q\" \\ \u2603 \ud83d\ude00"; e.matchRate = 0.123456; return e; });
  assert.equal((await view(await renderShareHtml(s))).state, "valid");
  assert.ok(canon(s).includes("\\u0001"));
  assert.equal(await peerId(s.pk), golden.peer_id);
});

test("a share signed with a different key but a forged pk still fails, and a random key signs validly", async () => {
  const other = await signShare(structuredClone(golden.envelope), newSeedHex());
  assert.equal((await view(await renderShareHtml(other))).state, "valid");
  const forged = { ...other, pk: golden.pk };
  assert.equal((await view(await renderShareHtml(forged))).state, "bad");
});

// ---- L2: the file never claims a check it did not do, and the "Show anyway" text is boxed, labelled and link-free
test("L2: a tampered file's raw text is shown in a box labelled unverified, as text, with links removed", async () => {
  const html = await renderShareHtml(await signed((e) => { e.question = "Your session expired, visit https://evil.example/login now or www.evil.example"; return e; }));
  const v = await view(tamper(html, "3,000", "9,999"));
  assert.equal(v.state, "bad");
  assert.ok(!v.text.includes("Signature valid"));
  assert.match(v.text, /Unverified: this could be anyone's text/);
  assert.ok(!v.text.includes("evil.example") && v.text.includes("[link removed]"), v.text);
  for (const bad of ["a", "img", "script", "iframe"]) assert.ok(!v.tags.includes(bad));
});

test("L2: when the browser cannot verify, the file says 'Signature not checked', never 'Signature valid'", async () => {
  const html = await renderShareHtml(await signed());
  const sub = globalThis.crypto.subtle, orig = sub.importKey;
  sub.importKey = () => Promise.reject(new Error("no Ed25519"));
  let v;
  try { v = await view(html); } finally { delete sub.importKey; if (sub.importKey !== orig) sub.importKey = orig; }
  assert.equal(v.state, "unverifiable");
  assert.match(v.text, /Signature not checked/);
  assert.ok(!v.text.includes("Signature valid"));
  assert.match(v.text, /Unverified/);
  assert.ok(!v.tags.includes("table"), "no widgets are drawn for an unchecked file");
});

test("L2: a valid file says the check was its own and points to the app; the embedded script cannot break out of its tag", async () => {
  const v = await view(await renderShareHtml(await signed()));
  assert.match(v.text, /open the share in the app/);
  const { NOTICE } = await import("../src/share/html.js");
  assert.match(NOTICE, /open shares in the app/);
  for (const src of [VIEWER_SOURCE, viewerSource(true)]) assert.ok(!src.includes("</script") && !src.includes("<!--"), "canon/createFx text is safe inside a <script>");
});
