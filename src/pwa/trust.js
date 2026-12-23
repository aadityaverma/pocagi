// Trust-state persistence for the service worker (spec 10.1: IndexedDB "pocagi-trust").
// A trust store is { load() -> object|null, save(obj), clear() }. Written by the worker only.
// idbTrust() is the real one; memoryTrust() is for tests and for a worker without IndexedDB.

export const TRUST_DB = "pocagi-trust";
const STORE = "kv";
const KEY = "state";

export function memoryTrust(initial = null) {
  let v = initial === null ? null : structuredClone(initial);
  return {
    kind: "memory",
    async load() { return v === null ? null : structuredClone(v); },
    async save(obj) { v = structuredClone(obj); },
    async clear() { v = null; },
  };
}

export function idbTrust(idb) {
  let dbp = null;
  const open = () => (dbp ||= new Promise((resolve, reject) => {
    const r = idb.open(TRUST_DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => {
      const db = r.result;
      db.onversionchange = () => { db.close(); dbp = null; }; // never block deleteDatabase (kill switch)
      resolve(db);
    };
    r.onerror = () => { dbp = null; reject(r.error); };
  }));
  const tx = async (mode, fn) => {
    const db = await open();
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const req = fn(t.objectStore(STORE));
      t.oncomplete = () => resolve(req ? req.result : undefined);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  };
  return {
    kind: "idb",
    async load() { const v = await tx("readonly", (s) => s.get(KEY)); return v === undefined ? null : v; },
    save(obj) { return tx("readwrite", (s) => s.put(obj, KEY)); },
    clear() { return tx("readwrite", (s) => s.delete(KEY)); },
  };
}
