const schema = "sj-self-check-v2.8";
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const flag = v => typeof v === "boolean" ? v : null;
const choice = (...values) => v => values.includes(v) ? v : null;
const prefix = v => typeof v === "string" && /^[a-f0-9]{8}$/i.test(v) ? v.toLowerCase() : null;
const digest = v => typeof v === "string" && /^[a-f0-9]{64}$/i.test(v) ? v.toLowerCase() : null;
const fields = {
  host_hydration: { hydrated: flag },
  env_compat_mode: {
    lockMode: choice("web_locks", "storage_lease", "memory_only"),
    hashMode: choice("subtle", "js_fallback"), fencingToken: count,
  },
  chat_mes_integrity: { baselinePrefix: prefix, currentPrefix: prefix, matched: flag },
  external_hide_isolation: { before: count, after: count, widgetOverlap: flag },
  viewport_keyboard: { withinBounds: flag },
  cache_and_gates: { cacheEpoch: count, quarantinedDrafts: count, uncertainBatches: count, blockedBuckets: count },
};

// Rebuild from primitives only. Never serialize unknown keys, nested objects or toJSON hooks.
export function sanitizeSelfCheckReport(report) {
  const checks = {};
  for (const [name, validators] of Object.entries(fields)) {
    const input = report?.checks?.[name];
    const row = {};
    for (const [key, validate] of Object.entries(validators)) row[key] = validate(input?.[key]);
    const missing = Object.values(row).includes(null);
    let status = missing ? "WARN" : "PASS";
    if (name === "host_hydration" && !row.hydrated) status = "WARN";
    if (name === "env_compat_mode" && (row.lockMode !== "web_locks" || row.hashMode !== "subtle")) status = "WARN";
    if (name === "chat_mes_integrity" && (missing || !row.matched || row.baselinePrefix !== row.currentPrefix)) status = "FAIL";
    if (name === "external_hide_isolation") {
      if (row.widgetOverlap) status = "WARN";
      if (row.before === null || row.after === null || row.before !== row.after) status = "FAIL";
    }
    if (name === "viewport_keyboard" && row.withinBounds === false) status = "FAIL";
    if (name === "cache_and_gates" && (row.quarantinedDrafts || row.uncertainBatches || row.blockedBuckets)) status = "WARN";
    checks[name] = { status, ...row };
  }
  const states = Object.values(checks).map(row => row.status);
  const overall = states.includes("FAIL") ? "FAIL" : states.includes("WARN") ? "WARN" : "PASS";
  return { schema, overall, checks };
}

// Input is a plain snapshot. Rect and visualViewport share layout viewport CSS coordinates.
function withinViewport(v, r) {
  if (!v || !r) return null;
  const { offsetLeft: x = 0, offsetTop: y = 0, width, height } = v;
  const { left, top, right, bottom } = r;
  if (![x, y, width, height, left, top, right, bottom].every(Number.isFinite)) return null;
  return width > 0 && height > 0 && right > left && bottom > top &&
    left >= x - 4 && top >= y - 4 && right <= x + width + 4 && bottom <= y + height + 4;
}

export function runRuntimeSelfCheck(snapshot) {
  const s = snapshot ?? {};
  const baseline = digest(s.baselineSha256), current = digest(s.currentSha256);
  return sanitizeSelfCheckReport({ checks: {
    host_hydration: { hydrated: s.hydrated },
    env_compat_mode: s,
    chat_mes_integrity: {
      baselinePrefix: baseline?.slice(0, 8), currentPrefix: current?.slice(0, 8),
      matched: baseline !== null && baseline === current,
    },
    external_hide_isolation: {
      before: s.externalHiddenBefore, after: s.externalHiddenAfter, widgetOverlap: s.widgetOverlap,
    },
    viewport_keyboard: { withinBounds: withinViewport(s.visualViewport, s.panelRect) },
    cache_and_gates: s,
  } });
}

export function summarizeHostProbe(report) {
  const { hostApi: api, runtime } = report ?? {};
  const markers = [];
  const noChannel = !api?.ConnectionManagerRequestService && !api?.generateRaw;
  if (!api?.getContext) markers.push("宿主上下文不可用");
  if (noChannel) markers.push("缺少独立通道");
  if (!runtime?.isSecureContext) markers.push("HTTP 非安全上下文");
  if (!runtime?.indexedDB?.ok) markers.push("IDB 不可用");
  if (!runtime?.navigatorLocks) markers.push("无 Web Locks");
  if (!runtime?.cryptoSubtle) markers.push("无 SubtleCrypto");
  return { status: !api?.getContext || noChannel ? "FAIL" : markers.length ? "WARN" : "PASS", markers };
}
