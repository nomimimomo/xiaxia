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

export function classifyBatchError(err, { nowMs, isHidden, isOffline, wasDispatched = false } = {}) {
  const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status);
  const headers = err?.response?.headers ?? err?.headers;
  const retryAfter = err?.retryAfter ?? headers?.get?.("Retry-After") ??
    headers?.["Retry-After"] ?? headers?.["retry-after"];
  const network = err?.name === "TypeError" || err?.code === "ECONNRESET" ||
    (err?.code === "ETIMEDOUT" && err.phase !== "connect");
  let kind = "fatal";
  if (wasDispatched && (network || err?.executed === true && !status)) kind = "uncertain_in_flight";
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
