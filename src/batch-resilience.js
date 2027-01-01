// Feed the returned state into the next failure for this group only.
export function decideBatchRecovery(state = {}, errInfo = {}, budget = {}) {
  const size = state.batchSize ?? 6;
  const smaller = Math.max(1, Math.floor(size / 2));
  const status = Number(errInfo.status ?? errInfo.response?.status ?? errInfo.statusCode ?? errInfo.code);
  const code = errInfo.summaryError?.code ?? errInfo.code;
  const decision = (action, changes = {}) => ({ ...state, batchSize: size, delayMs: 0,
    rateCount: 0, networkCount: 0, ...changes, action });
  if (code === "REASONING_EXHAUSTED_FINAL" || code === "ABORTED") return decision("STOP");
  if (isUncertainTimeout(errInfo, status)) return decision("UNCERTAIN", { uncertain: true });
  if (code === "AUTH_OR_SECRET_MISMATCH" || status === 401 || status === 403)
    return decision("TRIP_CIRCUIT", { pauseAuto: true });
  if (budget.callsUsed >= budget.maxCallsPerRun)
    return decision("STOP_BUDGET_EXHAUSTED");
  if (code === "REASONING_EXHAUSTED") {
    const base = state.outputBudget ?? state.maxTokens ?? 1200;
    const suggested = Number(errInfo.suggestedMaxTokens);
    if (!state.boosted && base < 4096)
      return decision("RETRY_BOOSTED", { boosted: true,
        effectiveMaxTokens: Math.min(4096, suggested > base ? suggested : Math.max(2048, base * 2)) });
    return size > 1
      ? decision("SPLIT_AND_RETRY", { batchSize: smaller, boosted: false, effectiveMaxTokens: base })
      : decision("QUARANTINE", { reasonTag: "思考预算耗尽" });
  }
  if (code === "RATE_LIMITED" || status === 429) {
    const rateCount = (state.rateCount ?? 0) + 1;
    if (rateCount > 3) return decision("DEFER_RUN");
    const headers = errInfo.response?.headers ?? errInfo.headers;
    const after = errInfo.retryAfter ?? headers?.get?.("Retry-After") ?? headers?.["Retry-After"] ?? headers?.["retry-after"];
    const delayMs = parseRetryAfterMs(after, errInfo.nowMs ?? state.nowMs ?? budget.nowMs ?? NaN, { maxMs: 60000 });
    return decision("RETRY_BACKOFF", { rateCount, batchSize: rateCount === 2 ? smaller : size,
      delayMs: Number.isFinite(delayMs) ? delayMs : 2000 * 2 ** (rateCount - 1) });
  }
  if (code === "NETWORK_OR_CORS") {
    const networkCount = (state.networkCount ?? 0) + 1;
    if (errInfo.isCors || errInfo.cors || errInfo.summaryError?.isCors || /\bCORS\b/i.test(errInfo.message))
      return decision("QUARANTINE", { reasonTag: "CORS" });
    if (networkCount > 2) return decision("QUARANTINE", { reasonTag: "网络重试耗尽" });
    const timeout = errInfo.timeout || errInfo.isTimeout || errInfo.summaryError?.isTimeout ||
      /timeout|timed out|超时/i.test(errInfo.message);
    return decision("RETRY_BACKOFF", { networkCount, delayMs: 2000 * networkCount,
      batchSize: timeout && networkCount === 2 ? smaller : size });
  }
  return decision("STOP");
}

export function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", abort);
    const abort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };
    let timer;
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    timer = setTimeout(() => { cleanup(); resolve(); }, ms);
  });
}

export function parseRetryAfterMs(value, nowMs = Date.now(), { minMs = 1000, maxMs = 120000 } = {}) {
  const raw = String(value ?? "").trim();
  let ms;
  if (/^\d+$/.test(raw)) ms = Number(raw) * 1000;
  else {
    const time = Date.parse(raw);
    if (!Number.isFinite(time) || new Date(time).toUTCString() !== raw) return null;
    ms = time - nowMs;
  }
  return Math.min(maxMs, Math.max(minMs, ms));
}

function isUncertainTimeout(err, status) {
  const code = err?.summaryError?.code ?? err?.code;
  return err?.uncertain || err?.summaryError?.uncertain || code === "TIMEOUT_CLIENT" ||
    code === "TIMEOUT_GATEWAY" || ([408, 504, 524].includes(status) && err?.executed !== false);
}

export function classifyBatchError(err, { nowMs, isHidden, isOffline, wasDispatched = false } = {}) {
  const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status ?? err?.httpStatus ?? err?.code);
  const headers = err?.response?.headers ?? err?.headers;
  const retryAfter = err?.retryAfter ?? headers?.get?.("Retry-After") ??
    headers?.["Retry-After"] ?? headers?.["retry-after"];
  const network = err?.name === "TypeError" || err?.code === "ECONNRESET" ||
    (err?.code === "ETIMEDOUT" && err.phase !== "connect");
  let kind = "fatal";
  if (isUncertainTimeout(err, status)) kind = "uncertain_in_flight";
  else if (wasDispatched && (network || err?.executed === true && !status)) kind = "uncertain_in_flight";
  else if (status === 401 || status === 403) kind = "auth_fatal";
  else if (status === 429) kind = "rate_limit";
  else if ([502, 503, 504].includes(status)) kind = "transient_gateway";
  else if (status === 413 || status === 400 && /token|context|length|too long|too large/i.test(
    [err?.message, err?.code, err?.error?.message].join(" "))) kind = "token_overflow";
  else if (network || isOffline || isHidden) kind = "network_ambiguous";
  const retryable = ["rate_limit", "transient_gateway"].includes(kind) &&
    err?.executed !== true && !err?.pendingSave;
  return { kind, shouldHalveBatch: kind === "token_overflow" && err?.executed !== true,
    retryAfterMs: parseRetryAfterMs(retryAfter, nowMs), maxRetries: retryable ? 2 : 0 };
}

export function createBatchControllerState({ batchSize = 6, connectionId = "" } = {}) {
  return { batchSize, connectionId, isHidden: false, isOffline: false, paused: false,
    blockedConnections: [], uncertainBatches: [], retryCount: 0, delayMs: null };
}

export function stepBatchController(state, event) {
  const next = { ...state, quarantine: false, advance: false };
  if (event.connectionId != null && event.connectionId !== state.connectionId) {
    next.connectionId = event.connectionId;
    next.retryCount = 0;
    next.delayMs = null;
  }
  if (event.type === "VISIBILITY_CHANGE") next.isHidden = event.isHidden ?? event.hidden;
  if (event.type === "NETWORK_CHANGE") next.isOffline = event.isOffline ?? !event.online;
  let shrink = event.type === "BATCH_TRUNCATED_OR_OVERFLOW";
  if (event.type === "BATCH_HTTP_ERROR") {
    const error = event.error ?? event.err ?? event;
    const info = classifyBatchError(error, event);
    next.kind = info.kind;
    next.delayMs = null;
    shrink = info.shouldHalveBatch;
    if (info.kind === "auth_fatal") {
      next.blockedConnections = [...new Set([...next.blockedConnections, next.connectionId])];
    } else if (info.kind === "uncertain_in_flight") {
      next.uncertainBatches = [...next.uncertainBatches, event.batch ?? event.batchId];
    } else if (next.retryCount < info.maxRetries &&
        (info.kind !== "transient_gateway" || error.executed === false)) {
      next.delayMs = info.retryAfterMs ?? [2000, 8000][next.retryCount];
      next.retryCount++;
    }
  }
  if (shrink) {
    next.quarantine = next.advance = next.batchSize === 1;
    next.batchSize = Math.max(1, Math.floor(next.batchSize / 2));
    next.retryCount = 0;
    next.delayMs = null;
  }
  next.paused = next.isHidden || next.isOffline || next.blockedConnections.includes(next.connectionId)
    || next.uncertainBatches.length > 0;
  return next;
}

export function canAutoDispatch(state) {
  return state.status !== "RETRYING" && !state.uncertainBatches?.length &&
    !state.quarantinedDrafts?.some(item => !item.review || Array.isArray(item.review) && !item.review.length);
}

export function isSkippedTarget(db, branchId, target) {
  return db.skippedRanges?.some(r => r.branchId === branchId && (r.keys?.length
    ? r.keys.includes(target.compositeKey)
    : r.floorRange?.[0] <= target.endIndex && r.floorRange[1] >= target.startIndex)) ?? false;
}

// Actions address a queue entry by reference or batchId. Cursor denotes the next floor.
export function transitionQueueState(state, action) {
  const reject = error => ({ ...state, error, resolved: false });
  if (state.status === "RETRYING") return reject("ALREADY_RETRYING");
  const list = ["uncertainBatches", "quarantinedDrafts"].find(name =>
    state[name]?.some(x => action.item ? x === action.item : action.batchId != null && x.id === action.batchId));
  if (!list) return reject("BATCH_NOT_FOUND");
  const item = action.item ?? state[list].find(x => x.id === action.batchId);
  const next = { ...state, error: null, resolved: false };
  if (action.type === "RETRY_CONFIRMED") return { ...next, status: "RETRYING", unlocked: false };
  const [start, end] = item.floorRange ?? [];
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start)
    return reject("INVALID_RANGE");
  if (action.type === "SKIP_AND_UNLOCK") {
    next.skippedRanges = [...(state.skippedRanges ?? []), {
      branchId: state.branchId, taskId: state.id, keys: [...item.keys], floorRange: [start, end],
      reason: action.reason ?? "user_skipped", at: action.at,
    }];
  } else if (action.type === "MANUAL_PATCH_FLOOR") {
    const { floorIdx, summaryText } = action;
    const floorIds = item.floorIds ?? action.floorIds;
    if (!Number.isSafeInteger(floorIdx) || floorIdx < start || floorIdx > end ||
        floorIds && !floorIds.includes(floorIdx)) return reject("INVALID_FLOOR");
    if (typeof summaryText !== "string" || !summaryText.trim()) return reject("EMPTY_SUMMARY");
    const patchedFloors = [...new Set([...(item.patchedFloors ?? []), floorIdx])];
    const complete = floorIds ? floorIds.every(i => patchedFloors.includes(i))
      : patchedFloors.filter(i => Number.isInteger(i) && start <= i && i <= end).length === end - start + 1;
    if (!complete) {
      next[list] = state[list].map(x => x === item ? { ...item, floorIds, patchedFloors, review: undefined } : x);
      return { ...next, unlocked: false };
    }
  } else return reject("INVALID_ACTION");
  next[list] = state[list].filter(x => x !== item);
  next.resolved = true;
  next.autoCursor = Math.max(state.autoCursor ?? 0, end + 1);
  next.unlocked = canAutoDispatch(next);
  return next;
}
