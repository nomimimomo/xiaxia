import { buildElasticContextPlan, applyHandoffPlan, MAX_ENTITIES } from "./entity-registry.js";

export const PERF_COST_LIMITS = Object.freeze({
  MAX_PERSISTED_BYTES: 600 * 1024,
  HARD_PERSISTED_BYTES: 1024 * 1024,
  HANDOFF_P95_MS: 12,
  HANDOFF_P99_MS: 15,
  SOFT_TIME_GUARD_MS: 10,
  COLD_INDEX_MS: 40,
  MAX_AUDIT_LOG: 100,
  MAX_LEGACY_HISTORY: 100,
  MAX_LEGACY_HISTORY_BYTES: 64 * 1024,
  MAX_ENTITIES,
  MAX_DRAFTS: 20,
  MAX_QUERY_CHARS: 2000,
});

function buildInvertedAndIdfIndex(journal) {
  const summaries = Array.isArray(journal?.summaries)
    ? journal.summaries
    : Array.isArray(journal?.records)
      ? journal.records
      : [];
  const periods = Array.isArray(journal?.periods)
    ? journal.periods
    : Array.isArray(journal?.archives)
      ? journal.archives
      : [];

  const inverted = new Map();
  const docFreq = new Map();
  const absorbedByPeriod = new Map();
  const total = Math.max(1, summaries.length);

  for (let i = 0; i < summaries.length; i++) {
    const s = summaries[i];
    if (!s) continue;
    const keys = new Set([
      ...(s.entityIds ?? []),
      ...(s.structured?.people ?? []),
      ...(s.epistemic?.participants ?? []),
    ]);
    for (const k of keys) {
      if (!k) continue;
      let bucket = inverted.get(k);
      if (!bucket) {
        bucket = [];
        inverted.set(k, bucket);
      }
      bucket.push(i);
      docFreq.set(k, (docFreq.get(k) ?? 0) + 1);
    }
  }

  const idfMap = new Map();
  for (const [k, count] of docFreq.entries()) {
    idfMap.set(k, Math.log(1 + (total + 1) / (count + 1)));
  }

  for (const p of periods) {
    if (!p?.id && !p?.period) continue;
    const key = p.id ?? p.period;
    const ids = new Set(
      (p.sources ?? p.lineage?.sourceIds ?? []).map((x) => (typeof x === "string" ? x : x?.id)).filter(Boolean),
    );
    absorbedByPeriod.set(key, ids);
  }

  return { inverted, idfMap, absorbedByPeriod, summaryCount: summaries.length };
}

/**
 * 内存派生索引 LRU 缓存（绝不落盘；切聊超过 maxChats 自动淘汰最旧项）。
 */
export class RuntimeIndexCache {
  constructor(maxChats = 2) {
    this.maxChats = maxChats;
    this.cache = new Map();
  }

  getOrBuild(chatKey, journal) {
    const ver = journal?.stateVersion ?? 0;
    const hit = this.cache.get(chatKey);
    if (hit && hit.stateVersion === ver) {
      this.cache.delete(chatKey);
      this.cache.set(chatKey, hit);
      return hit;
    }
    const built = buildInvertedAndIdfIndex(journal);
    const entry = { stateVersion: ver, ...built };
    this.cache.set(chatKey, entry);
    if (this.cache.size > this.maxChats) {
      this.cache.delete(this.cache.keys().next().value);
    }
    return entry;
  }

  delete(chatKey) {
    return this.cache.delete(chatKey);
  }

  clear() {
    this.cache.clear();
  }

  get size() {
    return this.cache.size;
  }
}

/**
 * 反向尾扫近窗回合：绝不访问前段历史楼层，跳过系统与外部隐藏楼，单楼截断至末尾 maxQueryChars。
 */
export function extractRecentWindowReverse(
  chat,
  { turns = 5, maxQueryChars = PERF_COST_LIMITS.MAX_QUERY_CHARS } = {},
) {
  const floorIndices = new Set();
  const floorFps = new Set();
  const snippets = [];
  if (!Array.isArray(chat) || !chat.length) {
    return { floorIndices, floorFps, queryText: "" };
  }

  let turnCount = 0;
  let lastWasUser = false;
  for (let i = chat.length - 1; i >= 0 && turnCount < turns; i--) {
    const msg = chat[i];
    if (!msg || msg.is_system) continue;
    floorIndices.add(i);
    if (msg.extra?.storyJournalHash) floorFps.add(msg.extra.storyJournalHash.slice(0, 16));
    const raw = String(msg.mes ?? "");
    const tail = raw.length > maxQueryChars ? raw.slice(-maxQueryChars) : raw;
    if (tail) snippets.push(tail);
    if (msg.is_user) {
      if (!lastWasUser) turnCount++;
      lastWasUser = true;
    } else {
      lastWasUser = false;
    }
  }
  snippets.reverse();
  return { floorIndices, floorFps, queryText: snippets.join("\n") };
}

function stripEmptyAndTransientFields(item) {
  if (!item || typeof item !== "object") return item;
  const out = {};
  for (const [k, v] of Object.entries(item)) {
    if (k.startsWith("_tmp") || k === "debug" || k === "rawOutput") continue;
    if (v === null || v === undefined || v === false || v === "") continue;
    if (Array.isArray(v) && v.length === 0) continue;
    if (k === "floorFingerprint" && typeof v === "string" && v.length > 16) {
      out[k] = v.slice(0, 16);
      continue;
    }
    if (k === "hash" && typeof v === "string" && /^[a-f0-9]{64}$/i.test(v)) {
      out[k] = v.slice(0, 16);
      continue;
    }
    out[k] = v;
  }
  return out;
}

function pruneEntitiesForSave(items, cap = PERF_COST_LIMITS.MAX_ENTITIES) {
  if (!Array.isArray(items) || items.length <= cap) return Array.isArray(items) ? items : [];
  return items
    .slice()
    .sort((a, b) => {
      const aArch = a?.avatarKey ? 1 : 0;
      const bArch = b?.avatarKey ? 1 : 0;
      if (aArch !== bArch) return bArch - aArch;
      const sc = (b?.seenCount ?? 0) - (a?.seenCount ?? 0);
      if (sc !== 0) return sc;
      return (b?.lastFloor ?? -1) - (a?.lastFloor ?? -1);
    })
    .slice(0, cap);
}

function capLegacyHistory(list, maxItems, maxBytes) {
  const sliced = Array.isArray(list) ? list.slice(-maxItems) : [];
  const enc = new TextEncoder();
  while (sliced.length > 0 && enc.encode(JSON.stringify(sliced)).byteLength > maxBytes) {
    sliced.shift();
  }
  return sliced;
}

/**
 * 落盘前确定性裁剪：去默认值/临时字段、截短指纹、守住环形上限。
 */
export function compactJournalForSave(journal, limits = PERF_COST_LIMITS) {
  const src = journal && typeof journal === "object" ? journal : {};
  // Live Journal snapshots must retain their schema and full evidence hashes.
  if (limits.runtimeOnly) {
    const out = { ...src };
    if (Array.isArray(src.logs)) {
      const cutoff = Date.now() - 7 * 86400000;
      let bytes = 0;
      out.logs = [];
      for (const log of src.logs.slice(-100).reverse()) {
        if (Number.isFinite(log?.at) && log.at < cutoff) continue;
        bytes += new TextEncoder().encode(JSON.stringify(log)).length;
        if (bytes > 64 * 1024) break;
        out.logs.unshift(log);
      }
    }
    if (Array.isArray(src.tasks)) out.tasks = src.tasks.map(task => {
      if (task?.status !== "done" || typeof task.raw !== "string" || task.raw.length <= 32768 ||
          !task.details?.some?.(d => d?.rawOutput === task.raw)) return task;
      const { raw, ...rest } = task;
      return rest;
    });
    return out;
  }
  const summaries = Array.isArray(src.summaries)
    ? src.summaries.map(stripEmptyAndTransientFields)
    : Array.isArray(src.records)
      ? src.records.map(stripEmptyAndTransientFields)
      : [];
  const periods = Array.isArray(src.periods)
    ? src.periods.map(stripEmptyAndTransientFields)
    : Array.isArray(src.archives)
      ? src.archives.map(stripEmptyAndTransientFields)
      : [];
  const out = {
    schemaVersion: src.schemaVersion ?? 2,
    stateVersion: src.stateVersion ?? 0,
    checksum: src.checksum ?? "",
    summaries,
    periods,
    entityRegistry: {
      items: pruneEntitiesForSave(
        src.entityRegistry?.items ?? (Array.isArray(src.entityRegistry) ? src.entityRegistry : []),
        limits.MAX_ENTITIES,
      ),
    },
    auditLog: Array.isArray(src.auditLog) ? src.auditLog.slice(-limits.MAX_AUDIT_LOG) : [],
    legacyHistory: capLegacyHistory(
      src.legacyHistory,
      limits.MAX_LEGACY_HISTORY,
      limits.MAX_LEGACY_HISTORY_BYTES,
    ),
    drafts: Array.isArray(src.drafts) ? src.drafts.slice(-limits.MAX_DRAFTS) : [],
  };
  if (src.migrationRollback) out.migrationRollback = src.migrationRollback;
  return out;
}

/**
 * 带软时间预算熔断的快速 handoff 入口（严格只读、0 API、绝不访问前段历史楼层）。
 */
export function fastHandoff({
  chatKey,
  journal,
  chat,
  runtimeCache,
  hostAdapter,
  options = {},
}) {
  const t0 = performance.now();
  const idx = runtimeCache ? runtimeCache.getOrBuild(chatKey, journal) : null;
  const recentWindow = extractRecentWindowReverse(chat, {
    turns: options.recentTurns ?? 5,
    maxQueryChars: options.maxQueryChars ?? PERF_COST_LIMITS.MAX_QUERY_CHARS,
  });

  const plan = buildElasticContextPlan({
    journal,
    chat,
    recentWindow,
    indexCache: idx,
    deadlineMs: t0 + (options.softTimeGuardMs ?? PERF_COST_LIMITS.SOFT_TIME_GUARD_MS),
    ...options,
  });

  const res = applyHandoffPlan(plan, hostAdapter, options.key);
  return {
    ...res,
    plan,
    elapsedMs: performance.now() - t0,
    degraded: plan.degraded ?? null,
  };
}

export function slimForPersistence(state) {
  const { _derived, _tokenCache, _previewStats, lastRenderedPrompt, ...payload } = state;
  const bytes = new TextEncoder().encode(JSON.stringify(payload)).byteLength;
  const level = bytes >= 1536 * 1024 ? "critical" : bytes >= 512 * 1024 ? "warn" : "ok";
  return { payload, diagnostics: { bytes, level } };
}
