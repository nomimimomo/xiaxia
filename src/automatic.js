import { canAutoDispatch, isSkippedTarget, classifyBatchError, parseRetryAfterMs, decideBatchRecovery } from "./batch-resilience.js";
import {
  activeBranchId,
  isTurnArchived,
  makeCompositeKey,
  slidingWindowState,
} from "./model.js";

// v1.2 RP Turn-Based Sliding Window Rolling Summary (Auto "摘要" Pipeline):
// - Only automatic progression / sliding window rolling uses the "摘要" (floor) pipeline.
// - Turn unit: Floor 0 (opening) is 1 standalone turn; afterwards [preceding userinput + following char]
//   is 1 turn, or a standalone char if no preceding userinput; manual summary floors are skipped.
// - Keeps the most recent N complete RP turns as full raw text without summarizing them.
// - When a new turn completes and pushes older turn(s) out of window N, only the oldest unarchived
//   turn(s) that slid out are summarized one-by-one, bound by compositeKey (sourceId::contentVersion::branchId).
// - Roll/swipe on recent floors never re-summarizes already archived history.
// - Disabled plugin mode immediately no-ops without touching chat or invoking models.
const queues = new WeakMap();
const blockedConnections = new WeakMap();

const CONTENT_BLOCK_REASONS = new Set([
  "SAFETY",
  "PROHIBITED_CONTENT",
  "BLOCKLIST",
  "CONTENT_FILTER",
  "RECITATION",
  "SPII",
  "IMAGE_SAFETY",
]);

const CONFIG_ERROR_PATTERN =
  /未找到可用的独立 API 连接|请先在手账设置中选择一个可用的连接配置|未提供独立 API 请求服务|暂不支持独立请求|所选独立连接已不存在或不可用|缺少静默隔离请求接口/;

function errorStatus(e) {
  return Number(e?.status ?? e?.statusCode ?? e?.response?.status);
}

function isContentBlock(e) {
  if (!e) return false;
  if (e.blockReason || e.contentBlocked) return true;
  const finish = String(e.finishReason ?? "").toUpperCase();
  return CONTENT_BLOCK_REASONS.has(finish);
}

function isConnectionFailure(e) {
  if (!e) return false;
  const status = errorStatus(e);
  if (status === 401 || status === 403 || e?.summaryError?.code === "AUTH_OR_SECRET_MISMATCH") return true;
  if (e.invalidConfig || e.configInvalid || e.code === "INVALID_CONFIG") return true;
  return CONFIG_ERROR_PATTERN.test(String(e.message ?? ""));
}

function isTurnFailure(e) {
  if (!e) return false;
  return errorStatus(e) === 400 || isContentBlock(e);
}

function connectionKey(j, settings = j.db.settings) {
  return JSON.stringify([j.epoch, j.owner, settings.connectionId, settings.apiMode ?? "", settings.profile ?? ""]);
}

export function blockAutomaticConnection(j, settings) {
  const conn = connectionKey(j, settings);
  if (conn !== connectionKey(j)) return;
  const blocked = blockedConnections.get(j) ?? new Set();
  blocked.add(conn);
  blockedConnections.set(j, blocked);
  const q = queues.get(j);
  if (q?.conn === conn) {
    q.blocked = true;
    clearTimeout(q.timer);
    q.retries.clear();
  }
}

export function retryDelay(e, count, now = Date.now()) {
  if (!e) return null;
  const status = errorStatus(e);
  const info = classifyBatchError(e, { wasDispatched: true, nowMs: now });
  if (info.kind === "uncertain_in_flight") return null;
  const safe = info.kind === "rate_limit" || (status >= 500 && status < 600 && e.executed === false)
    || (!status && e.code === "ETIMEDOUT" && e.phase === "connect");
  if (!safe || count >= 3 || e.executed === true || e.invalidConfig || e.configInvalid || isContentBlock(e) || e.pendingSave) return null;
  const after = e.retryAfter
    ?? e.response?.headers?.get?.("Retry-After")
    ?? e.response?.headers?.["Retry-After"]
    ?? e.response?.headers?.["retry-after"];
  return Math.max(parseRetryAfterMs(after, now) ?? 0, count === 1 ? 2000 : 8000);
}

export function clearAutomatic(j) {
  clearTimeout(queues.get(j)?.timer);
  queues.delete(j);
  blockedConnections.delete(j);
}

function scope(j) {
  return JSON.stringify([j.epoch,j.owner,j.db.bookId,activeBranchId(j.db),j.db.settings.connectionId,j.db.settings.apiMode,j.db.settings.profile]);
}

export async function summarizeCompleted(j, ids) {
  if (!ids?.length || !j.db || j.db.settings.summaryMode !== "auto" ||
      j.isPluginDisabled?.() || j.db.settings.pluginDisabled) return;
  const currentScope = scope(j);
  let q = queues.get(j);
  if (q?.scope !== currentScope) {
    clearTimeout(q?.timer);
    const conn = connectionKey(j);
    q = {
      scope: currentScope,
      conn,
      events: new Set(),
      seen: new Set(),
      retries: new Map(),
      blocked: blockedConnections.get(j)?.has(conn) ?? false,
    };
    queues.set(j, q);
  }
  ids.forEach(id => q.events.add(id));
  return drain(j,q);
}

export async function resumeAutomatic(j) {
  const q = queues.get(j);
  if (q && !q.running && (q.events.size || q.retries.size || q.remaining)) await drain(j, q);
}

async function drain(j,q) {
  const current = () => queues.get(j) === q && j.db && scope(j) === q.scope &&
    !j.isPluginDisabled?.() && !j.db.settings.pluginDisabled && j.db.settings.summaryMode === "auto";
  const busy = () => j.busy || j.generation || j.isMainGenerating?.();
  const wake = ms => {
    clearTimeout(q.timer);
    q.timer = setTimeout(() => drain(j,q).catch(() => {
      if (current()) clearAutomatic(j);
    }), Math.max(0, Math.min(ms, 2147483647)));
    q.timer.unref?.();
  };
  if (!current() || q.running || q.blocked) return;
  const blockedQueue = () => j.db.tasks?.some(t => !t.imported && t.owner === j.owner &&
    t.branchId === activeBranchId(j.db) && !canAutoDispatch(t));
  if (blockedQueue()) return;
  if (busy() || globalThis.document?.hidden || globalThis.navigator?.onLine === false) return wake(500);
  q.running = true;
  try {
    await j.refresh();
    if (!current() || busy() || blockedQueue()) return;
    const win = slidingWindowState(j.db,j.src);
    let slots = q.remaining ?? 0;
    q.remaining = 0;
    for (const s of j.src) {
      if (!q.events.has(s.id) || s.isTrueSystem || s.user || s.manualSummary) continue;
      const event = JSON.stringify([s.id,s.hash,win.windowSize]);
      if (!q.seen.has(event)) slots++;
      q.seen.add(event);
    }
    q.events.clear();
    if (slots && !win.windowSize) slots = Infinity;
    const attempts = j.db.settings.autoAttempts ??= {};
    const branch = activeBranchId(j.db);
    const keyOf = t => t.compositeKey ?? makeCompositeKey(t.primary.id,t.contentVersion,branch);
    const turns = (win.slidOutPendingTurns ?? []).filter(t => !isSkippedTarget(j.db, branch,
      t.compositeKey ? t : { ...t, compositeKey: keyOf(t) }));
    const live = new Set(turns.map(keyOf));
    for (const k of q.retries.keys()) if (!live.has(k)) q.retries.delete(k);
    for (const k of Object.keys(attempts)) if (!live.has(k) && attempts[k]?.state === "done") delete attempts[k];
    for (const turn of turns) {
      if (!current() || busy() || q.blocked) break;
      if (blockedQueue()) {
        q.remaining = slots;
        break;
      }
      const key = keyOf(turn);
      const retry = q.retries.get(key);
      if (retry) {
        if (retry.at > Date.now()) continue;
        q.retries.delete(key);
      } else {
        if (!slots || attempts[key] || attempts[turn.primary.id] === turn.contentVersion ||
            isTurnArchived(j.db,turn,branch)) continue;
        slots--;
      }
      const count = (retry?.count ?? 0)+1;
      attempts[key] = {count,state:"running"};
      let requestFailed = false;
      try {
        const result = await j.batch(turn.startIndex,turn.endIndex,true,false,{
          trigger:"auto",promptKind:"floor",expectedKey:key,
        });
        if (!current()) return;
        if (result?.status === "stopped") return clearAutomatic(j);
        if (result?.requestError) {
          requestFailed = true;
          throw result.requestError;
        }
        attempts[key].state = result?.status ?? "attempted";
      } catch (e) {
        if (!current() || e?.isCancelled) return;
        const connFailed = q.blocked || isConnectionFailure(e);
        let delay = requestFailed && !connFailed ? retryDelay(e,count) : null;
        if (requestFailed && !connFailed && e.summaryError?.code === "RATE_LIMITED" &&
            !e.pendingSave && e.executed !== true && !isContentBlock(e)) {
          const next = decideBatchRecovery({ batchSize: 1, rateCount: count - 1, nowMs: Date.now() }, e);
          if (next.action === "DEFER_RUN") {
            attempts[key].state = "review";
            break;
          }
          delay = next.delayMs;
        }
        const turnFailed = !connFailed && isTurnFailure(e);
        attempts[key].state = delay !== null ? "waiting" : (connFailed || turnFailed) ? "blocked" :
          e?.pendingSave ? "pendingSave" : "review";
        if (delay !== null) q.retries.set(key,{count,at:Date.now()+delay});
        if (connFailed) {
          blockAutomaticConnection(j);
          break;
        }
      }
    }
  } finally {
    q.running = false;
    if (current() && !q.blocked && !blockedQueue()) {
      if (q.events.size) wake(100);
      else if (q.retries.size) wake(Math.min(...Array.from(q.retries.values(),r=>r.at))-Date.now());
    }
  }
}
