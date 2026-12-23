// `globalThis.pocagiShare`: the page-side bridge of the share flow (spec A2-share-format-v1, sections 2-6). The egui chat
// calls it with JSON strings and gets JSON strings back (like pocagiDocs); every method resolves (never rejects) with
// `{ok:false, error|errors}` on failure, so the wasm side has one shape to parse.
//
//   preview(json)    {question, queries:[Query], options?:{allowRows, shareName, allowWhatIf}} -> redacts through the docs
//                    worker (the peer gate, unchanged), signs, and returns {ok, envelope (signed, exactly what is shared),
//                    preview:{summary, removedSummary, counts, sizes, raw, ...}, signer:{peerId}}. Remembers it as "the
//                    share" for publish() / exportHtml(): what you saw is what goes out.
//   publish(json)    {target:"server"|"peer"} -> {ok, link, target, bytes, expiresAt?, deleteToken?}. Server: encrypt +
//                    POST /api/share (key stays in the #fragment). Peer: encrypt + Helia add/provide, link `p1.<cid>.<key>`.
//   exportHtml()     -> {ok, filename, bytes}; downloads a standalone pocagi-share-<date>.html.
//   appSuggest(json) / appBuild(json)   sheet -> app (src/share/app_export.js): candidates, then the signed app that exportHtml()/publish() send.
//   open(link, {peers?}) link or "#share=..." -> {ok, state:"valid", peerId, envelope} | {ok:false, state, code, message, ...}.
//                    Strips the fragment from the address bar first (the key must not stay in history). A `p1` (peer) link does NOT
//                    start the Helia node (which connects this browser to other peers) until the caller passes {peers:true}, i.e.
//                    the user clicked "Fetch from peers": until then it answers {ok:false, state:"needs_peers", code:"needs_peers"}.
//   stopSharing()    stops the page's Helia node (a peer link then stops resolving from this tab).
//   mine()           -> {ok, shares:[{id, title, publishedAt, expiresAt}]}: the encrypted links this browser published to
//                    the server and has not deleted (newest first, expired ones dropped). Delete tokens are never returned.
//   remove(json)     {id} -> {ok, id, gone?} | {ok:false, error}. Deletes that copy from the server with the delete token
//                    this browser kept, then forgets it. `gone:true` when the server no longer had it (expired / deleted).
//
// Published links: ("pocagi.share.mine" in localStorage) {id, deleteToken, title, publishedAt, expiresAt}, at most
// MINE_MAX. The delete token is the only way to remove a copy before it expires; it stays in this browser.
//
// Signing key: a dedicated Ed25519 share key kept in localStorage ("pocagi.share.seed"), NOT the swarm identity. The swarm
// seed lives in sessionStorage per tab and only exists once the Swarm tab has started, so a share signed with it would
// change author on every tab and could not be created before the swarm ran. Same key format (32-byte seed, hex), same
// peer id derivation (SHA-256(pk)[..8]); "signed by a stable key" is what the viewer promises, not "by this swarm peer".
//
// Overlap history: the row sets a share released are written (docs worker `shareCommit`) only after the share actually
// went out (upload ok / Helia add ok / file handed to the browser), once per preview.
import { signShare, newSeedHex, publicKeyHex, peerId, verifyShare } from "./share/sign.js";
import { sealShare, buildLink, parseLink, openLink, uploadBlob, deleteBlob, DEFAULT_BASE } from "./share/seal.js";
import { renderShareHtml, exportFileName } from "./share/html.js";

export const SEED_KEY = "pocagi.share.seed";
export const MINE_KEY = "pocagi.share.mine";
export const MINE_MAX = 50;
const ID = /^[A-Za-z0-9_-]{22}$/;
const HELIA_PROVIDE_MS = 8_000;

const jsonOf = (v) => (typeof v === "string" && v ? JSON.parse(v) : v || {});
const fail = (error, extra = {}) => ({ ok: false, error: String(error?.message ?? error), ...extra });

function classify(e) {
  const m = String(e?.message ?? e);
  if (m === "incomplete") return { code: "incomplete", message: "The link is incomplete. Ask the sender to copy it again." };
  if (/not found or expired/.test(m)) return { code: "notfound", message: "This share was not found. It may have expired or been deleted." };
  if (/timed out|failed to fetch|networkerror|load failed|fetch failed|need a Helia|Helia/i.test(m) || e instanceof TypeError) {
    return { code: "unreachable", message: "Could not reach the share. Check your connection, or ask the sender (a peer link only works while their tab is open)." };
  }
  if (/over the (size )?limit|over the size cap/.test(m)) return { code: "toolarge", message: "This share is larger than allowed and was not opened." };
  return { code: "invalid", message: "Not a valid share." };
}

/** @param {object} [d] injectable dependencies (tests); defaults read the page. */
export function createShareBridge(d = {}) {
  const g = globalThis;
  const docs = () => d.docs || g.pocagiDocs;
  const store = () => { try { return d.storage ?? g.localStorage ?? null; } catch { return null; } };
  const doFetch = (...a) => (d.fetch || g.fetch.bind(g))(...a);
  const base = () => d.base ?? (g.location?.origin && /^https?:/.test(g.location.origin) ? g.location.origin + "/" : DEFAULT_BASE);
  const helia = () => (d.helia ? d.helia() : g.pocagiHelia?.get());
  const mark = (n) => { try { (d.meter || g.pocagiMeter)?.mark?.("files", n); } catch {} };
  const build = d.build ?? (() => { try { return (new URL(g.document?.currentScript?.src ?? "").searchParams.get("v") || "web").slice(0, 8); } catch { return "web"; } })();

  let memSeed = null;
  async function seed() {
    const s = store();
    try {
      const have = s?.getItem(SEED_KEY);
      if (have && /^[0-9a-f]{64}$/.test(have)) return have;
    } catch {}
    const fresh = memSeed || newSeedHex();
    try { s?.setItem(SEED_KEY, fresh); } catch { memSeed = fresh; }
    return fresh;
  }

  let last = null; // {signed, token, committed, preview}

  let memMine = null; // when localStorage is unavailable
  const now = () => (d.now ? d.now() : Date.now());
  function readMine() {
    let list = memMine;
    try { const raw = store()?.getItem(MINE_KEY); if (raw) list = JSON.parse(raw); } catch {}
    if (!Array.isArray(list)) return [];
    return list.filter((r) => r && ID.test(r.id) && typeof r.deleteToken === "string" && !(Date.parse(r.expiresAt) < now()));
  }
  function writeMine(list) {
    const keep = list.slice(0, MINE_MAX);
    memMine = keep;
    try { store()?.setItem(MINE_KEY, JSON.stringify(keep)); } catch {}
  }
  const titleOf = (env) => String(env?.app_export?.title || env?.question || env?.summary || "Shared analysis").replace(/\s+/g, " ").trim().slice(0, 80);

  async function commit() {
    if (!last || last.committed || !last.token) return;
    last.committed = true;
    try { await docs().shareCommit(last.token); } catch { /* history is best effort; the share already went out */ }
  }

  const api = {
    async preview(input) {
      try {
        const req = jsonOf(input);
        const built = jsonOf(await docs().shareBuild({ ...req, app: { build, web: "pocagi" } }));
        if (!built.ok) return JSON.stringify({ ok: false, errors: built.errors || ["Nothing can be shared."], removed: built.removed || [] });
        const sk = await seed();
        const signed = await signShare(built.envelope, sk);
        last = { signed, token: built.token, committed: false, preview: built.preview };
        return JSON.stringify({ ok: true, errors: [], envelope: signed, preview: built.preview, removed: built.removed || [], signer: { peerId: await peerId(signed.pk) } });
      } catch (e) {
        return JSON.stringify({ ok: false, errors: [String(e?.message ?? e)] });
      }
    },

    /** Sheet -> app: what-if candidates of an open spreadsheet {file} -> {inputs, outputs}. */
    async appSuggest(input) {
      try {
        return JSON.stringify({ ok: true, ...jsonOf(await docs().appSuggest(String(jsonOf(input).file ?? ""))) });
      } catch (e) {
        return JSON.stringify(fail(e));
      }
    },

    /**
     * Sheet -> app (lane A4). Input as docs worker `appBuild` ({file, inputs, outputs, mode, approved, axes, shareName,
     * title, description, dryRun}). Answers with the preview always ({ok, errors, warnings, needsApproval, slice,
     * estimate}); when the app is complete it is signed and remembered as "the share" (so exportHtml() / publish() send
     * exactly it) and the reply adds {htmlBytes, jsonBytes, signer}. `returnEnvelope:true` adds the signed envelope.
     */
    async appBuild(input) {
      try {
        const req = jsonOf(input);
        const r = jsonOf(await docs().appBuild({ ...req, app: { build, web: "pocagi" } }));
        const { envelope, raw: _raw, ...rest } = r;
        if (!r.ok || !envelope) return JSON.stringify({ ...rest, ok: false, errors: r.errors || [] });
        const signed = await signShare(envelope, await seed());
        last = { signed, token: null, committed: true, preview: { app: true } };
        const html = await renderShareHtml(signed);
        return JSON.stringify({ ...rest, ok: true, htmlBytes: new TextEncoder().encode(html).length, signer: { peerId: await peerId(signed.pk) }, ...(req.returnEnvelope ? { envelope: signed } : {}) });
      } catch (e) {
        return JSON.stringify({ ok: false, errors: [String(e?.message ?? e)] });
      }
    },

    async publish(input) {
      try {
        if (!last) return JSON.stringify(fail("Preview the share first."));
        const target = jsonOf(input).target === "peer" ? "peer" : "server";
        if (target === "server") {
          const { blob, key } = await sealShare(last.signed, { target: "server" });
          const up = await uploadBlob(blob, { fetch: doFetch, base: base() });
          mark(blob.length);
          writeMine([{ id: up.id, deleteToken: up.deleteToken, title: titleOf(last.signed), publishedAt: new Date(now()).toISOString(), expiresAt: up.expiresAt }, ...readMine().filter((r) => r.id !== up.id)]);
          await commit();
          return JSON.stringify({ ok: true, target, id: up.id, link: buildLink({ kind: "s1", ref: up.id, key, base: base() }), bytes: blob.length, expiresAt: up.expiresAt, deleteToken: up.deleteToken });
        }
        const { blob, key } = await sealShare(last.signed, { target: "helia" });
        const h = await helia();
        const cid = await h.node.add(blob);
        let timer;
        await Promise.race([h.node.provide(cid), new Promise((r) => { timer = setTimeout(r, HELIA_PROVIDE_MS); })]).catch(() => {}).finally(() => clearTimeout(timer));
        mark(blob.length);
        await commit();
        return JSON.stringify({ ok: true, target, link: buildLink({ kind: "p1", ref: cid, key, base: base() }), bytes: blob.length });
      } catch (e) {
        return JSON.stringify(fail(e));
      }
    },

    async exportHtml() {
      try {
        if (!last) return JSON.stringify(fail("Preview the share first."));
        const html = await renderShareHtml(last.signed);
        const filename = last.signed.app_export ? exportFileName(last.signed.createdAt).replace("pocagi-share-", "pocagi-app-") : exportFileName(last.signed.createdAt);
        if (d.download) d.download(filename, html);
        else {
          const url = g.URL.createObjectURL(new g.Blob([html], { type: "text/html" }));
          const a = g.document.createElement("a");
          a.href = url;
          a.download = filename;
          a.style.display = "none";
          g.document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => g.URL.revokeObjectURL(url), 10_000);
        }
        await commit();
        const bytes = new TextEncoder().encode(html).length;
        mark(bytes); // a file made to be passed on: the privacy meter counts it as "sent from your files" (M7)
        return JSON.stringify({ ok: true, filename, bytes });
      } catch (e) {
        return JSON.stringify(fail(e));
      }
    },

    async open(link, opts) {
      const text = String(link || "");
      const peers = !!jsonOf(opts).peers;
      try { // the key must not stay in the address bar or history
        if (text.includes("#share=") && g.location?.hash?.startsWith("#share=")) g.history?.replaceState?.(null, "", g.location.pathname + g.location.search);
      } catch {}
      const p = parseLink(text);
      if (!p) return JSON.stringify({ ok: false, state: "error", code: "invalid", message: "Not a valid share link." });
      if (p.kind === "p1" && !peers) {
        return JSON.stringify({ ok: false, state: "needs_peers", code: "needs_peers", message: "This share is held by the sender's browser. Fetching it connects your browser to other people's computers, who can see your network address. Nothing has been fetched yet." });
      }
      let envelope;
      try {
        envelope = await openLink(p, {
          fetch: doFetch,
          base: base(),
          cat: async (cid) => {
            const h = await helia();
            const chunks = [];
            let n = 0;
            for await (const c of h.node.cat(cid, { signal: AbortSignal.timeout(20_000) })) { chunks.push(c); n += c.length; }
            const out = new Uint8Array(n);
            let o = 0;
            for (const c of chunks) { out.set(c, o); o += c.length; }
            return out;
          },
        });
      } catch (e) {
        return JSON.stringify({ ok: false, state: "error", ...classify(e) });
      }
      const v = await verifyShare(envelope);
      if (v.ok) return JSON.stringify({ ok: true, state: "valid", peerId: v.peerId, envelope });
      const t = (x) => (typeof x === "string" ? x.slice(0, 4000) : "");
      const messages = {
        bad: "This share was changed or is not signed. It was not opened.",
        unsigned: "This share was changed or is not signed. It was not opened.",
        newer: "This share needs a newer version of the app.",
        invalid: "Not a valid share.",
      };
      // only plain text of the question and summary is offered for "show anyway"; nothing is rendered as widgets
      return JSON.stringify({ ok: false, state: v.state, code: v.state, message: messages[v.state] || "Not a valid share.", question: t(envelope?.question), summary: t(envelope?.summary) });
    },

    async stopSharing() {
      try { await (await helia()).node.stop(); return JSON.stringify({ ok: true }); } catch (e) { return JSON.stringify(fail(e)); }
    },

    async mine() {
      return JSON.stringify({ ok: true, shares: readMine().map(({ id, title, publishedAt, expiresAt }) => ({ id, title, publishedAt, expiresAt })) });
    },

    async remove(input) {
      try {
        const id = String(jsonOf(input).id ?? "");
        const rec = readMine().find((r) => r.id === id);
        if (!rec) return JSON.stringify(fail("This browser has no delete key for that link."));
        let gone = false;
        try {
          await deleteBlob(id, rec.deleteToken, { fetch: doFetch, base: base() });
        } catch (e) {
          if (/\(404\)/.test(String(e?.message))) gone = true;
          else if (/\(403\)/.test(String(e?.message))) {
            // the server answers 403 for a copy it no longer has, too (it does not say what exists): look before failing
            const r = await doFetch(`${base()}api/share/${id}`).catch(() => null);
            if (r?.status === 404) gone = true;
            else return JSON.stringify(fail("The server did not accept this browser's delete key."));
          }
          else if (/\(429\)/.test(String(e?.message))) return JSON.stringify(fail("Too many requests. Try again in a minute."));
          else return JSON.stringify(fail(e instanceof TypeError ? "Could not reach pocagi.com. Check your connection and try again." : e));
        }
        writeMine(readMine().filter((r) => r.id !== id));
        return JSON.stringify({ ok: true, id, ...(gone ? { gone: true } : {}) });
      } catch (e) {
        return JSON.stringify(fail(e));
      }
    },

    /** Public key of the share signer (hex), for tests and a future "who am I" line. */
    async signerKey() { return publicKeyHex(await seed()); },
  };
  return api;
}

export function install(scope = globalThis) {
  if (scope.pocagiShare) return scope.pocagiShare;
  scope.pocagiShare = createShareBridge();
  return scope.pocagiShare;
}

if (typeof document !== "undefined" && typeof globalThis.window !== "undefined" && !globalThis.__POCAGI_NO_SHARE) {
  try { install(globalThis); } catch (_) { /* never break the page */ }
}
