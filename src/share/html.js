// Standalone HTML export (spec section 6): one file, no external requests, a CSP that only allows the two inline
// blocks by hash. The envelope sits in a non-executable JSON block with `<`, `>`, `&`, U+2028/9 escaped; the viewer
// verifies the signature and draws with textContent only.
import { canon } from "./canon.js";
import { viewerSource } from "./viewer_script.js";

export const NOTICE = "Anyone who gets this file can read it. A file cannot prove it is genuine: open shares in the app to check them.";
const CSS = `body{font:15px/1.5 system-ui,sans-serif;max-width:860px;margin:2rem auto;padding:0 1rem;color:#1b1b1b}
h1{font-size:1.4rem}table{border-collapse:collapse;margin:.5rem 0}th,td{border:1px solid #ccc;padding:.25rem .6rem;text-align:left}
.stat{display:inline-block;margin:.3rem 1rem .3rem 0}.stat .val{font-size:1.4rem;font-weight:600}.meta{color:#666;font-size:.85rem}
.unverified{border:2px dashed #9a1b1b;padding:.5rem;margin:.5rem 0}.ok{color:#176b2c}.warn{color:#9a1b1b;font-weight:600}.summary{white-space:pre-wrap;background:#f5f5f5;padding:.6rem}.callout{background:#eef4ff;padding:.5rem}
.badge{background:#eee;border-radius:4px;padding:0 .4rem}.bar{display:flex;gap:.6rem;align-items:center}
.app{border:1px solid #ccc;border-radius:6px;padding:.6rem 1rem;margin:.8rem 0}.app .bar label{min-width:10rem}.app input[type=number]{width:8rem}`;

const sha = async (s) => "sha256-" + btoa(String.fromCharCode(...new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))));
const jsonForHtml = (text) => text.replace(/[<>&\u2028\u2029]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

/** share (signed envelope) -> the full HTML text. Async only because the CSP hashes use WebCrypto. */
export async function renderShareHtml(envelope) {
  const data = jsonForHtml(canon(envelope));
  const VIEWER_SOURCE = viewerSource(envelope?.app_export?.mode === "live");
  const csp = [
    "default-src 'none'",
    `script-src '${await sha(VIEWER_SOURCE)}'`,
    `style-src '${await sha(CSS)}'`,
    "img-src data:", "connect-src 'none'", "form-action 'none'", "base-uri 'none'",
  ].join("; ");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Shared analysis</title>
<style>${CSS}</style></head>
<body><div id="root"><noscript>This file needs JavaScript to check its signature and show the analysis.</noscript></div>
<script type="application/json" id="share">${data}</script>
<script>${VIEWER_SOURCE}</script>
</body></html>
`;
}

export const exportFileName = (createdAt) => `pocagi-share-${String(createdAt).slice(0, 10)}.html`;
