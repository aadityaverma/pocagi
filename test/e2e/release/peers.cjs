// "Peers" for the release suite. The real channel-2 transport (WebRTC) needs the egui app and a signalling room; this
// suite instead tests everything that must hold *whatever carries the bytes*: the worker verifies the manifest and every
// chunk itself, so a hostile or broken carrier can only cause a refusal. A peer here is anything with
//   manifest(manifestHash) -> object | null     chunk(sha256) -> Buffer | null
// PagePeer reads what a real seeder tab holds (its caches); DiskPeer is a rogue that serves a build from disk;
// Tamper wraps either one and flips a byte in chosen chunks. `pull` is the page's job of spec 10.3, step by step.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const sha256 = (buf) => crypto.createHash("sha256").update(buf).digest("hex");

class PagePeer {
  constructor(page) { this.page = page; this.served = []; }
  async committed() { return (await this.page.evaluate(() => __rel.sw({ t: "status" }))).committed; }
  async manifest(hash) {
    const t = await this.page.evaluate((h) => __rel.getManifestText(h), hash);
    return t === null ? null : JSON.parse(t);
  }
  async chunk(h) {
    this.served.push(h);
    const b64 = await this.page.evaluate((x) => __rel.getChunk(x), h);
    return b64 === null ? null : Buffer.from(b64, "base64");
  }
}

class DiskPeer {
  constructor(build) {
    this.build = build;
    this.served = [];
    this.chunks = new Map();
    const cs = build.manifest.chunkSize;
    for (const f of build.manifest.files) {
      const bytes = fs.readFileSync(path.join(build.contentDir, ...f.path.split("/")));
      f.chunks.forEach((h, i) => this.chunks.set(h, bytes.subarray(i * cs, Math.min(bytes.length, (i + 1) * cs))));
    }
  }
  async manifest(hash) { return hash === this.build.hash ? this.build.manifest : null; }
  async chunk(h) { this.served.push(h); const b = this.chunks.get(h); return b ? Buffer.from(b) : null; }
}

/** `inner` with one byte flipped in each chunk named in `hashes` (every time, or only the first time with once). */
class Tamper {
  constructor(inner, hashes, { once = false } = {}) { this.inner = inner; this.hashes = new Set(hashes); this.once = once; this.tampered = []; }
  manifest(h) { return this.inner.manifest(h); }
  async chunk(h) {
    const b = await this.inner.chunk(h);
    if (!b || !this.hashes.has(h)) return b;
    if (this.once) this.hashes.delete(h);
    const bad = Buffer.from(b);
    bad[0] ^= 0xff;
    this.tampered.push(h);
    return bad;
  }
}

/**
 * Spec 10.3 against `peer`: manifest -> stage-begin -> fetch what the worker needs -> stage-commit.
 *   hostile  true: a page that skips its own hash check and writes whatever it was sent (the worker must still refuse)
 *   build    { stamp, hash } of the build wanted
 * Returns { begin, commit?, fetched: [hash], rejected: [{hash, why}] }.
 */
async function pull(page, peer, build, { hostile = false, source = "peers" } = {}) {
  const out = { begin: null, commit: null, fetched: [], rejected: [] };
  const manifest = await peer.manifest(build.hash);
  if (!manifest) { out.rejected.push({ hash: build.hash, why: "peer has no such manifest" }); return out; }
  out.begin = await page.evaluate((m) => __rel.sw({ t: "stage-begin", manifest: m }), manifest);
  if (!out.begin.ok) return out;
  for (const h of out.begin.need) {
    const bytes = await peer.chunk(h);
    if (!bytes) { out.rejected.push({ hash: h, why: "peer does not have it" }); continue; }
    if (!hostile && sha256(bytes) !== h) { out.rejected.push({ hash: h, why: "hash" }); continue; } // never written
    await page.evaluate(([x, b64]) => __rel.putChunk(x, b64), [h, bytes.toString("base64")]);
    out.fetched.push(h);
  }
  out.commit = await page.evaluate(([b, mh, src]) => __rel.sw({ t: "stage-commit", build: b, manifestHash: mh, source: src }), [build.stamp, build.hash, source]);
  return out;
}

/** Hashes of every chunk in a build's manifest. */
const chunksOf = (build) => build.manifest.files.flatMap((f) => f.chunks);

module.exports = { PagePeer, DiskPeer, Tamper, pull, chunksOf, sha256 };
