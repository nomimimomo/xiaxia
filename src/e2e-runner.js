import { runHostContractProbe, toSafeExtensionPath } from "./host-probe.js";
import { mountAnnotations, unmountAnnotations } from "./ui-annotations.js";
import { buildWorldbookBackupEntry, planPrequelRecovery } from "./prequel-recovery.js";
import { digest, randomId } from "./crypto.js";

function read(fn) {
  try { return fn(); } catch { return undefined; }
}

export function resolveE2EMode(ctx) {
  const target = "SJ_E2E_TMP";
  return read(() => ctx.groupId == null && !ctx.isGroup && !ctx.isGroupChat &&
    Array.isArray(ctx.chat) && ctx.chat.length <= 20 &&
    (ctx.name2 === target || ctx.characterName === target || ctx.chatId === target ||
      ctx.characters?.[ctx.characterId]?.name === target || ctx.getCurrentChatId?.() === target))
    ? "sandbox" : "readonly";
}

export function classifyDeviceUA(ua = "") {
  if (/Android/i.test(ua))
    return /Chrome\//i.test(ua) && !/EdgA|OPR|SamsungBrowser|; wv/i.test(ua)
      ? "Android-Chrome" : "Android-Other";
  if (/iPhone|iPad|iPod|Macintosh.*Mobile/i.test(ua)) return "iOS-WebKit";
  if (/Edg(e)?\//i.test(ua)) return "Desktop-Edge";
  if (/Chrom(e|ium)\//i.test(ua)) return "Desktop-Chromium";
  if (/Firefox\//i.test(ua)) return "Desktop-Firefox";
  return "Other-Browser";
}

const number = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const measured = n => number(n) || "-";

export function checkTouchAndViewport(doc, win) {
  const width = number(Math.round(win.visualViewport?.width || win.innerWidth));
  const height = number(Math.round(win.visualViewport?.height || win.innerHeight));
  const root = doc?.documentElement;
  const docOverflowX = (root?.scrollWidth - (root?.clientWidth || width)) > 1;
  const visible = el => {
    if (el.hidden || el.closest?.("[hidden]")) return false;
    const css = win.getComputedStyle?.(el);
    return css?.display !== "none" && css?.visibility !== "hidden" && css?.opacity !== "0";
  };
  const nodes = selector => Array.from(doc?.querySelectorAll?.(selector) ?? []).filter(visible);
  const popupOverflowX = nodes(".sj-panel, #sj-journal, dialog[open], .popup").some(el => {
    const rect = el.getBoundingClientRect?.();
    return (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) ||
      !!(rect?.width && width && (rect.width > width + 1 || rect.left < -1 || rect.right > width + 1));
  });
  const tinyButtons = nodes(".sj-panel button, #sj-journal button").filter(el => {
    const r = el.getBoundingClientRect?.();
    return r?.width > 0 && r.height > 0 && Math.min(r.width, r.height) < 44;
  }).length;
  const status = docOverflowX || popupOverflowX ? "FAIL" : tinyButtons || !width || !root ? "WARN" : "PASS";
  return { status, width, height, docOverflowX, popupOverflowX, tinyButtons };
}

async function annotations(doc, mode) {
  const count = number(doc?.querySelectorAll?.("#chat [data-sj-annotation]")?.length);
  if (mode === "readonly" || !doc?.createElement)
    return { status: doc?.querySelectorAll && mode === "readonly" ? "PASS" : "WARN", count };
  const container = doc.createElement("div");
  const floor = doc.createElement("div"), body = doc.createElement("div");
  floor.className = "mes";
  floor.setAttribute("mesid", "0");
  body.className = "mes_text";
  body.textContent = "fixture";
  floor.append(body);
  container.append(floor);
  const chat = [Object.freeze({ mes: "fixture", extra: { storyJournalId: "s" } })];
  const row = { id: "a", recordId: "r", owner: "test", bookId: "b", branchId: "main",
    index: 0, sourceId: "s", swipes: [0], text: "note" };
  const db = { owner: "test", bookId: "b", activeBranchId: "main",
    summaryAttachments: [row], records: [{ ...row, id: "r", valid: true }] };
  const j = { db, owner: db.owner, context: () => ({ chat }), listAttachedSummaries: async () => [row] };
  let mounted;
  try {
    await mountAnnotations(j, container);
    mounted = body.nextSibling?.dataset?.sjAnnotation === row.id && body.textContent === "fixture";
  } finally {
    unmountAnnotations(j);
  }
  const clean = !container.querySelector("[data-sj-annotation]") && body.textContent === "fixture" &&
    chat[0].mes === "fixture";
  return { status: mounted && clean ? "PASS" : "FAIL", count, mounted, clean };
}

async function recovery() {
  const payload = { records: [] };
  const json = JSON.stringify(payload), contentHash = await digest(json);
  const ref = { sourceKey: "pq-" + contentHash, contentHash };
  const entry = buildWorldbookBackupEntry({ payload, contentHash, bundleId: ref.sourceKey,
    byteSize: new TextEncoder().encode(json).length }, ref);
  const plan = await planPrequelRecovery({ ref, worldbookEntries: [entry] });
  return entry.disable === true && plan.status === "recovered_from_worldbook";
}

// Wait for commit before closing. Deleting while the read callback is still
// running can produce a transient blocked event, even with a single connection.
async function transaction(idb, name, signal) {
  let db, opened = false;
  const failed = () => new Error("E2E_IDB");
  try {
    await new Promise((resolve, reject) => {
      const fail = () => reject(failed());
      const request = idb.open(name, 1);
      opened = true;
      signal.addEventListener("abort", fail, { once: true });
      request.onerror = fail;
      request.onupgradeneeded = () => {
        try { request.result.createObjectStore("probe"); } catch { fail(); }
      };
      request.onsuccess = () => {
        db = request.result;
        if (signal.aborted) return db.close();
        try {
          const tx = db.transaction("probe", "readwrite");
          tx.onerror = tx.onabort = fail;
          const store = tx.objectStore("probe");
          store.put(name, "nonce");
          const check = store.get("nonce");
          tx.oncomplete = () => check.result === name ? resolve() : fail();
        } catch { fail(); }
      };
    });
  } finally {
    db?.close();
    if (opened) await new Promise((resolve, reject) => {
      const drop = idb.deleteDatabase(name);
      drop.onsuccess = () => resolve();
      drop.onerror = () => reject(failed());
    });
  }
  if (!idb.databases) return true;
  return !(await idb.databases()).some(item => item.name === name);
}

async function storage(win, idb, mode, signal) {
  const recovered = await recovery();
  if (!recovered) return { status: "FAIL", recovered };
  if (mode === "readonly" || signal.aborted) return { status: "WARN", recovered, tested: false };
  const nonce = randomId(), key = "sj_e2e_lock_" + nonce, name = "sj_e2e_tx_" + nonce;
  const locks = read(() => win.navigator.locks);
  if (locks?.request && idb?.open && idb.deleteDatabase) {
    const attempt = callback => locks.request(key, { ifAvailable: true }, callback);
    const exclusive = await attempt(async lock => !!lock && await attempt(other => !other));
    const lockClean = await attempt(lock => !!lock);
    if (signal.aborted) return { status: "FAIL" };
    const databaseClean = await transaction(idb, name, signal);
    return { status: exclusive && lockClean && databaseClean ? "PASS" : "FAIL",
      recovered, tested: true, exclusive, lockClean, databaseClean, backend: "WebLocks" };
  }
  const store = read(() => win.localStorage);
  if (!store || !idb?.open || !idb.deleteDatabase) return { status: "WARN", recovered, tested: false };
  function acquire(token) {
    if (store.getItem(key) !== null) return false;
    store.setItem(key, token);
    return store.getItem(key) === token;
  }
  function release() {
    if ([nonce, "second"].includes(store.getItem(key))) store.removeItem(key);
  }
  let exclusive, clean;
  const cancel = () => read(release);
  signal.addEventListener("abort", cancel);
  try {
    exclusive = acquire(nonce) && !acquire("second");
    release();
    exclusive = exclusive && acquire("second");
    clean = await transaction(idb, name, signal);
  } finally {
    signal.removeEventListener("abort", cancel);
    release();
  }
  const lockClean = store.getItem(key) === null;
  return { status: exclusive && clean && lockClean ? "PASS" : "FAIL",
    recovered, tested: true, exclusive, lockClean, databaseClean: clean, backend: "localStorage" };
}

async function timed(fn, ms) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(() => fn(controller.signal)),
      new Promise(resolve => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ status: "FAIL", timeout: true });
        }, ms);
      })]);
  } catch {
    return { status: "FAIL" };
  } finally {
    clearTimeout(timer);
  }
}

// Only count resources requested before the lazy UI. No boundary means no measurement.
function startupPerf(perf, marker) {
  const rows = read(() => perf.getEntriesByType("resource")) ?? [];
  const entry = rows.find(r => toSafeExtensionPath(r.name, marker) === "index.js");
  const ui = rows.find(r => toSafeExtensionPath(r.name, marker) === "src/ui.js");
  return { getEntriesByType: () => rows.filter(r => r.startTime >= entry?.startTime && r.startTime < ui?.startTime) };
}

export async function runE2EAcceptance(deps = {}) {
  const start = Date.now(), win = deps.win ?? globalThis;
  const doc = deps.doc ?? read(() => win.document) ?? null;
  const ctx = deps.ctx ?? read(() => deps.getContext ? deps.getContext() : win.SillyTavern?.getContext());
  const mode = resolveE2EMode(ctx);
  const device = classifyDeviceUA(read(() => win.navigator.userAgent));
  const scheme = read(() => win.location.protocol);
  const protocol = scheme === "http:" ? "HTTP" : scheme === "https:" ? "HTTPS" : "-";
  const timeout = number(deps.timeoutMs) || 2500;
  const T1 = await timed(async () => {
    const extMarker = new URL("../", import.meta.url).pathname.split("/").at(-2);
    const perf = startupPerf(deps.perf ?? read(() => win.performance), extMarker);
    const probe = deps.runHostContractProbe ?? runHostContractProbe;
    const result = await probe({ win, doc, idb: null, perf, extMarker, getContext: () => ctx });
    const api = result.hostApi, runtime = result.runtime;
    const context = api?.getContext === true;
    const channel = !!(api?.ConnectionManagerRequestService || api?.generateRaw || api?.generateQuietPrompt);
    const secure = runtime?.isSecureContext === true;
    const locks = runtime?.navigatorLocks === true, subtle = runtime?.cryptoSubtle === true;
    return { status: !context ? "FAIL" : channel && secure && locks && subtle ? "PASS" : "WARN",
      context, channel, secure, locks, subtle, modules: measured(result.hotPathPerf?.moduleCount),
      bytes: measured(result.hotPathPerf?.totalDecodedBytes) };
  }, timeout);
  const T2 = await timed(() => checkTouchAndViewport(doc, win), timeout);
  const T3 = await timed(() => annotations(doc, mode), timeout);
  const idb = mode === "sandbox" ? deps.idb ?? read(() => win.indexedDB) : null;
  const T4 = await timed(signal => storage(win, idb, mode, signal), timeout);
  const checks = { T1, T2, T3, T4 };
  const statuses = Object.values(checks).map(item => item.status);
  const status = statuses.includes("FAIL") ? "FAIL" : statuses.includes("WARN") ? "WARN" : "PASS";
  const elapsedMs = number(Date.now() - start);
  const report = { status, device, protocol, mode, elapsedMs, checks };
  const summary = Object.entries(checks).map(([id, item]) => id + "=" + item.status).join(" ");
  const oneLineMd = `[${status}] ${device} ${protocol} ${mode} ${elapsedMs}ms ${summary} hot=${T1.modules ?? "-"} modules/${T1.bytes ?? "-"} B`;
  return { report, oneLineMd };
}
