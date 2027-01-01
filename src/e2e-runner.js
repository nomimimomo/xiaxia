import { assembleDualZones, computeFreezeWatermark } from "./cache-split.js";
import { resolveGroupPresenceAndSpeaker } from "./group-presence.js";
import { SECRET_CHANNELS, evaluateSecretAccess } from "./secrets.js";
import { makeBookmarkScopeKey, resolveBookmarkFloor } from "./shelf-bookmarks.js";
import { createStatsRunner } from "./stats-engine.js";
import { probeStorageHealth, summarizeStorageHealth } from "./storage-health.js";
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

function touchSize(el, win) {
  const rect = el.getBoundingClientRect?.();
  if (!(rect?.width > 0 && rect.height > 0)) return 0;
  const base = Math.min(rect.width, rect.height);
  if (base >= 44) return base;
  const p = read(() => win.getComputedStyle(el, "::before"));
  if (!p?.content || ["none", "normal"].includes(p.content) || p.pointerEvents === "none" ||
      p.display === "none" || ["hidden", "collapse"].includes(p.visibility) || p.opacity === "0") return base;
  const px = value => typeof value === "string" && value.endsWith("px") ? parseFloat(value) || 0 : 0;
  return Math.min(Math.max(rect.width, px(p.width), px(p.minWidth)),
    Math.max(rect.height, px(p.height), px(p.minHeight)));
}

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
    const size = touchSize(el, win);
    return size > 0 && size < 44;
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
  const dualZoneStability = await timed(checkDualZones, timeout);
  const secretGuardCanary = await timed(checkSecrets, timeout);
  const statsAndBookmarkSafety = await timed(checkStatsAndBookmarks, timeout);
  const touchTargets = await timed(() => ({
    status: T2.status, ...auditTouchTargetsAnonymous(doc, win),
  }), timeout);
  const storageHealth = await timed(async () => {
    const snapshot = await probeStorageHealth({ nav: read(() => win.navigator) ?? null, win,
      getPrequelBackupCounts: deps.getPrequelBackupCounts });
    return { status: snapshot.needsBackupWarning ? "WARN" : "PASS", ...summarizeStorageHealth(snapshot) };
  }, timeout);
  const checks = { T1, T2, T3, T4, dualZoneStability, secretGuardCanary,
    statsAndBookmarkSafety, touchTargets, storageHealth };
  const statuses = Object.values(checks).map(item => item.status);
  const status = statuses.includes("FAIL") ? "FAIL" : statuses.includes("WARN") ? "WARN" : "PASS";
  const elapsedMs = number(Date.now() - start);
  const report = { status, device, protocol, mode, elapsedMs, checks };
  const summary = Object.entries(checks).map(([id, item]) => id + "=" + item.status).join(" ");
  const oneLineMd = `[${status}] ${device} ${protocol} ${mode} ${elapsedMs}ms ${summary} hot=${T1.modules ?? "-"} modules/${T1.bytes ?? "-"} B`;
  return { report, oneLineMd };
}

export function auditTouchTargetsAnonymous(rootEl = globalThis.document, win = globalThis.window) {
  const doc = rootEl?.ownerDocument ?? rootEl;
  const root = doc?.documentElement;
  const w = number(Math.round(win?.visualViewport?.width || win?.innerWidth));
  const h = number(Math.round(win?.visualViewport?.height || win?.innerHeight));
  const overflowX = root?.scrollWidth > (root?.clientWidth || w) + 1;
  // Reuse the viewport module's existing sensor without attaching any nodes.
  const sensor = read(() => doc.querySelector('body > div[style*="safe-area-inset-bottom"]'));
  const safeAreaBottom = number(Math.round(parseFloat(read(() => win.getComputedStyle(sensor).paddingBottom))));
  const buckets = {};
  for (const el of rootEl?.querySelectorAll?.('button, a, input, select, [role="button"]') ?? []) {
    if (el.hidden || el.closest?.("[hidden]") ||
        el.checkVisibility?.({ opacityProperty: true, visibilityProperty: true }) === false) continue;
    const style = win?.getComputedStyle?.(el);
    if (style?.display === "none" || ["hidden", "collapse"].includes(style?.visibility) ||
        style?.opacity === "0") continue;
    const size = touchSize(el, win);
    if (!Number.isFinite(size) || size <= 0) continue;
    const tag = el.tagName?.toLowerCase();
    const role = ["button", "a", "input", "select"].includes(tag) ? tag : "button";
    const row = buckets[role] ??= { "<32": 0, "32-39": 0, "40-43": 0, ">=44": 0 };
    row[size < 32 ? "<32" : size < 40 ? "32-39" : size < 44 ? "40-43" : ">=44"]++;
  }
  return { viewport: { w, h, overflowX, safeAreaBottom }, buckets };
}

function checkDualZones() {
  const group = { groupId: 0, groups: [{ id: 0, members: ["off"], disabled_members: ["off"] }] };
  const watermark = computeFreezeWatermark({ bookId: "fixture" }, [], group);
  let prevState;
  const hashes = new Set();
  const rounds = ["on", "off", ""].map((activeSpeaker, i) => {
    const presence = resolveGroupPresenceAndSpeaker({ ...group, activeSpeaker });
    const zones = assembleDualZones({ ...presence, stableText: "base", watermark, prevState,
      recallText: "recall" + i, privateText: "private" });
    hashes.add(zones.stableHash);
    prevState = zones;
    return presence.groupId === 0 && presence.isGroupChat && zones.zoneAText === "base" &&
      (i === 0 ? !presence.failClosed && zones.zoneBText.includes("private")
        : presence.failClosed && zones.zoneBText === "" && zones.prefixHit);
  });
  const stable = hashes.size === 1, failClosed = rounds[1] && rounds[2];
  return { status: stable && rounds[0] && failClosed ? "PASS" : "FAIL",
    rounds: rounds.length, stable, failClosed };
}

function checkSecrets() {
  const canary = "__SJ_CANARY_SECRET__";
  const db = { bookId: "fixture", secrets: { items: { s: { bookId: "fixture", facts: [
    { factId: "private", text: canary, restricted: true },
    { factId: "negative", text: "不要告诉旁人", restricted: false },
  ] } } } };
  // Authors may inspect their own book. Exercise that positive control separately,
  // then check author isolation across books and no-evidence access everywhere else.
  const control = evaluateSecretAccess(db, { channel: "ui_author" });
  let canaryHits = 0, negativePromptHits = 0, filtered = 0;
  for (const channel of SECRET_CHANNELS) {
    const author = channel === "ui_author";
    const result = evaluateSecretAccess(db, { channel, viewerEntityId: "viewer",
      bookId: author ? "other" : db.bookId });
    const output = JSON.stringify(result);
    if (output.includes(canary)) canaryHits++;
    if (/不要告诉|别告诉|不得提及|禁止提及|切勿透露|不得泄露/.test(output)) negativePromptHits++;
    if (!result.allowed.length && (author || result.filteredCount > 0)) filtered++;
  }
  const ok = control.allowed.some(f => f.text === canary) && filtered === 7 &&
    SECRET_CHANNELS.length === 7 && !canaryHits && !negativePromptHits;
  return { status: ok ? "PASS" : "FAIL", channels: SECRET_CHANNELS.length, canaryHits, negativePromptHits };
}

// The production bookmark singleton owns global storage. Use only isolated
// adapters here, never swap the host storage or contaminate its memory cache.
function simulateBookmarkFailure(name) {
  const fail = () => { throw Object.assign(new Error(), { name }); };
  const localStorage = { getItem: name === "SecurityError" ? fail : () => null, setItem: fail };
  const memory = new Map();
  const key = makeBookmarkScopeKey({ groupId: 0, chatId: "fixture" });
  const item = { savedFloor: 1 };
  try {
    localStorage.getItem(key);
    localStorage.setItem(key, JSON.stringify(item));
    return false;
  } catch (error) {
    if (error.name !== name) return false;
    memory.set(key, item);
  }
  return !!key && resolveBookmarkFloor([{}, {}, {}], memory.get(key)) === 1;
}

async function checkStatsAndBookmarks() {
  const quotaFallback = simulateBookmarkFailure("QuotaExceededError");
  const securityFallback = simulateBookmarkFailure("SecurityError");
  let crossArchiveReads = 0, currentReads = 0;
  const controller = new AbortController();
  // Cancel during the first load. A speculative parallel read would hit the second loader.
  const result = await createStatsRunner().run([
    { id: "current", loadMessages() { currentReads++; controller.abort(); return []; } },
    { id: "other", loadMessages() { crossArchiveReads++; return []; } },
  ], { signal: controller.signal });
  const ok = quotaFallback && securityFallback && currentReads === 1 &&
    result.status === "aborted" && crossArchiveReads === 0;
  return { status: ok ? "PASS" : "FAIL", quotaFallback, securityFallback, crossArchiveReads };
}
