// Compile the contracts and serve the deploy page to this computer only. `node deploy/serve.mjs [port]`
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { compile } from "../build.mjs";
const here = fileURLToPath(new URL(".", import.meta.url));

export async function startServer(port = 0) {
  const { TestCredit, PocagiTabs } = compile();
  const page = buildSync({ entryPoints: [here + "page.js"], bundle: true, format: "iife", write: false }).outputFiles[0].text;
  const files = {
    "/": ["text/html", readFileSync(here + "index.html", "utf8")],
    "/page.js": ["text/javascript", page],
    "/contracts.json": ["application/json", JSON.stringify({ TestCredit, PocagiTabs })],
  };
  const server = createServer((req, res) => {
    const f = req.method === "GET" && Object.hasOwn(files, req.url) ? files[req.url] : null;
    if (!f) return res.writeHead(404).end();
    res.writeHead(200, {
      "content-type": `${f[0]}; charset=utf-8`, "cache-control": "no-store", "referrer-policy": "no-referrer",
      // The page can reach nothing but this server; everything on the chain goes through the wallet.
      "content-security-policy": "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    }).end(f[1]);
  });
  await new Promise((ok, no) => server.once("error", no).listen(port, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${server.address().port}/`, stop: () => { server.close(); server.closeAllConnections(); } };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { url } = await startServer(Number(process.argv[2] || 8790));
  console.log(`Open ${url} in the browser that has your wallet. Ctrl+C to stop.`);
}
