// RECORD COPY ONLY. The source of truth is the copy running on the VPS (~/search_api.ts); this file is
// never synced to the VPS from the repo, and it is deliberately NOT wired into server/app.ts here.
// It lives in the repo so the contract the pocagi search adapter (src/ui/search/sources.js) is written
// against can be read and tested (test/ui_search_contract.test.js). Copied unchanged from the deployed file
// (received 2026-12-23) apart from this header.
//
// Web search for pocagi.com (B3). Proxies to a local SearXNG (127.0.0.1:8888, systemd searxng.service).
// Mounted by app.ts, for pocagi hosts, before static files:
//
//   import { handleSearch } from "./search_api.ts";
//   const searched = await handleSearch(req, url, ip); if (searched) return searched;
//
// Contract: GET /search?q=<text, <=256 chars>[&pageno=1..5][&language=xx[-YY]][&time_range=day|week|month|year]
//   [&categories=general|news|science|it|images|videos]
//   -> 200 {query, results:[{title,url,content,engine,publishedDate?,img_src?}], suggestions, answers, infoboxes}
//   400 bad query | 403 blocklisted | 405 not GET | 429 + Retry-After | 502/503/504 upstream trouble.
// Open to every visitor unless blocklisted. Blocklist: one IP or CIDR (v4 or v6) per line, "#" comments,
// in SEARCH_BLOCKLIST (default /home/ubuntu/search-blocklist.txt); reloaded when the file changes, no redeploy.
// Limits: 20 searches/minute per IP (by salted hash), at most 4 in flight overall.
// Logging: never the query, IP or user agent. Only route, status and timing go to the console.
import { readFile, stat } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";

const UPSTREAM = process.env.SEARXNG_URL ?? "http://127.0.0.1:8888";
const BLOCKLIST = process.env.SEARCH_BLOCKLIST ?? "/home/ubuntu/search-blocklist.txt";
const MAX_Q = 256;
const PER_MIN = Number(process.env.SEARCH_PER_MIN ?? 20);
const MAX_INFLIGHT = 4;
const TIMEOUT_MS = 8_000;
const MAX_RESULTS = 20;
const CATEGORIES = new Set(["general", "news", "science", "it", "images", "videos"]);
const TIME_RANGES = new Set(["day", "week", "month", "year"]);
const LANG_RE = /^[a-z]{2}(-[A-Z]{2})?$/;

function headers(extra: Record<string, string> = {}): Headers {
  const h = new Headers(extra);
  h.set("Cross-Origin-Opener-Policy", "same-origin");
  h.set("Cross-Origin-Embedder-Policy", "require-corp");
  h.set("Cross-Origin-Resource-Policy", "same-origin");
  h.set("X-Content-Type-Options", "nosniff");
  h.set("Cache-Control", "no-store");
  return h;
}
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: headers({ "Content-Type": "application/json", ...extra }) });

// ---- blocklist (IPv4 and IPv6, exact or CIDR) ----
type Net = { v6: boolean; base: bigint; bits: number };
let nets: Net[] = [];
let blMtime = -1;
let blChecked = 0;

function parseIp(s: string): { v6: boolean; n: bigint } | null {
  s = s.trim();
  if (s.startsWith("::ffff:") && s.includes(".")) s = s.slice(7); // IPv4-mapped
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) {
    const p = s.split(".").map(Number);
    if (p.some((x) => x > 255)) return null;
    return { v6: false, n: BigInt(((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]) };
  }
  if (!/^[0-9a-fA-F:]+$/.test(s) || !s.includes(":")) return null;
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const fill = halves.length === 2 ? 8 - head.length - tail.length : 0;
  const groups = [...head, ...Array(fill).fill("0"), ...tail];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return null;
  return { v6: true, n: groups.reduce((a, g) => (a << 16n) | BigInt(parseInt(g, 16)), 0n) };
}

function parseNet(line: string): Net | null {
  const [addr, len] = line.split("/");
  const ip = parseIp(addr);
  if (!ip) return null;
  const max = ip.v6 ? 128 : 32;
  const bits = len === undefined ? max : Number(len);
  if (!Number.isInteger(bits) || bits < 0 || bits > max) return null;
  const shift = BigInt(max - bits);
  return { v6: ip.v6, base: (ip.n >> shift) << shift, bits };
}

async function refreshBlocklist(): Promise<void> {
  const now = Date.now();
  if (now - blChecked < 10_000) return;
  blChecked = now;
  try {
    const st = await stat(BLOCKLIST);
    if (st.mtimeMs === blMtime) return;
    blMtime = st.mtimeMs;
    const text = await readFile(BLOCKLIST, "utf8");
    nets = text.split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean)
      .map(parseNet).filter((n): n is Net => n !== null);
  } catch {
    blMtime = -1;
    nets = []; // no file means nobody is blocked
  }
}

function blocked(ipText: string): boolean {
  const ip = parseIp(ipText);
  if (!ip) return false;
  const max = ip.v6 ? 128 : 32;
  return nets.some((n) => {
    if (n.v6 !== ip.v6) return false;
    const shift = BigInt(max - n.bits);
    return (ip.n >> shift) << shift === n.base;
  });
}

// ---- rate limit (salted IP hash, salt replaced daily and never stored) ----
const DAY = 86_400_000;
let salt = randomBytes(16).toString("hex");
let saltDay = Math.floor(Date.now() / DAY);
const hits = new Map<string, number[]>();
let inflight = 0;

function limited(ip: string): number {
  const day = Math.floor(Date.now() / DAY);
  if (day !== saltDay) { salt = randomBytes(16).toString("hex"); saltDay = day; hits.clear(); }
  const key = createHash("sha256").update(salt + ip).digest("hex").slice(0, 16);
  const now = Date.now();
  const list = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  if (list.length >= PER_MIN) {
    hits.set(key, list);
    return Math.max(1, Math.ceil((60_000 - (now - list[0])) / 1000));
  }
  list.push(now);
  hits.set(key, list);
  if (hits.size > 50_000) hits.clear(); // memory guard
  return 0;
}

type Hit = { title?: string; url?: string; content?: string; engine?: string; publishedDate?: string | null; img_src?: string };

export async function handleSearch(req: Request, url: URL, ip: string): Promise<Response | null> {
  if (url.pathname !== "/search") return null;
  const t0 = Date.now();
  const done = (r: Response) => { console.log(`[search] ${r.status} ${Date.now() - t0}ms`); return r; };

  if (req.method !== "GET") return done(json({ error: "GET only" }, 405, { Allow: "GET" }));
  await refreshBlocklist();
  if (blocked(ip)) return done(json({ error: "Search is not available from this address." }, 403));

  const q = (url.searchParams.get("q") ?? "").trim();
  if (!q) return done(json({ error: "Missing q" }, 400));
  if (q.length > MAX_Q) return done(json({ error: `q is longer than ${MAX_Q} characters` }, 400));

  const retry = limited(ip);
  if (retry) return done(json({ error: "Too many searches; try again shortly." }, 429, { "Retry-After": String(retry) }));
  if (inflight >= MAX_INFLIGHT) return done(json({ error: "Search is busy; try again shortly." }, 503, { "Retry-After": "2" }));

  const up = new URL("/search", UPSTREAM);
  up.searchParams.set("q", q);
  up.searchParams.set("format", "json"); // forced
  const pageno = Number(url.searchParams.get("pageno") ?? "1");
  if (Number.isInteger(pageno) && pageno >= 1 && pageno <= 5) up.searchParams.set("pageno", String(pageno));
  const lang = url.searchParams.get("language");
  if (lang && LANG_RE.test(lang)) up.searchParams.set("language", lang);
  const tr = url.searchParams.get("time_range");
  if (tr && TIME_RANGES.has(tr)) up.searchParams.set("time_range", tr);
  const cat = url.searchParams.get("categories");
  if (cat && CATEGORIES.has(cat)) up.searchParams.set("categories", cat);

  inflight++;
  try {
    const res = await fetch(up, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "error" });
    if (!res.ok) return done(json({ error: `Search upstream answered ${res.status}` }, 502));
    const data = (await res.json()) as {
      query?: string; results?: Hit[]; suggestions?: string[]; answers?: unknown[]; infoboxes?: unknown[];
    };
    const results = (data.results ?? []).slice(0, MAX_RESULTS).map((r) => ({
      title: r.title ?? "",
      url: r.url ?? "",
      content: r.content ?? "",
      engine: r.engine ?? "",
      ...(r.publishedDate ? { publishedDate: r.publishedDate } : {}),
      ...(r.img_src ? { img_src: r.img_src } : {}),
    }));
    return done(json({
      query: q,
      results,
      suggestions: (data.suggestions ?? []).slice(0, 10),
      answers: (data.answers ?? []).slice(0, 5),
      infoboxes: (data.infoboxes ?? []).slice(0, 2),
    }));
  } catch (err) {
    const timeout = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return done(json({ error: timeout ? "Search timed out" : "Search is unavailable" }, timeout ? 504 : 502));
  } finally {
    inflight--;
  }
}

// Exported for tests.
export const _test = { parseIp, parseNet, blocked: (ip: string, list: string[]) => {
  const saved = nets; nets = list.map(parseNet).filter((n): n is Net => n !== null);
  try { return blocked(ip); } finally { nets = saved; }
} };
