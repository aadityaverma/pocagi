// IndexedDB store for parsed files (lane F). Plan section 3.4.
//
// Object stores:
//   meta      keyPath "id"  small records for list(): no body, no original
//   bodies    keyPath "id"  { id, parsed }  full ParsedFile
//   originals keyPath "id"  { id, bytes }   original file bytes (optional)
//   vectors   keyPath "id"  (DB v2) embeddings of a file's search units, int8 + per-vector scale:
//                           { id, model, dim, count, keys: string[], data: Int8Array(count*dim), scales: Float32Array(count) }
//
// Safe to open from the main thread and from a worker at once. On a
// `versionchange` request from another connection we close ours and reopen
// lazily on the next call, so the other side can upgrade.

import { openDB } from "idb";
import { MODEL_VERSION, LIMITS, ParseError, contentId } from "../model/types.js";

export const DB_NAME = "pocagi-docs";
export const DB_VERSION = 2;
export const DEFAULT_QUOTA_BYTES = 500 * 1024 * 1024;

/** Thrown when a put would exceed the configured quota or a file limit. */
export class StoreError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "StoreError";
    this.code = code; // "quota" | "too_large" | "not_found"
  }
}

function upgrade(db, oldVersion) {
  if (oldVersion < 1) {
    db.createObjectStore("meta", { keyPath: "id" });
    db.createObjectStore("bodies", { keyPath: "id" });
    db.createObjectStore("originals", { keyPath: "id" });
  }
  if (oldVersion < 2) {
    db.createObjectStore("vectors", { keyPath: "id" });
  }
  // Future versions: add `if (oldVersion < 3) { ... }` steps here.
}

/** Object stores a file's data lives in (vectors only exist from DB v2 on). */
function storeNames(d) {
  return ["meta", "bodies", "originals", "vectors"].filter((n) => d.objectStoreNames.contains(n));
}

function jsonBytes(v) {
  return JSON.stringify(v).length; // approximate (UTF-16 units), good enough for quota accounting
}

function toU8(bytes) {
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  throw new TypeError("originalBytes must be a Uint8Array or ArrayBuffer");
}

function countIssues(issues = []) {
  const c = { info: 0, warning: 0, error: 0 };
  for (const i of issues) if (i.level in c) c[i.level]++;
  return c;
}

/**
 * @param {{dbName?: string, quotaBytes?: number, dbVersion?: number}} [opts]
 */
/** The per-file switches as the API reports them; old records without the newer keys read as off/empty. */
export function flagsOf(m) {
  return {
    enabled: !!m.enabled, shareAnswers: !!m.shareAnswers, shareName: !!m.shareName,
    allowRows: !!m.allowRows, allowWhatIf: !!m.allowWhatIf,
    columns: Array.isArray(m.columns) ? m.columns.slice() : [],
  };
}

/** A column allowlist: at most 200 distinct non-empty strings of at most 200 characters. */
export function cleanColumns(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  for (const x of v) {
    if (typeof x !== "string") continue;
    const t = x.trim().slice(0, 200);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= 200) break;
  }
  return out;
}

export async function openStore({ dbName = DB_NAME, quotaBytes = DEFAULT_QUOTA_BYTES, dbVersion = DB_VERSION } = {}) {
  let db = null;
  let opening = null;

  async function getDb() {
    if (db) return db;
    if (!opening) {
      opening = openDB(dbName, dbVersion, {
        upgrade,
        blocked() {
          // Another connection is holding the old version open; it was asked to close.
        },
        blocking() {
          // Someone wants to upgrade: let go; we reopen on the next call.
          if (db) db.close();
          db = null;
        },
        terminated() {
          db = null;
        },
      }).then((d) => {
        db = d;
        return d;
      }).finally(() => {
        opening = null;
      });
    }
    return opening;
  }
  await getDb();

  let kv = null;
  async function getKv() {
    kv ||= openDB(`${dbName}-kv`, 1, { upgrade(d) { d.createObjectStore("kv", { keyPath: "key" }); } });
    return kv;
  }

  async function usedBytes(d) {
    let total = 0;
    let cursor = await d.transaction("meta").store.openCursor();
    while (cursor) {
      total += cursor.value.bodyBytes + cursor.value.originalBytes;
      cursor = await cursor.continue();
    }
    return total;
  }

  const api = {
    quotaBytes,

    async put(parsed, originalBytes) {
      if (!parsed || typeof parsed.id !== "string" || !parsed.id) throw new TypeError("parsed.id is required");
      let orig = null;
      if (originalBytes != null) {
        orig = toU8(originalBytes);
        if (orig.byteLength > LIMITS.maxFileBytes) {
          throw new StoreError(`Original is ${orig.byteLength} bytes; the limit is ${LIMITS.maxFileBytes}.`, "too_large");
        }
      }
      const bodyBytes = jsonBytes(parsed);
      const originalSize = orig ? orig.byteLength : 0;
      const d = await getDb();
      const tx = d.transaction(["meta", "bodies", "originals"], "readwrite");
      const metaS = tx.objectStore("meta");
      const prev = await metaS.get(parsed.id);
      // Quota check inside the transaction so concurrent puts see a consistent total.
      let used = 0;
      for (let c = await metaS.openCursor(); c; c = await c.continue()) {
        if (c.value.id !== parsed.id) used += c.value.bodyBytes + c.value.originalBytes;
      }
      // Updating without new bytes keeps the old original.
      const keepOriginal = orig == null && prev && prev.hasOriginal;
      const newOrigSize = keepOriginal ? prev.originalBytes : originalSize;
      if (used + bodyBytes + newOrigSize > quotaBytes) {
        try { tx.abort(); } catch {}
        await tx.done.catch(() => {});
        throw new StoreError(
          `Storage quota reached: ${used + bodyBytes + newOrigSize} bytes would exceed the ${quotaBytes} byte limit. Remove some files first.`,
          "quota",
        );
      }
      const meta = {
        id: parsed.id,
        name: parsed.name,
        kind: parsed.kind,
        size: parsed.size,
        parsedAt: parsed.parsedAt,
        version: parsed.version,
        issues: countIssues(parsed.issues),
        enabled: prev ? prev.enabled : false,
        shareAnswers: prev ? prev.shareAnswers : false,
        shareName: prev ? prev.shareName : false,
        allowRows: prev ? !!prev.allowRows : false,
        allowWhatIf: prev ? !!prev.allowWhatIf : false,
        columns: prev && Array.isArray(prev.columns) ? prev.columns : [],
        bodyBytes,
        originalBytes: newOrigSize,
        hasOriginal: keepOriginal ? true : !!orig,
        addedAt: prev ? prev.addedAt : Date.now(),
      };
      metaS.put(meta);
      tx.objectStore("bodies").put({ id: parsed.id, parsed });
      if (orig) tx.objectStore("originals").put({ id: parsed.id, bytes: orig });
      await tx.done;
      return meta.id;
    },

    async get(id) {
      const d = await getDb();
      const row = await d.get("bodies", id);
      return row ? row.parsed : undefined;
    },

    async getOriginal(id) {
      const d = await getDb();
      const row = await d.get("originals", id);
      return row ? row.bytes : undefined;
    },

    /** Metadata only: never the body or the original. */
    async list() {
      const d = await getDb();
      const all = await d.getAll("meta");
      return all.sort((a, b) => a.addedAt - b.addedAt);
    },

    async remove(id) {
      const d = await getDb();
      const tx = d.transaction(storeNames(d), "readwrite");
      for (const n of storeNames(d)) tx.objectStore(n).delete(id);
      await tx.done;
    },

    async clear() {
      const d = await getDb();
      const tx = d.transaction(storeNames(d), "readwrite");
      for (const n of storeNames(d)) tx.objectStore(n).clear();
      await tx.done;
    },

    /** Embeddings of a file's search units (DB v2). Replaces any earlier record for the file. */
    async putVectors(id, rec) {
      const d = await getDb();
      if (!d.objectStoreNames.contains("vectors")) return false;
      await d.put("vectors", { ...rec, id });
      return true;
    },

    async getVectors(id) {
      const d = await getDb();
      if (!d.objectStoreNames.contains("vectors")) return undefined;
      return d.get("vectors", id);
    },

    /** Per-file switches; only the keys given are changed. Returns the new flags. */
    async setFlags(id, flags) {
      const d = await getDb();
      const tx = d.transaction("meta", "readwrite");
      const m = await tx.store.get(id);
      if (!m) {
        tx.abort();
        await tx.done.catch(() => {});
        throw new StoreError(`No stored file with id ${id}`, "not_found");
      }
      for (const k of ["enabled", "shareAnswers", "shareName", "allowRows", "allowWhatIf"]) {
        if (flags && k in flags) m[k] = !!flags[k];
      }
      if (flags && "columns" in flags) m.columns = cleanColumns(flags.columns);
      await tx.store.put(m);
      await tx.done;
      return flagsOf(m);
    },

    /**
     * Small persistent key/value area (peer request log, rate-limit state). It lives in its own database
     * `<dbName>-kv`, so the main schema (and its version) is untouched. Values must be structured-cloneable.
     */
    async kvGet(key) {
      const d = await getKv();
      const row = await d.get("kv", key);
      return row ? row.value : undefined;
    },

    async kvPut(key, value) {
      const d = await getKv();
      await d.put("kv", { key, value });
    },

    /** Our own totals plus the browser's estimate when available. */
    async estimate() {
      const d = await getDb();
      const used = await usedBytes(d);
      const count = await d.count("meta");
      const out = { usedBytes: used, files: count, quotaBytes, browserUsage: null, browserQuota: null };
      const nav = globalThis.navigator;
      if (nav && nav.storage && typeof nav.storage.estimate === "function") {
        try {
          const e = await nav.storage.estimate();
          out.browserUsage = e.usage ?? null;
          out.browserQuota = e.quota ?? null;
        } catch {}
      }
      return out;
    },

    /** Entries parsed by an older MODEL_VERSION that still have an original to re-parse from. */
    async needsReparse() {
      const all = await api.list();
      return all.filter((m) => m.version < MODEL_VERSION && m.hasOriginal);
    },

    /** Store chat text attachments from the old localStorage format as plain-text documents. */
    async importLegacyAttachments(attachments) {
      const ids = [];
      const skipped = [];
      for (const a of attachments || []) {
        if (!a || a.content_dropped || typeof a.content !== "string") {
          skipped.push(a && a.name);
          continue;
        }
        const enc = new TextEncoder().encode(a.content);
        const id = await contentId(enc);
        const paras = a.content.split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean);
        const parsed = {
          version: MODEL_VERSION,
          id,
          name: String(a.name ?? "attachment.txt"),
          kind: "text",
          size: Number.isFinite(a.size) ? a.size : enc.byteLength,
          parsedAt: Date.now(),
          doc: {
            blocks: paras.map((text, i) => ({ id: `b${i + 1}`, kind: "paragraph", text, prov: { source: "text" } })),
          },
          issues: [{ level: "info", message: "Imported from an earlier plain-text attachment." }],
        };
        await api.put(parsed, enc);
        ids.push(id);
      }
      return { imported: ids, skipped };
    },

    async requestPersistence() {
      const s = globalThis.navigator && globalThis.navigator.storage;
      if (!s || typeof s.persist !== "function") return { supported: false, persisted: false };
      try {
        if (typeof s.persisted === "function" && (await s.persisted())) return { supported: true, persisted: true };
        return { supported: true, persisted: !!(await s.persist()) };
      } catch {
        return { supported: true, persisted: false };
      }
    },

    close() {
      if (db) db.close();
      db = null;
    },
  };
  return api;
}

export { ParseError };
