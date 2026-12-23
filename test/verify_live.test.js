// scripts/verify_live.sh (the deploy's live check): the comparison on fetched files, and the fetch with a stub curl.
// No network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = path.join(ROOT, "scripts", "verify_live.sh");
const BUILD = "20261224000000";
const INDEX = '<!doctype html>\n<body>\n<p>pocagi</p>\n</body>\n';
const SW = "self.addEventListener('fetch', () => {});\n";
const BEACON = INDEX.replace("</body>", '<script src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon=\'{}\'></script>\n</body>');
const sha = (s) => createHash("sha256").update(s).digest("hex");

/** A deployed tree with its manifest (only the fields the script reads) and the bodies "the site" answers with. */
function setup(t, bodies = {}, { sw = SW } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pocagi-verify-live-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, "web_demo");
  const fetched = path.join(tmp, "fetched");
  fs.mkdirSync(path.join(dir, "release"), { recursive: true });
  fs.mkdirSync(fetched);
  fs.writeFileSync(path.join(dir, "sw.js"), sw);
  fs.writeFileSync(path.join(dir, "release", `manifest-${BUILD}.json`),
    JSON.stringify({ files: [{ path: "index.html", sha256: sha(INDEX) }], sw: { sha256: sha(SW) } }));
  for (const client of ["curl", "chrome"]) {
    for (const [name, body] of [["root", INDEX], ["index", INDEX], ["sw", sw]]) {
      fs.writeFileSync(path.join(fetched, `${client}.${name}`), bodies[`${client}.${name}`] ?? body);
    }
  }
  return { tmp, dir, fetched };
}
const run = (args, env = {}) => spawnSync("bash", [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, ...env } });
const compare = (s) => run(["compare", s.dir, BUILD, s.fetched]);

test("identical bodies pass", (t) => {
  const r = compare(setup(t));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.match(/^ok /gm).length, 6);
});

test("a beacon injected for Chrome only fails and names the file, the client and both hashes", (t) => {
  const r = compare(setup(t, { "chrome.root": BEACON }));
  assert.equal(r.status, 1);
  assert.match(r.stderr, /MISMATCH: \/ fetched as chrome/);
  assert.ok(r.stderr.includes(sha(INDEX)) && r.stderr.includes(sha(BEACON)), r.stderr);
  assert.doesNotMatch(r.stderr, /fetched as curl/);
  assert.match(r.stderr, /edge proxy/);
});

test("a whitespace-only difference fails", (t) => {
  for (const [key, body] of [["curl.index", INDEX.replace("\n<p>", "<p>")], ["chrome.sw", `${SW}\n`]]) {
    const r = compare(setup(t, { [key]: body }));
    assert.equal(r.status, 1, key);
    assert.equal(r.stderr.match(/MISMATCH/g).length, 1, r.stderr);
  }
});

test("the kill switch copied over sw.js is compared with itself", (t) => {
  const kill = fs.readFileSync(path.join(ROOT, "src", "pwa", "sw_kill.js"), "utf8");
  const r = compare(setup(t, {}, { sw: kill }));
  assert.equal(r.status, 0, r.stderr);
});

test("no signed manifest is its own exit code", (t) => {
  const s = setup(t);
  assert.equal(run(["compare", s.dir, "20260101000000", s.fetched]).status, 4);
});

/** A `curl` on PATH that logs its arguments and serves the fixture bodies; a browser User-Agent gets the "chrome" ones. */
function stubCurl(s, status = "200") {
  const bin = path.join(s.tmp, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "curl"), `#!/bin/bash
echo "$*" >> "${s.tmp}/curl.log"
client=curl; out=; url=
while [ $# -gt 0 ]; do
  case "$1" in -o) out=$2; shift ;; -A) client=chrome; shift ;; http*) url=$1 ;; esac
  shift
done
case "$url" in */index.html) n=index ;; */sw.js) n=sw ;; *) n=root ;; esac
cp "${s.fetched}/$client.$n" "$out"
printf ${status}
`, { mode: 0o755 });
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}

test("fetches /, /index.html and /sw.js as curl and as Chrome, uncached and without a query", (t) => {
  const s = setup(t, { "chrome.index": BEACON });
  const r = run([s.dir, BUILD, "https://site.invalid"], stubCurl(s));
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /MISMATCH: \/index\.html fetched as chrome/);
  const calls = fs.readFileSync(path.join(s.tmp, "curl.log"), "utf8").trim().split("\n");
  assert.equal(calls.length, 6);
  assert.ok(calls.every((c) => c.includes("Cache-Control: no-cache") && !c.includes("?v=")));
  assert.equal(calls.filter((c) => /-A Mozilla\/5\.0 .*Chrome\/\d+/.test(c)).length, 3);
  assert.deepEqual(calls.map((c) => c.split(" ").pop()).slice(0, 3),
    ["https://site.invalid/", "https://site.invalid/index.html", "https://site.invalid/sw.js"]);
});

test("a fetch that is not 200 is not verified (exit 3)", (t) => {
  const s = setup(t);
  const r = run([s.dir, BUILD, "https://site.invalid"], stubCurl(s, "403"));
  assert.equal(r.status, 3);
  assert.match(r.stderr, /NOT verified/);
});
