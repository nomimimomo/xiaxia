import { sha256Fallback } from "./crypto.js";

function optional(read) {
  try { return read(); } catch { return undefined; }
}

export function detectEnvCapabilities({ isSecureContext, hasSubtle, hasWebLocks, hasStorage }) {
  const hashMode = isSecureContext && hasSubtle ? "subtle" : "js_fallback";
  const lockMode = isSecureContext && hasWebLocks ? "web_locks" : hasStorage ? "storage_lease" : "memory_only";
  return { hashMode, lockMode, degraded: hashMode !== "subtle" || lockMode !== "web_locks" };
}

export async function sha256Hex(text, { cryptoObj = globalThis.crypto, pureSha256 = sha256Fallback } = {}) {
  try {
    if (cryptoObj?.subtle) {
      const bytes = await cryptoObj.subtle.digest("SHA-256", new TextEncoder().encode(text));
      return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
    }
  } catch { /* Some WebViews expose subtle but reject digest. */ }
  return pureSha256(text);
}

// Non-blocking request. A busy lock returns undefined. Keep work within ttlMs.
// Web Storage has no atomic compare-and-swap, so leases are advisory.
export function createMutexAdapter({
  locksObj = optional(() => globalThis.navigator?.locks),
  storage = optional(() => globalThis.localStorage),
  nowFn = Date.now,
} = {}) {
  const native = globalThis.isSecureContext !== false && typeof locksObj?.request === "function";
  return {
    mode: native ? "web-locks" : "storage-lease",
    async request(name, work, { ttlMs = 15000 } = {}) {
      if (native) return locksObj.request(name, { ifAvailable: true }, lock => lock ? work() : undefined);
      if (!storage || !Number.isFinite(ttlMs) || ttlMs <= 0) return;
      const key = "sj:mutex:" + name;
      const now = nowFn();
      const counter = "sj:fence:" + name;
      let token, fencingToken;
      try {
        const raw = storage.getItem(key);
        if (raw && optional(() => JSON.parse(raw))?.expires > now) return;
        fencingToken = Math.max(Number(storage.getItem(counter)) || 0,
          optional(() => JSON.parse(raw)?.fencingToken) ?? 0) + 1;
        if (!Number.isSafeInteger(fencingToken)) return;
        storage.setItem(counter, String(fencingToken));
        token = JSON.stringify({ expires: now + ttlMs, owner: Math.random().toString(36) + now, fencingToken });
        storage.setItem(key, token);
        if (storage.getItem(key) !== token) return;
      } catch { return; }
      try { return await work({ fencingToken }); }
      finally {
        optional(() => {
          if (storage.getItem(key) === token) storage.removeItem(key);
        });
      }
    },
  };
}

function copy(text, doc) {
  const field = doc.createElement("textarea");
  const active = doc.activeElement;
  field.readOnly = true;
  field.value = text;
  field.style.cssText = "position:fixed;top:0;opacity:0";
  (doc.querySelector("#sj-journal[open]") ?? doc.body).append(field);
  try {
    field.select();
    return doc.execCommand("copy");
  } finally {
    field.remove();
    active?.focus?.({ preventScroll: true });
  }
}

function download(text, filename, doc) {
  const link = doc.createElement("a");
  if (!("download" in link)) return false;
  link.download = filename;
  link.href = URL.createObjectURL(new Blob([text], { type: "application/json;charset=utf-8" }));
  try { link.click(); }
  finally { setTimeout(() => URL.revokeObjectURL(link.href), 30000); }
}

function showText(text, doc) {
  const modal = doc.createElement("dialog");
  const field = doc.createElement("textarea");
  field.readOnly = true;
  field.value = text;
  field.rows = 10;
  field.setAttribute("aria-label", "\u8131\u654f\u8bca\u65ad");
  const close = doc.createElement("button");
  close.textContent = "\u5173\u95ed";
  close.onclick = () => modal.remove();
  modal.addEventListener("close", () => modal.remove());
  modal.append(field, close);
  (doc.querySelector("#sj-journal[open]") ?? doc.body).append(modal);
  if (modal.showModal) modal.showModal();
  else modal.open = true;
  field.focus();
  field.select();
}

export async function exportDiagnosticText(text, {
  filename = "sj-diag.json", clipboard = optional(() => globalThis.navigator?.clipboard),
  doc = globalThis.document, execCopyFn = copy, downloadFn = download, openReadonlyModalFn = showText,
} = {}) {
  try {
    if (clipboard?.writeText) {
      await clipboard.writeText(text);
      return "clipboard";
    }
  } catch { /* permission denied */ }
  // No await before execCommand when clipboard is absent.
  try { if (execCopyFn(text, doc)) return "execCommand"; } catch {}
  try { if (await downloadFn(text, filename, doc) !== false) return "download"; } catch {}
  try { await openReadonlyModalFn(text, doc); return "modal"; } catch { return "unavailable"; }
}
