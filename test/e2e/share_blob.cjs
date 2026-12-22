// A tiny in-memory implementation of the pocagi.com blob endpoint (spec A2 section 3.1), for the browser tests only:
// the real endpoint does not exist yet (server/app.ts is hand-edited on the VPS). Installed on a Playwright context
// with `route`, so every page of that context talks to it instead of the dev server. Mirrors the contract:
//   POST /api/share[?ttl=7d|30d]   body octet-stream, 29 B..192 KiB  -> 201 {id, expiresAt, deleteToken}
//   GET /api/share/<id>            -> 200 bytes (Cache-Control private, CORP/CORS open) | 404 (missing or expired)
//   DELETE /api/share/<id>         header X-Delete-Token -> 204 (403 for a wrong token)
const crypto = require("node:crypto");

const MAX = 192 * 1024;
const MIN = 29;
const b64u = (b) => Buffer.from(b).toString("base64url");

function createBlobStore() {
  const blobs = new Map(); // id -> {bytes, expiresAt, token}
  const log = []; // [method, status] of every request, to assert on
  const store = {
    blobs,
    log,
    /** Install on a BrowserContext (before pages open). `down` simulates an unreachable server. */
    async install(context, { down = false } = {}) {
      await context.route(/\/api\/share(\/|\?|$)/, async (route) => {
        const req = route.request();
        const url = new URL(req.url());
        const id = url.pathname.split("/")[3];
        const reply = (status, opts = {}) => { log.push([req.method(), status]); return route.fulfill({ status, ...opts }); };
        if (down) return route.abort("connectionrefused");
        if (req.method() === "POST") {
          const body = req.postDataBuffer() || Buffer.alloc(0);
          if (body.length > MAX) return reply(413);
          if (body.length < MIN) return reply(400);
          const ttl = url.searchParams.get("ttl");
          if (ttl && ttl !== "7d" && ttl !== "30d") return reply(400);
          const newId = b64u(crypto.randomBytes(16));
          const token = b64u(crypto.randomBytes(16));
          const expiresAt = new Date(Date.now() + (ttl === "7d" ? 7 : 30) * 86400e3).toISOString().replace(/\.\d+Z$/, "Z");
          blobs.set(newId, { bytes: Buffer.from(body), expiresAt, token: crypto.createHash("sha256").update(token).digest("hex") });
          return reply(201, { contentType: "application/json", body: JSON.stringify({ id: newId, expiresAt, deleteToken: token }), headers: { "access-control-allow-origin": "*" } });
        }
        const rec = id && blobs.get(id);
        if (req.method() === "GET") {
          if (!rec || Date.parse(rec.expiresAt) < Date.now()) return reply(404, { body: "not found" });
          return reply(200, { contentType: "application/octet-stream", body: rec.bytes, headers: { "cache-control": "private, max-age=60", "cross-origin-resource-policy": "cross-origin", "access-control-allow-origin": "*" } });
        }
        if (req.method() === "DELETE") {
          const given = crypto.createHash("sha256").update(req.headers()["x-delete-token"] || "").digest("hex");
          if (!rec || rec.token !== given) return reply(403);
          blobs.delete(id);
          return reply(204);
        }
        return reply(405);
      });
    },
    /** Replace the stored bytes of a share (to test a tampered blob). */
    replace(id, bytes) { blobs.get(id).bytes = Buffer.from(bytes); },
    only() { const k = [...blobs.keys()]; if (k.length !== 1) throw new Error(`expected 1 blob, have ${k.length}`); return [k[0], blobs.get(k[0])]; },
  };
  return store;
}

module.exports = { createBlobStore, MAX, MIN };
