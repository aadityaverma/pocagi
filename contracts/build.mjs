// Compile the contracts to contracts/out/*.json (abi + bytecode). `node build.mjs`
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const here = fileURLToPath(new URL(".", import.meta.url));

export function compile({ tests = false } = {}) {
  const solc = createRequire(import.meta.url)("solc");
  const files = ["src/PocagiTabs.sol", "src/TestCredit.sol", ...(tests ? ["test/Hostile.sol"] : [])];
  const input = {
    language: "Solidity",
    sources: Object.fromEntries(files.map((f) => [f, { content: readFileSync(here + f, "utf8") }])),
    settings: { optimizer: { enabled: true, runs: 200 }, evmVersion: "paris", outputSelection: { "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences"] } } },
  };
  const out = JSON.parse(solc.compile(JSON.stringify(input)));
  const bad = (out.errors || []).filter((e) => e.severity === "error" || e.severity === "warning");
  if (bad.length) throw new Error(bad.map((e) => e.formattedMessage).join("\n"));
  const res = {};
  for (const f of files) for (const [name, c] of Object.entries(out.contracts[f])) {
    // `immutables`: byte offsets of the 32-byte slots the constructor fills in (PocagiTabs: only the token address).
    const run = c.evm.deployedBytecode, immutables = Object.values(run.immutableReferences || {}).flat().map((r) => r.start);
    res[name] = { abi: c.abi, bytecode: "0x" + c.evm.bytecode.object, runtime: "0x" + run.object, immutables };
  }
  return res;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  mkdirSync(here + "out", { recursive: true });
  for (const [n, c] of Object.entries(compile())) if (n !== "IERC20") writeFileSync(`${here}out/${n}.json`, JSON.stringify(c) + "\n");
  console.log("compiled");
}
