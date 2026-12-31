import { canonicalJson } from "./host-bridge.js";
import { sha256Fallback } from "./crypto.js";
import { computeFloorFingerprint } from "./recall.js";
import { sanitizeExportPayload, previewSecretsMergeV2, applySecretsMergeAndRevalidate } from "./sanitize-export.js";
export { previewSecretsMergeV2, applySecretsMergeAndRevalidate };

export const CURRENT_SCHEMA_VERSION = 2;

function computeRevisionHash(doc) {
  return sha256Fallback(canonicalJson(doc ?? {})).slice(0, 32);
}

function utf8ByteLength(str) {
  return new TextEncoder().encode(String(str ?? "")).byteLength;
}

/**
 * 版本守卫：未知高版本强制只读拒绝降级覆盖。
 */
export function checkSchemaGuard(doc) {
  const version = Number(doc?.schemaVersion ?? doc?.schema ?? 1);
  if (version > CURRENT_SCHEMA_VERSION) {
    return { mode: "readonly", reason: "UNSUPPORTED_FUTURE_SCHEMA", version };
  }
  if (version < CURRENT_SCHEMA_VERSION) {
    return { mode: "needs_migration", fromVersion: version, toVersion: CURRENT_SCHEMA_VERSION };
  }
  return { mode: "readwrite", version };
}

/**
 * 只读解析导入包并递归剥离凭据字段。
 */
export function sanitizeAndValidateImport(rawImport) {
  const obj = typeof rawImport === "string" ? JSON.parse(rawImport) : rawImport;
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    throw new Error("导入数据格式无效");
  }
  const clean = sanitizeExportPayload(obj, "backup");
  const sourceFormat =
    clean.sourceFormat === "wi_projection" || clean.entries
      ? "wi_projection"
      : "native_json";
  const schemaVersion = Number(clean.schemaVersion ?? clean.schema ?? 1);
  const summaries = Array.isArray(clean.summaries)
    ? clean.summaries
    : Array.isArray(clean.records)
      ? clean.records
      : [];
  const periods = Array.isArray(clean.periods)
    ? clean.periods
    : Array.isArray(clean.archives)
      ? clean.archives
      : [];
  return {
    ...clean,
    sourceFormat,
    schemaVersion,
    summaries,
    periods,
  };
}

function buildFloorFpIndex(chatFloors) {
  const map = new Map();
  if (!Array.isArray(chatFloors)) return map;
  for (let i = 0; i < chatFloors.length; i++) {
    map.set(computeFloorFingerprint(chatFloors[i], i), i);
  }
  return map;
}

function resolveSourceAlignState(incoming, chatFloors, floorFpIndex) {
  if (!Array.isArray(chatFloors)) return "source_missing";
  const fp = incoming?.floorFingerprint;
  const floor = Number.isInteger(incoming?.floor)
    ? incoming.floor
    : Number.isInteger(incoming?.index)
      ? incoming.index
      : null;

  if (fp && floorFpIndex.has(fp)) return "matched";
  if (floor !== null && floor >= 0 && floor < chatFloors.length) {
    if (!fp) return "matched";
    return computeFloorFingerprint(chatFloors[floor], floor) === fp ? "matched" : "diverged";
  }
  return "source_missing";
}

function findMatchingLocal(localList, incoming) {
  if (!Array.isArray(localList)) return null;
  if (incoming.id) {
    const byId = localList.find((x) => x?.id === incoming.id);
    if (byId) return byId;
  }
  if (incoming.floorFingerprint) {
    const byFp = localList.find((x) => x?.floorFingerprint === incoming.floorFingerprint);
    if (byFp) return byFp;
  }
  if (incoming.periodKey) {
    const byPeriod = localList.find((x) => x?.periodKey === incoming.periodKey);
    if (byPeriod) return byPeriod;
  }
  return null;
}

const DIFF_FIELDS = ["summary", "text", "occurredDate", "toldDate", "epistemic", "locked", "errata"];

function diffSummaryFields(local, incoming, sourceFormat) {
  const diffs = [];
  for (const field of DIFF_FIELDS) {
    // 世界书投影缺失精细字段，或任意来源未提供 locked 时，视为未提供，绝不清空/解锁本地字段
    if ((sourceFormat === "wi_projection" || field === "locked") && incoming[field] === undefined) continue;
    const a = local[field];
    const b = incoming[field];
    if (a === undefined && b === undefined) continue;
    if (canonicalJson(a ?? null) !== canonicalJson(b ?? null)) {
      diffs.push({ field, local: a ?? null, incoming: b ?? null });
    }
  }
  return diffs;
}

/**
 * 阶段 1+2：只读生成字段级冲突预览（绝不修改 chatFloors 与 localJournal）。
 */
export function previewImportDiff(localJournal, rawImport, chatFloors = []) {
  const parsed = sanitizeAndValidateImport(rawImport);
  if (parsed.schemaVersion > CURRENT_SCHEMA_VERSION) {
    return { blocked: true, reason: "UNSUPPORTED_FUTURE_SCHEMA", version: parsed.schemaVersion };
  }

  const localSummaries = Array.isArray(localJournal?.summaries)
    ? localJournal.summaries
    : Array.isArray(localJournal?.records)
      ? localJournal.records
      : [];
  const floorFpIndex = buildFloorFpIndex(chatFloors);
  const items = [];

  for (const incoming of parsed.summaries) {
    const sourceState = resolveSourceAlignState(incoming, chatFloors, floorFpIndex);
    const local = findMatchingLocal(localSummaries, incoming);
    if (!local) {
      items.push({
        key: incoming.id ?? incoming.floorFingerprint ?? `add:${items.length}`,
        status: "add",
        sourceState,
        fieldDiffs: [],
        incoming,
        defaultDecision: "take_import",
      });
      continue;
    }
    const fieldDiffs = diffSummaryFields(local, incoming, parsed.sourceFormat);
    if (!fieldDiffs.length) continue;

    const defaultDecision =
      local.locked || local.protected || parsed.sourceFormat === "wi_projection"
        ? "keep_local"
        : "take_import";
    items.push({
      key: local.id,
      status: "conflict",
      sourceState,
      fieldDiffs,
      local,
      incoming,
      defaultDecision,
    });
  }

  const incomingSecrets = parsed.secrets ?? parsed.db?.secrets;
  return {
    blocked: false,
    secrets: previewSecretsMergeV2(localJournal?.secrets, incomingSecrets),
    incomingSecrets,
    baseRevisionHash: computeRevisionHash(localJournal),
    sourceFormat: parsed.sourceFormat,
    items,
  };
}

function applyDecisionsPure(snapshotBefore, diffPreview, decisionsMap) {
  const next = structuredClone(snapshotBefore);
  const listKey = Array.isArray(next.summaries) ? "summaries" : "records";
  if (!Array.isArray(next[listKey])) next[listKey] = [];
  if (!Array.isArray(next.legacyHistory)) next.legacyHistory = [];
  let appliedCount = 0;

  const getDecision = (item) => {
    if (decisionsMap instanceof Map && decisionsMap.has(item.key)) {
      return decisionsMap.get(item.key);
    }
    if (decisionsMap && typeof decisionsMap === "object" && !(decisionsMap instanceof Map) && item.key in decisionsMap) {
      return decisionsMap[item.key];
    }
    return item.defaultDecision;
  };

  for (const item of diffPreview.items) {
    const decision = getDecision(item);
    if (item.status === "add") {
      if (decision === "take_import") {
        next[listKey].push(structuredClone(item.incoming));
        appliedCount++;
      } else if (decision === "archive_history") {
        next.legacyHistory.push({
          ...structuredClone(item.incoming),
          archivedFrom: "import_conflict",
        });
        appliedCount++;
      }
      continue;
    }

    const idx = next[listKey].findIndex((x) => x?.id === item.key);
    if (idx < 0) continue;
    if (decision === "keep_local") continue;
    if (decision === "take_import") {
      const merged = { ...next[listKey][idx] };
      for (const diff of item.fieldDiffs) {
        merged[diff.field] = structuredClone(diff.incoming);
      }
      next[listKey][idx] = merged;
      appliedCount++;
    } else if (decision === "archive_history") {
      next.legacyHistory.push({
        ...structuredClone(item.incoming),
        archivedFrom: "import_conflict",
      });
      appliedCount++;
    }
  }

  return { next, appliedCount };
}

/**
 * 阶段 3：原子提交导入（持锁 -> 校验乐观锁 -> clone 应用 -> 写盘 -> 读回核验 -> 失败诚实区分回滚结果）。
 */
export async function commitImportAtomic({ diffPreview, decisionsMap, hostIO, secretsResolutions, sourceIndex }) {
  const lock = await hostIO.acquireLock("story_journal_commit");
  if (!lock?.acquired) return { ok: false, status: "lock_busy", error: "LOCK_BUSY", rolledBack: false };

  const snapshotBefore = structuredClone(hostIO.getJournal());
  const beforeChecksum = snapshotBefore.checksum ?? computeRevisionHash(snapshotBefore);
  try {
    if (computeRevisionHash(snapshotBefore) !== diffPreview.baseRevisionHash) {
      return { ok: false, status: "stale_preview", error: "STALE_PREVIEW", rolledBack: false };
    }

    const { next: nextState, appliedCount } = applyDecisionsPure(snapshotBefore, diffPreview, decisionsMap);
    let secretsStats;
    if (diffPreview.incomingSecrets) {
      const choices = secretsResolutions ?? decisionsMap?.secrets ?? new Map(
        [...diffPreview.secrets.items, ...diffPreview.secrets.evidences].map(({ key }) =>
          [key, decisionsMap instanceof Map ? decisionsMap.get(key) : decisionsMap?.[key]]));
      const merged = applySecretsMergeAndRevalidate(snapshotBefore.secrets, diffPreview.incomingSecrets,
        choices, sourceIndex ?? hostIO.sourceIndex);
      nextState.secrets = merged.secrets;
      secretsStats = merged.stats;
    }
    const total = appliedCount + (secretsStats?.mergedItems ?? 0) + (secretsStats?.mergedEvidences ?? 0);
    nextState.checksum = computeRevisionHash(nextState);

    hostIO.setJournal(nextState);
    await hostIO.saveChat();
    const verified = await hostIO.readBackVerify(nextState.checksum);
    if (!verified) throw new Error("READBACK_MISMATCH");

    return {
      ok: true,
      status: "verified",
      ...(secretsStats && { secretsStats }),
      appliedCount: total,
      committedCount: total,
      checksum: nextState.checksum,
    };
  } catch (err) {
    const errorMsg = err?.message ?? String(err);
    hostIO.setJournal(snapshotBefore);
    try {
      await hostIO.saveChat();
      const restored = await hostIO.readBackVerify(beforeChecksum);
      if (restored) {
        return {
          ok: false,
          status: "rollback_verified",
          rolledBack: true,
          serverState: "restored",
          error: errorMsg,
        };
      }
      return {
        ok: false,
        status: "rollback_local_only",
        rolledBack: false,
        serverState: "unverified",
        pauseAutoOps: true,
        error: errorMsg,
      };
    } catch (rbErr) {
      return {
        ok: false,
        status: "rollback_failed",
        rolledBack: false,
        serverState: "unverified",
        pauseAutoOps: true,
        error: errorMsg,
        rollbackError: rbErr?.message ?? String(rbErr),
      };
    }
  } finally {
    await hostIO.releaseLock(lock.token);
  }
}

const KNOWN_V2_KEYS = new Set([
  "secrets",
  "schemaVersion",
  "schema",
  "stateVersion",
  "checksum",
  "summaries",
  "records",
  "periods",
  "archives",
  "entityRegistry",
  "auditLog",
  "legacyHistory",
  "drafts",
  "migrationRollback",
  "skipAutoMigrateFromVersion",
  "_ext",
]);

function runPureMigrationChain(doc, fromVersion, toVersion) {
  let cur = doc;
  let v = fromVersion;
  while (v < toVersion) {
    if (v === 1) {
      const ext = { ...(cur._ext ?? {}) };
      for (const [k, val] of Object.entries(cur)) {
        if (!KNOWN_V2_KEYS.has(k)) ext[k] = val;
      }
      cur = {
        ...cur,
        schemaVersion: 2,
        ...(Object.keys(ext).length ? { _ext: ext } : {}),
      };
    }
    v++;
  }
  return cur;
}

/**
 * 升版前自动保留原始快照（<= 256KB 内联；超限提示外部备份）。
 */
export function migrateWithRollbackSnapshot(doc, { maxInlineBackupBytes = 262144 } = {}) {
  const guard = checkSchemaGuard(doc);
  if (guard.mode !== "needs_migration") return { migrated: false, guard, doc };
  if (doc?.skipAutoMigrateFromVersion === guard.fromVersion) {
    return { migrated: false, guard: { ...guard, skipped: true }, doc };
  }

  const rawBefore = JSON.stringify(doc);
  const next = runPureMigrationChain(structuredClone(doc), guard.fromVersion, guard.toVersion);

  if (utf8ByteLength(rawBefore) <= maxInlineBackupBytes) {
    next.migrationRollback = {
      fromVersion: guard.fromVersion,
      toVersion: guard.toVersion,
      migratedAt: Date.now(),
      rawJson: rawBefore,
    };
  } else {
    next.migrationRollback = {
      fromVersion: guard.fromVersion,
      toVersion: guard.toVersion,
      migratedAt: Date.now(),
      externalBackupRequired: true,
    };
  }
  return { migrated: true, guard, doc: next };
}

/**
 * 一键回退至迁移前原始字节态，并写入 skipAutoMigrateFromVersion 防刷新死循环重升。
 */
export function rollbackMigrationSnapshot(doc) {
  const rb = doc?.migrationRollback;
  if (!rb?.rawJson) {
    throw new Error("没有可回退的原始快照，请使用外部备份文件恢复");
  }
  const restored = JSON.parse(rb.rawJson);
  restored.skipAutoMigrateFromVersion = rb.fromVersion;
  return restored;
}
