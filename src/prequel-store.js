import { stableStringify } from "./prequel-bundle.js";
import { digest } from "./crypto.js";
import { planPrequelRecovery } from "./prequel-recovery.js";

export function classifyIdbError(err) {
  const name = (err?.target?.error ?? err)?.name;
  if (name === "QuotaExceededError") return "QUOTA";
  return ["InvalidStateError", "TransactionInactiveError", "UnknownError"].includes(name)
    ? "TRANSIENT" : "FATAL_DEGRADE";
}

export function createPrequelStore(options = {}) {
  const { maxBundleBytes = 256 * 1024 } = options;
  const memory = new Map();
  let factory, connection, degraded;
  function findFactory() {
    try { factory ??= options.idbFactory === undefined ? globalThis.indexedDB : options.idbFactory; }
    catch { /* Storage access may later be granted. */ }
    degraded = !factory;
  }
  findFactory();

  function open() {
    if (connection) return connection;
    const pending = new Promise((resolve, reject) => {
      const req = factory.open("story_journal_prequels_v1", 1);
      req.onupgradeneeded = () => req.result.createObjectStore("bundles", { keyPath: "bundleId" });
      req.onerror = e => reject(req.error ?? e);
      req.onblocked = () => reject(new DOMException("", "InvalidStateError"));
      req.onsuccess = () => {
        const db = req.result;
        const clear = () => { if (connection === pending) connection = null; };
        db.onclose = clear;
        db.onversionchange = () => { clear(); db.close(); };
        if (connection !== pending) db.close?.();
        resolve(db);
      };
    });
    return connection = pending;
  }

  async function run(mode, operation, fallback) {
    if (degraded) return fallback();
    for (let attempt = 0; ; attempt++) {
      const pending = open();
      let db, store;
      try {
        db = await pending;
        return await new Promise((resolve, reject) => {
          const tx = db.transaction("bundles", mode);
          tx.onerror = tx.onabort = e => reject(e?.target?.error ?? tx.error ?? e);
          store = tx.objectStore("bundles");
          const req = operation(store, reject);
          tx.oncomplete = () => resolve(req.result);
        });
      } catch (error) {
        const kind = classifyIdbError(error);
        if (kind === "QUOTA" && db) {
          // A full disk still permits reads. Never claim a failed durable write succeeded.
          if (!store || typeof store.get === "function") throw error;
          degraded = true;
          return fallback();
        }
        if (connection === pending) {
          connection = null;
          db?.close?.();
        }
        if (!attempt && kind === "TRANSIENT") continue;
        degraded = true;
        return fallback();
      }
    }
  }

  const allRows = () => run("readonly", s => s.getAll(), () => [...memory.values()]);
  const write = b => run("readwrite", s => s.put(b), () => memory.set(b.bundleId, b));
  async function read(id) {
    let row;
    try {
      row = await run("readwrite", (s, reject) => {
        const req = s.get(id);
        // Update in the same transaction so a concurrent deletion cannot be undone.
        req.onsuccess = () => {
          if (!req.result) return;
          try { s.put({ ...req.result, lastAccessedAt: Date.now() }); }
          catch (err) { reject(err); }
        };
        return req;
      }, () => {
        const b = memory.get(id);
        if (b) b.lastAccessedAt = Date.now();
        return b;
      });
    } catch (err) {
      if (classifyIdbError(err) !== "QUOTA") throw err;
      row = await run("readonly", s => s.get(id), () => memory.get(id));
    }
    if (!row) return null;
    const { lastAccessedAt, ...bundle } = row;
    return bundle;
  }
  async function valid(b) {
    if (!Array.isArray(b?.payload?.records)) return false;
    const json = stableStringify(b.payload);
    const size = new TextEncoder().encode(json).length;
    return size <= maxBundleBytes && b.byteSize === size && b.bundleId === "pq-" + b.contentHash &&
      await digest(json) === b.contentHash;
  }
  return {
    get mode() { return degraded ? "memory" : "indexedDB"; },
    async retryIndexedDb() {
      findFactory();
      if (degraded) return false;
      try {
        await run("readonly", s => s.get(""), () => null);
        if (degraded) return false;
        for (const [id, row] of memory) {
          await write(row);
          if (degraded) return false;
          if (memory.get(id) === row) memory.delete(id);
        }
        return true;
      } catch {
        if (memory.size) degraded = true;
        return false;
      }
    },
    async delete(id) {
      // Native delete succeeds even for absent keys. Count only rows that existed.
      const previous = await run("readwrite", s => {
        const key = s.getKey ? s.getKey(id) : s.get(id);
        s.delete(id);
        return key;
      }, () => memory.delete(id) ? id : undefined);
      return previous !== undefined;
    },
    async listMeta() {
      return (await allRows()).map(({ bundleId, byteSize, lastAccessedAt = null, wiBackupUid = null }) =>
        ({ bundleId, byteSize, lastAccessedAt, wiBackupUid }));
    },
    async put(bundle) {
      const b = structuredClone(bundle);
      if (!await valid(b)) return false;
      b.lastAccessedAt = Date.now();
      try { await write(b); }
      catch (err) {
        if (classifyIdbError(err) === "QUOTA") return false;
        throw err;
      }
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
      const all = await allRows();
      const result = [];
      for (const b of all) if (await valid(b))
        result.push({ bundleId: b.bundleId, title: b.payload.title, contentHash: b.contentHash });
      return result;
    },
  };
}

export const prequelStore = createPrequelStore();
