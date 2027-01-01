import { outletPosition } from "./cache-guard.js";
const protocols = ["http/1.0", "http/1.1", "h2", "h3"];
const counts = ["mesCount", "withDetailsTag", "withStyleTag", "withIframe", "withCustomStatusClass"];
const methods = ["saveMetadata", "saveChatConditional", "setExtensionPrompt", "saveWorldInfo",
  "loadWorldInfo", "generateRaw", "generateQuietPrompt"];
const apiKeys = ["getContext", "event_types", "ConnectionManagerRequestService", ...methods,
  "macros2", "toolManager", "toolCallingEnabled", "mediaArrayPresent", "namedOutletsSupported"];
const flags = ["isSecureContext", "navigatorLocks", "cryptoSubtle", "broadcastChannel", "visualViewport"];
const integer = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const safe = fn => { try { return fn(); } catch { return undefined; } };

export function toSafeExtensionPath(urlStr, extMarker = "story-journal") {
  if (typeof urlStr !== "string" || typeof extMarker !== "string" || !/^[\w-]+$/.test(extMarker)) return null;
  const source = urlStr.split(/[?#]/, 1)[0].replaceAll("\\", "/");
  if (/(?:^|\/)\.{2}(?:\/|$)|%|[\r\n\t]/.test(source)) return null;
  const path = safe(() => new URL(source, "https://invalid.local/").pathname);
  const parts = path?.split("/") ?? [];
  const index = parts.indexOf(extMarker);
  if (index < 0) return null;
  const relative = parts.slice(index + 1).join("/");
  return /^(?:src\/)?[a-zA-Z][\w-]*\.(?:m?js|css|json)$/.test(relative) &&
    !/^(?:src\/)?(?:sk-|AIza)/i.test(relative) ? relative : null;
}

const dbName = "__sj_host_probe_tmp__";
const reasons = ["unavailable", "blocked", "failed", "mismatch", "timeout"];
const failure = reason => ({ ok: false, reason });

export async function probeIndexedDB(idb = safe(() => globalThis.indexedDB)) {
  if (!safe(() => typeof idb?.open === "function" && typeof idb.deleteDatabase === "function"))
    return failure("unavailable");
  return new Promise(resolve => {
    let db, finished = false;
    const timer = setTimeout(() => {
      finish(failure("timeout"));
      resolve(failure("timeout"));
    }, 3000);
    const done = value => { clearTimeout(timer); resolve(value); };
    function finish(value) {
      if (finished) return;
      finished = true;
      safe(() => db?.close());
      try {
        const drop = idb.deleteDatabase(dbName);
        drop.onsuccess = () => done(value);
        drop.onerror = () => done(failure("failed"));
        drop.onblocked = () => done(failure("blocked"));
      } catch { done(failure("failed")); }
    }
    const fail = () => finish(failure("failed"));
    const guard = fn => () => {
      try { fn(); } catch { fail(); }
    };
    try {
      const open = idb.open(dbName, 1);
      open.onerror = fail;
      open.onblocked = () => finish(failure("blocked"));
      open.onupgradeneeded = guard(() => open.result.createObjectStore("probe"));
      open.onsuccess = guard(() => {
        db = open.result;
        if (finished) return db.close();
        const nonce = Math.random().toString(36);
        const tx = db.transaction("probe", "readwrite");
        tx.onerror = tx.onabort = fail;
        const store = tx.objectStore("probe");
        const write = store.put(nonce, "nonce");
        write.onerror = fail;
        write.onsuccess = guard(() => {
          const read = store.get("nonce");
          read.onerror = fail;
          read.onsuccess = guard(() => {
            const matches = read.result === nonce;
            const remove = store.delete("nonce");
            remove.onerror = fail;
            remove.onsuccess = () => finish(matches ? { ok: true } : failure("mismatch"));
          });
        });
      });
    } catch { done(failure("unavailable")); }
  });
}

export function probeChatDomCompatibility(doc = globalThis.document) {
  const result = Object.fromEntries(counts.map(key => [key, 0]));
  const nodes = safe(() => doc?.querySelectorAll("#chat .mes .mes_text")) ?? [];
  for (const node of nodes) {
    result.mesCount++;
    if (node.querySelector("details")) result.withDetailsTag++;
    if (node.querySelector("style")) result.withStyleTag++;
    if (node.querySelector("iframe")) result.withIframe++;
    if (node.querySelector('[class*="status" i]')) result.withCustomStatusClass++;
  }
  return result;
}

// No untrusted strings, URLs, filenames, getters on unknown fields or toJSON hooks.
export function sanitizeHostProbeReport(report) {
  const booleans = (obj, keys) => Object.fromEntries(keys.map(k => [k, obj?.[k] === true]));
  const numbers = (obj, keys) => Object.fromEntries(keys.map(k => [k, integer(obj?.[k])]));
  const runtime = report?.runtime, perf = report?.hotPathPerf, db = runtime?.indexedDB;
  const reason = db?.reason;
  const offered = perf?.protocols;
  return {
    hostApi: booleans(report?.hostApi, apiKeys),
    runtime: {
      ...booleans(runtime, flags),
      indexedDB: db?.ok === true ? { ok: true } : failure(reasons.includes(reason) ? reason : "unavailable"),
      viewport: numbers(runtime?.viewport, ["width", "height"]),
    },
    hotPathPerf: {
      ...numbers(perf, ["moduleCount", "totalTransferBytes", "totalDecodedBytes", "waterfallMs"]),
      protocols: protocols.filter(p => Array.isArray(offered) && Array.prototype.includes.call(offered, p)),
    },
    domCompat: numbers(report?.domCompat, counts),
  };
}

function resourceStats(perf, marker) {
  const stats = { moduleCount: 0, totalTransferBytes: 0, totalDecodedBytes: 0, protocols: [] };
  let first = Infinity, last = 0;
  for (const entry of safe(() => perf?.getEntriesByType("resource")) ?? []) {
    if (!toSafeExtensionPath(entry.name, marker)?.endsWith(".js")) continue;
    stats.moduleCount++;
    stats.totalTransferBytes += integer(entry.transferSize);
    stats.totalDecodedBytes += integer(entry.decodedBodySize);
    if (protocols.includes(entry.nextHopProtocol)) stats.protocols.push(entry.nextHopProtocol);
    first = Math.min(first, entry.startTime);
    last = Math.max(last, entry.responseEnd ?? entry.startTime + entry.duration);
  }
  stats.waterfallMs = Math.round(Math.max(0, last - first));
  return stats;
}

function hasMediaArray(ctx) {
  if (!ctx || typeof ctx !== "object") return false;
  const desc = Object.getOwnPropertyDescriptor(ctx, "chat");
  if (!desc || !("value" in desc)) return false;
  const chat = desc.value;
  if (!Array.isArray(chat)) return false;
  return chat.some((m) => safe(() => Array.isArray(m?.extra?.media)) === true);
}

export async function runHostContractProbe({
  win = globalThis, doc = safe(() => win.document), idb = safe(() => win.indexedDB),
  getContext = safe(() => win.SillyTavern?.getContext), perf = safe(() => win.performance), extMarker,
} = {}) {
  const ctx = safe(() => getContext?.());
  const hostApi = {
    getContext: !!ctx,
    event_types: !!safe(() => ctx.event_types),
    ConnectionManagerRequestService: safe(() => typeof ctx.ConnectionManagerRequestService?.sendRequest === "function"),
    macros2: safe(() => typeof ctx.macros?.register === "function"),
    toolManager: safe(() => typeof ctx.registerFunctionTool === "function"),
    toolCallingEnabled: safe(() => Boolean(ctx.isToolCallingSupported?.())),
    mediaArrayPresent: hasMediaArray(ctx),
    namedOutletsSupported: safe(() => outletPosition(ctx) !== null),
  };
  for (const key of methods) hostApi[key] = safe(() => typeof ctx[key] === "function");
  const runtime = {
    isSecureContext: safe(() => win.isSecureContext),
    navigatorLocks: !!safe(() => win.navigator.locks),
    cryptoSubtle: !!safe(() => win.crypto.subtle),
    broadcastChannel: safe(() => typeof win.BroadcastChannel === "function"),
    visualViewport: !!safe(() => win.visualViewport),
    viewport: { width: safe(() => win.innerWidth), height: safe(() => win.innerHeight) },
    indexedDB: await probeIndexedDB(idb ?? null),
  };
  return sanitizeHostProbeReport({
    hostApi, runtime, hotPathPerf: resourceStats(perf, extMarker),
    domCompat: probeChatDomCompatibility(doc ?? null),
  });
}
