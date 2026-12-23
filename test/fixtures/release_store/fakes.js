// In-memory fakes for the Cache API, OPFS and navigator.storage.estimate.
// All three account into one shared `disk` so estimate() reflects what is stored.
import { createHash } from 'node:crypto';

export const sha = (b) => createHash('sha256').update(b).digest('hex');
export const bytesOf = (s, n = 0) => {
  const u = new Uint8Array(Math.max(n, 0) || s.length);
  for (let i = 0; i < u.length; i++) u[i] = (s.charCodeAt(i % s.length) + i * 31 + (i >> 8) * 7 + (i >> 12) * 13) & 0xff;
  return u;
};

export function makeDisk(quota) {
  const d = { quota, files: new Map() }; // key -> byte length
  d.usage = () => [...d.files.values()].reduce((a, b) => a + b, 0);
  d.estimate = async () => ({ usage: d.usage(), quota: d.quota });
  return d;
}

export function fakeCaches(disk) {
  const stores = new Map();
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name);
    const dk = (u) => `cache:${name}:${u}`;
    return {
      async match(u) { const b = m.get(u); return b ? new Response(b) : undefined; },
      async put(u, res) {
        const b = new Uint8Array(await res.arrayBuffer());
        if (disk.usage() - (disk.files.get(dk(u)) || 0) + b.length > disk.quota) {
          const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e;
        }
        m.set(u, b); disk.files.set(dk(u), b.length);
      },
      async delete(u) { disk.files.delete(dk(u)); return m.delete(u); },
      async keys() { return [...m.keys()].map((url) => ({ url })); },
    };
  };
  return { open, _stores: stores };
}

export function fakeOpfsRoot(disk) {
  const dirs = new Map();
  const nf = () => { const e = new Error('nf'); e.name = 'NotFoundError'; return e; };
  const dirHandle = (dname) => {
    if (!dirs.has(dname)) dirs.set(dname, new Map());
    const m = dirs.get(dname);
    const dk = (n) => `opfs:${dname}:${n}`;
    return {
      async getFileHandle(n, o = {}) {
        if (!m.has(n)) { if (!o.create) throw nf(); m.set(n, new Uint8Array(0)); }
        return {
          async getFile() { const b = m.get(n); return { arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) }; },
          async createWritable() {
            return {
              async write(b) {
                if (disk.usage() - (disk.files.get(dk(n)) || 0) + b.length > disk.quota) {
                  const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e;
                }
                m.set(n, new Uint8Array(b)); disk.files.set(dk(n), b.length);
              },
              async close() {},
            };
          },
        };
      },
      async removeEntry(n) { if (!m.has(n)) throw nf(); m.delete(n); disk.files.delete(dk(n)); },
      async *entries() { for (const n of m.keys()) yield [n, {}]; },
    };
  };
  return async () => ({ async getDirectoryHandle(n) { return dirHandle(n); } });
}

// A release: files made of chunks, built from small chunkSize for speed.
export function makeRelease(build, parts, chunkSize = 1024) {
  const chunkBytes = new Map();
  const files = parts.map(({ path, size, seed }) => {
    const data = bytesOf(seed, size);
    const chunks = [];
    for (let o = 0; o < size; o += chunkSize) {
      const c = data.slice(o, o + chunkSize);
      const h = sha(c); chunkBytes.set(h, c); chunks.push(h);
    }
    return { path, size, sha256: sha(data), chunks };
  });
  return { manifest: { build, chunkSize, files }, chunkBytes };
}
export async function putAll(store, rel) {
  for (const [h, b] of rel.chunkBytes) await store.put(h, b);
}
