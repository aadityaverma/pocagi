// Regenerates keys.json: TEST ONLY Ed25519 keys for the release verifier tests. Seeds are sha256 of fixed labels, so
// the output is deterministic. These are NOT production keys and must never be pinned in a real sw.js
// (build.sh refuses a pinned keyId that appears in keys.json). Run: node test/fixtures/release/gen_keys.mjs
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { publicKeyHex } from "../../../src/share/sign.js";
import { keyIdOf } from "../../../src/release/manifest.js";

const roles = [
  ["release", "pocagi TEST ONLY fixture key: release A"],
  ["release", "pocagi TEST ONLY fixture key: release B"],
  ["release", "pocagi TEST ONLY fixture key: release C"],
  ["rotation", "pocagi TEST ONLY fixture key: rotation A"],
  ["share", "pocagi TEST ONLY fixture key: share author"],
];
const out = { _warning: "TEST ONLY fixture keys. Never use or pin in production.", keys: {} };
for (const [role, label] of roles) {
  const seed = createHash("sha256").update(label).digest("hex");
  const pk = await publicKeyHex(seed);
  const name = label.split(": ")[1].replace(/ /g, "_");
  out.keys[name] = { role, label, seed, pk, keyId: await keyIdOf(pk) };
}
writeFileSync(new URL("./keys.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
console.log(Object.entries(out.keys).map(([n, k]) => `${n} ${k.keyId}`).join("\n"));
