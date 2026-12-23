// Node-only loader for the KISS backend (tests and scripts). Not for browser bundles.
// pkg/ (wasm-pack output) has no "type":"module", so the ESM glue is imported as a data: URL.
import fs from "node:fs";
import path from "node:path";

/** Returns a loader for createKissAgentLoop({ kiss: { loader } }), or null when `dir` is absent. */
export function kissLoaderFromDir(dir) {
  const glue = path.join(dir, "kiss_core_wasm.js");
  const wasm = path.join(dir, "kiss_core_wasm_bg.wasm");
  if (!fs.existsSync(glue) || !fs.existsSync(wasm)) return null;
  let p = null;
  return () => {
    p ??= (async () => {
      const src = fs.readFileSync(glue, "utf8");
      const mod = await import(`data:text/javascript;base64,${Buffer.from(src).toString("base64")}`);
      mod.initSync({ module: fs.readFileSync(wasm) });
      return mod;
    })();
    return p;
  };
}
