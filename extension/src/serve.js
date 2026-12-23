// Answers chrome-extension://<id>/app/* from the verified offline copy (Chrome and Edge service worker only).
//
// Extension pages may not run inline scripts, so index.html's inline scripts are served as files. Both the rewritten
// page and those files are derived only from the verified index.html bytes. pwa.js is replaced with nothing: the
// origin's service worker is not registered here.
export const APP_DIR = "app/";
const INLINE_DIR = "__inline/";
const TOKEN_RE = /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;

function isInlineJs(attrs) {
  if (/\bsrc\s*=/i.test(attrs)) return false;
  const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase();
  return !type || type === "text/javascript" || type === "application/javascript" || type === "module";
}

/** { html, scripts }: the page with every inline script moved to scripts[i], referenced as __inline/<i>.js. */
export function externalizeInline(html) {
  const scripts = [];
  const out = html.replace(TOKEN_RE, (all, attrs, code) => {
    if (attrs === undefined || !isInlineJs(attrs)) return all;
    scripts.push(code);
    return `<script${attrs} src="./${INLINE_DIR}${scripts.length - 1}.js"></script>`;
  });
  return { html: out, scripts };
}

function respond(body, type, status = 200) {
  return new Response(body, {
    status,
    headers: {
      "Content-Type": type,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
      "Cross-Origin-Resource-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "no-store",
    },
  });
}
const JS = "application/javascript";
const missing = () => respond("not in the verified offline copy", "text/plain; charset=utf-8", 404);

/** `rel` is the path below app/ (no query); `readFile(path)` returns verified {bytes, type} or null. */
export async function serveApp(rel, readFile) {
  const path = rel === "" ? "index.html" : rel;
  if (path === "pwa.js") return respond("", JS);
  const inline = path.startsWith(INLINE_DIR) ? /^(\d{1,3})\.js$/.exec(path.slice(INLINE_DIR.length)) : null;
  const file = await readFile(inline ? "index.html" : path);
  if (!file) return missing();
  if (inline || path === "index.html") {
    const { html, scripts } = externalizeInline(new TextDecoder().decode(file.bytes));
    if (!inline) return respond(html, file.type);
    const code = scripts[Number(inline[1])];
    return code === undefined ? missing() : respond(code, JS);
  }
  return respond(file.bytes, file.type);
}
