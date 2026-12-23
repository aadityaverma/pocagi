// Encrypted share blobs for pocagi.com (spec A2-share-format-v1 section 3.1). The server stores opaque bytes: the
// key lives only in the link's #fragment, so it can never read a share. Mounted by app.ts:
//
//   import { handleShare } from "./share_api.ts";
//   ...inside fetch, for pocagi hosts, before static files:
//   const shared = await handleShare(req, url, clientIp(req, server)); if (shared) return shared;
//
// Contract: POST /api/share[?ttl=7d|30d] (29 B..192 KiB) -> 201 {id, expiresAt, deleteToken};
// GET /api/share/<id> -> 200 bytes | 404; DELETE /api/share/<id> + X-Delete-Token -> 204 | 403.
// Limits per IP: 10 uploads/hour, 40/day, 120 fetches/minute (429 + Retry-After). Global cap 20 GB (507).
// Logging: route, status, bytes, first 4 chars of the id. Never the full id, user agent, IP or body.
import { mkdir, readdir, readFile, rm, stat, writeFile, rename } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";

const DIR = process.env.SHARE_DIR ?? join(homedir(), "share_blobs"); // /home/ubuntu/share_blobs on the VPS
const MAX = 192 * 1024;
const MIN = 29;
const CAP_BYTES = Number(process.env.SHARE_CAP_BYTES ?? 20 * 1024 ** 3);
const DAY = 86_400_000;
const ID_RE = /^[A-Za-z0-9_-]{22}$/;

const b64u = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

let ready: Promise<void> | null = null;
let stored = 0; // bytes of live blobs on disk

// Rate limiting by a salted hash of the IP; the salt is replaced daily (and never written anywhere).
let salt = randomBytes(16).toString("hex");
let saltDay = Math.floor(Date.now() / DAY);
const hits = new Map<string, number[]>(); // `${kind}:${ipHash}` -> timestamps

function ipKey(ip: string): string {
  const day = Math.floor(Date.now() / DAY);
  if (day !== saltDay) { salt = randomBytes(16).toString("hex"); saltDay = day; hits.clear(); }
  return sha256(salt + ip).slice(0, 16);
}

/** Record one hit; null when allowed, else seconds to wait. */
function limit(kind: string, ip: string, rules: [number, number][]): number | null {
  const k = `${kind}:${ipKey(ip)}`;
  const now = Date.now();
  const longest = Math.max(...rules.map(([, w]) => w));
  const list = (hits.get(k) ?? []).filter((t) => now - t < longest);
  for (const [n, w] of rules) {
    const inside = list.filter((t) => now - t < w);
    if (inside.length >= n) return Math.max(1, Math.ceil((inside[0] + w - now) / 1000));
  }
  list.push(now);
  hits.set(k, list);
  return null;
}

type Meta = { size: number; expiresAt: string; token: string };

async function readMeta(id: string): Promise<Meta | null> {
  try { return JSON.parse(await readFile(join(DIR, `${id}.meta`), "utf8")); } catch { return null; }
}

async function remove(id: string, size: number) {
  await rm(join(DIR, id), { force: true });
  await rm(join(DIR, `${id}.meta`), { force: true });
  stored = Math.max(0, stored - size);
}

/** Delete expired blobs and recount what is stored. */
export async function sweep(): Promise<void> {
  await mkdir(DIR, { recursive: true, mode: 0o700 });
  let total = 0;
  for (const name of await readdir(DIR)) {
    if (!name.endsWith(".meta")) {
      if (ID_RE.test(name)) { try { await stat(join(DIR, `${name}.meta`)); } catch { await rm(join(DIR, name), { force: true }); } }
      continue;
    }
    const id = name.slice(0, -5);
    const m = await readMeta(id);
    if (!m || !ID_RE.test(id) || Date.parse(m.expiresAt) < Date.now()) { await remove(id, 0); continue; }
    total += m.size;
  }
  stored = total;
}

function init(): Promise<void> {
  if (!ready) {
    ready = sweep();
    setInterval(() => { sweep().catch((e) => console.log(`[share] sweep failed: ${e}`)); }, 6 * 3600_000).unref?.();
  }
  return ready;
}

function log(route: string, status: number, bytes: number, id = "") {
  console.log(`[share] ${route} ${status} ${bytes}B${id ? ` id=${id.slice(0, 4)}…` : ""}`);
}

function reply(status: number, body: BodyInit | null, headers: Record<string, string> = {}): Response {
  const h = new Headers(headers);
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Cache-Control", h.get("Cache-Control") ?? "no-store");
  h.set("Access-Control-Allow-Origin", "*");
  h.set("Cross-Origin-Resource-Policy", "cross-origin");
  return new Response(body, { status, headers: h });
}

const tooMany = (s: number) => reply(429, "slow down", { "Retry-After": String(s) });

/** Handle /api/share requests; null for any other path. */
export async function handleShare(req: Request, url: URL, ip: string): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/api/share" && !p.startsWith("/api/share/")) return null;
  await init();
  const id = p.startsWith("/api/share/") ? p.slice("/api/share/".length) : "";

  if (req.method === "OPTIONS") {
    return reply(204, null, { "Access-Control-Allow-Methods": "GET, POST, DELETE", "Access-Control-Allow-Headers": "Content-Type, X-Delete-Token", "Access-Control-Max-Age": "600" });
  }

  if (req.method === "POST" && !id) {
    const wait = limit("up", ip, [[10, 3600_000], [40, DAY]]);
    if (wait) { log("POST", 429, 0); return tooMany(wait); }
    const ttl = url.searchParams.get("ttl");
    if (ttl !== null && ttl !== "7d" && ttl !== "30d") { log("POST", 400, 0); return reply(400, "bad ttl"); }
    const declared = Number(req.headers.get("content-length") ?? "0");
    if (declared > MAX) { log("POST", 413, declared); return reply(413, "too large"); }
    // Read with a running count, so a missing or lying Content-Length can't push past the cap.
    const chunks: Uint8Array[] = [];
    let n = 0;
    if (req.body) {
      for await (const c of req.body as unknown as AsyncIterable<Uint8Array>) {
        n += c.byteLength;
        if (n > MAX) { log("POST", 413, n); return reply(413, "too large"); }
        chunks.push(c);
      }
    }
    if (n < MIN) { log("POST", 400, n); return reply(400, "too small"); }
    if (stored + n > CAP_BYTES) { log("POST", 507, n); return reply(507, "storage full"); }
    const newId = b64u(randomBytes(16));
    const token = b64u(randomBytes(16));
    const expiresAt = new Date(Date.now() + (ttl === "7d" ? 7 : 30) * DAY).toISOString().replace(/\.\d+Z$/, "Z");
    const body = Buffer.concat(chunks);
    await writeFile(join(DIR, `${newId}.tmp`), body, { mode: 0o600 });
    await writeFile(join(DIR, `${newId}.meta`), JSON.stringify({ size: n, expiresAt, token: sha256(token) } satisfies Meta), { mode: 0o600 });
    await rename(join(DIR, `${newId}.tmp`), join(DIR, newId));
    stored += n;
    log("POST", 201, n, newId);
    return reply(201, JSON.stringify({ id: newId, expiresAt, deleteToken: token }), { "Content-Type": "application/json" });
  }

  if (!ID_RE.test(id)) { log(req.method, 404, 0); return reply(404, "not found"); }

  if (req.method === "GET") {
    const wait = limit("get", ip, [[120, 60_000]]);
    if (wait) { log("GET", 429, 0); return tooMany(wait); }
    const m = await readMeta(id);
    if (!m || Date.parse(m.expiresAt) < Date.now()) { log("GET", 404, 0, id); return reply(404, "not found"); }
    let bytes: Buffer;
    try { bytes = await readFile(join(DIR, id)); } catch { log("GET", 404, 0, id); return reply(404, "not found"); }
    log("GET", 200, bytes.length, id);
    return reply(200, bytes, { "Content-Type": "application/octet-stream", "Cache-Control": "private, max-age=60" });
  }

  if (req.method === "DELETE") {
    const m = await readMeta(id);
    const given = sha256(req.headers.get("x-delete-token") ?? "");
    if (!m || m.token !== given) { log("DELETE", 403, 0, id); return reply(403, "forbidden"); }
    await remove(id, m.size);
    log("DELETE", 204, 0, id);
    return reply(204, null);
  }

  return reply(405, "method not allowed", { Allow: "GET, POST, DELETE" });
}
