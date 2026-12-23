// LIVE mirror check, skipped unless E2E_LIVE is set (a Mac/live step: it fetches from a public gateway).
//   E2E_LIVE=1 MIRROR_CID=<root cid> [MIRROR_GATEWAY=https://ipfs.io] [MIRROR_DNSLINK_HOST=pocagi.com] \
//     [MIRROR_KEYS=release/keys.json] node --test test/release_mirror_live.test.js
// Checks, from Node, that the gateway serves the signed manifest and that every file in it matches by sha256. Browser
// behaviour (service worker, COOP/COEP) is a separate manual/Playwright step: see docs/mirror-dnslink.md section 6.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";

const live = !!process.env.E2E_LIVE && !!process.env.MIRROR_CID;
const GW = (process.env.MIRROR_GATEWAY || "https://ipfs.io").replace(/\/+$/, "");
const base = `${GW}/ipfs/${process.env.MIRROR_CID}/`;
const get = async (rel) => {
  const r = await fetch(base + rel, { signal: AbortSignal.timeout(60_000) });
  assert.equal(r.status, 200, `${rel}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};

test("gateway serves index.html, sw.js and a manifest whose files all match", { skip: !live && "set E2E_LIVE=1 and MIRROR_CID" }, async () => {
  assert.match((await get("index.html")).toString(), /<html|<!doctype/i);
  assert.ok((await get("sw.js")).length > 0);
  const latest = JSON.parse((await get("release/latest.json")).toString());
  const manifest = JSON.parse((await get(`release/manifest-${latest.build}.json`)).toString());
  if (process.env.MIRROR_KEYS) {
    const R = await import("../scripts/release_manifest.mjs");
    const keys = await R.loadKeys(process.env.MIRROR_KEYS);
    const k = keys.keys.find((x) => x.keyId === manifest.keyId && x.role === "release");
    assert.ok(k, "manifest key is pinned");
    const { verifyBytes } = await import("../src/share/sign.js");
    assert.ok(await verifyBytes(R.signedBytesOf(manifest), k.pk, manifest.sig), "manifest signature");
  }
  for (const f of manifest.files) {
    const b = await get(f.path);
    assert.equal(b.length, f.size, f.path);
    assert.equal(createHash("sha256").update(b).digest("hex"), f.sha256, f.path);
  }
});

test("DNSLink host resolves to the same root (optional)", { skip: !(live && process.env.MIRROR_DNSLINK_HOST) && "needs MIRROR_DNSLINK_HOST" }, async () => {
  const { resolveTxt } = await import("node:dns/promises");
  const rec = (await resolveTxt(`_dnslink.${process.env.MIRROR_DNSLINK_HOST}`)).map((p) => p.join(""));
  assert.ok(rec.includes(`dnslink=/ipfs/${process.env.MIRROR_CID}`), `TXT records: ${rec.join(" | ")}`);
});
