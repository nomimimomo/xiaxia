import { stableStringify } from "./prequel-bundle.js";
import { digest } from "./crypto.js";
import { planPrequelRecovery } from "./prequel-recovery.js";

export function createPrequelStore(options = {}) {
  const { maxBundleBytes = 256 * 1024 } = options;
  let factory, connection;
  try { factory = options.idbFactory === undefined ? globalThis.indexedDB : options.idbFactory; }
  catch { factory = null; }
  const memory = new Map();
  const read = id => run("readonly", s => s.get(id), () => memory.get(id));
  async function run(mode, operation, fallback) {
    if (!factory) return fallback();
    try {
      connection ??= new Promise((resolve, reject) => {
        const req = factory.open("story_journal_prequels_v1", 1);
        req.onupgradeneeded = () => req.result.createObjectStore("bundles", { keyPath: "bundleId" });
        req.onerror = req.onblocked = reject;
        req.onsuccess = () => resolve(req.result);
      });
      const db = await connection;
      return await new Promise((resolve, reject) => {
        const tx = db.transaction("bundles", mode);
        tx.onerror = tx.onabort = reject;
        const req = operation(tx.objectStore("bundles"));
        tx.oncomplete = () => resolve(req.result);
      });
    } catch {
      factory = null;
      return fallback();
    }
  }
  async function valid(b) {
    if (!Array.isArray(b?.payload?.records)) return false;
    const json = stableStringify(b.payload);
    const size = new TextEncoder().encode(json).length;
    return size <= maxBundleBytes && b.byteSize === size && b.bundleId === "pq-" + b.contentHash &&
      await digest(json) === b.contentHash;
  }
  return {
    get mode() { return factory ? "indexedDB" : "memory"; },
    async put(bundle) {
      const b = structuredClone(bundle);
      if (!await valid(b)) return false;
      await run("readwrite", s => s.put(b), () => memory.set(b.bundleId, b));
      return true;
    },
    async get(id) {
      const b = await read(id);
      return await valid(b) ? structuredClone(b) : null;
    },
    async recover(ref, lookup = options.backupLookup ?? options.worldbookLoader) {
      return planPrequelRecovery({ ref, idbBundle: read(ref.sourceKey),
        worldbookEntries: lookup, maxBundleBytes });
    },
    async list() {
      const all = await run("readonly", s => s.getAll(), () => [...memory.values()]);
      const result = [];
      for (const b of all) if (await valid(b))
        result.push({ bundleId: b.bundleId, title: b.payload.title, contentHash: b.contentHash });
      return result;
    },
  };
}

export const prequelStore = createPrequelStore();
