import { blockedArchive, floorScope, propagateFloorCorrectionToBuckets } from "./epistemic-partition.js";
import { sha256Fallback } from "./crypto.js";

const DEFAULT_SENTINEL = ["<!-- SJ:BEGIN -->", "<!-- SJ:END -->"];

function isArchiveLocked(archive) {
  return Boolean(archive?.manual || archive?.protected || archive?.manualLock);
}

function getArchiveSourceIds(archive) {
  if (!Array.isArray(archive?.sources)) return [];
  return archive.sources
    .map((s) => (typeof s === "string" ? s : s?.id))
    .filter(Boolean);
}

function getArchiveSourceFloors(archive, recordsById) {
  const set = new Set();
  if (Array.isArray(archive?.sourceFloors)) {
    for (const f of archive.sourceFloors) {
      if (Number.isInteger(f) && f >= 0) set.add(f);
    }
  }
  for (const id of getArchiveSourceIds(archive)) {
    const rec = recordsById.get(id);
    if (rec && Number.isInteger(rec.index) && rec.index >= 0) {
      set.add(rec.index);
    }
  }
  return set;
}

function archiveMatchesTarget(archive, { recordId, floor }, recordsById) {
  if (recordId) {
    const ids = getArchiveSourceIds(archive);
    if (ids.length) return ids.includes(recordId);
  }
  if (Number.isInteger(floor) && floor >= 0) {
    const floors = getArchiveSourceFloors(archive, recordsById);
    if (floors.has(floor)) return true;
  }
  return false;
}

function resolveTarget(db, target, newRecord) {
  const records = Array.isArray(db?.records) ? db.records : [];
  let recordId = null;
  let floor = null;
  let sourceId = null;
  let oldRecord = null;

  if (typeof target === "number" && Number.isInteger(target)) {
    floor = target;
    oldRecord = records.find((r) => r?.valid !== false && r.index === floor) ?? null;
    recordId = newRecord?.id ?? oldRecord?.id ?? null;
    sourceId = newRecord?.sourceId ?? oldRecord?.sourceId ?? null;
  } else if (typeof target === "string" && target.trim()) {
    recordId = target.trim();
    oldRecord = records.find((r) => r?.id === recordId) ?? null;
    floor = Number.isInteger(newRecord?.index)
      ? newRecord.index
      : Number.isInteger(oldRecord?.index)
        ? oldRecord.index
        : null;
    sourceId = newRecord?.sourceId ?? oldRecord?.sourceId ?? null;
  } else if (target && typeof target === "object") {
    recordId = target.recordId ?? target.id ?? newRecord?.id ?? null;
    floor = Number.isInteger(target.floor)
      ? target.floor
      : Number.isInteger(target.index)
        ? target.index
        : Number.isInteger(newRecord?.index)
          ? newRecord.index
          : null;
    oldRecord =
      (recordId && records.find((r) => r?.id === recordId)) ||
      (Number.isInteger(floor) && records.find((r) => r?.valid !== false && r.index === floor)) ||
      null;
    sourceId = target.sourceId ?? newRecord?.sourceId ?? oldRecord?.sourceId ?? null;
    if (floor === null && Number.isInteger(oldRecord?.index)) floor = oldRecord.index;
    if (!recordId && oldRecord?.id) recordId = oldRecord.id;
  }

  return { recordId, floor, sourceId, oldRecord };
}

function getErrataKey({ recordId, floor }) {
  if (recordId) return `rec:${recordId}`;
  if (Number.isInteger(floor)) return `floor:${floor}`;
  return `unknown:${Date.now()}`;
}

function formatErrataLine(erratum) {
  const label = Number.isInteger(erratum?.floor) ? `#${erratum.floor}` : erratum?.recordId ?? "";
  return `[勘误·覆盖前文关于${label}的说法] ${erratum?.correctedSummary ?? ""}`.trim();
}

function mergeNoteWithSentinel(existingNote, blockBody, sentinel) {
  const [begin, end] =
    Array.isArray(sentinel) && sentinel.length === 2 ? sentinel : DEFAULT_SENTINEL;
  const wrapped = blockBody ? `${begin}\n${blockBody}\n${end}` : "";
  const existing = String(existingNote ?? "");
  if (!existing) return wrapped;
  const startIdx = existing.indexOf(begin);
  const endIdx = startIdx >= 0 ? existing.indexOf(end, startIdx + begin.length) : -1;
  if (startIdx >= 0 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + end.length);
    if (!wrapped) return `${before}${after}`.replace(/\n{3,}/g, "\n\n").trim();
    return `${before}${wrapped}${after}`;
  }
  if (!wrapped) return existing;
  return `${existing.trimEnd()}\n\n${wrapped}`;
}

function collectErrataForArchive(db, archive, recordsById) {
  const errataMap = db?.errata && typeof db.errata === "object" ? db.errata : {};
  const list = [];
  const dirtyIds = new Set(archive?.dirtyRecordIds ?? []);
  const dirtyFloors = new Set(archive?.dirtyFloors ?? []);
  const sourceIds = new Set(getArchiveSourceIds(archive));
  const sourceFloors = getArchiveSourceFloors(archive, recordsById);

  for (const err of Object.values(errataMap)) {
    if (!err || typeof err !== "object") continue;
    const hitById = err.recordId && (dirtyIds.has(err.recordId) || sourceIds.has(err.recordId));
    const hitByFloor =
      Number.isInteger(err.floor) && (dirtyFloors.has(err.floor) || sourceFloors.has(err.floor));
    if (hitById || hitByFloor) list.push(err);
  }
  return list;
}

/**
 * 统一编译所有投递渠道产物（Single Source of Projection）。
 * 脏且未锁定归档：立即跳过旧归档文本，回退至清洁单楼记录；
 * 脏且人工锁定归档：保留人工正文，紧邻追加高优先级勘误覆盖行。
 */
export function compileDeliveryBundle(
  db,
  { noteSentinel = DEFAULT_SENTINEL, existingNote = "" } = {},
) {
  const records = Array.isArray(db?.records) ? db.records : [];
  const archives = Array.isArray(db?.archives) ? db.archives : [];
  const recordsById = new Map(records.filter(Boolean).map((r) => [r.id, r]));
  const errataMap = db?.errata && typeof db.errata === "object" ? db.errata : {};

  const lines = [];
  const coveredRecordIds = new Set();
  const dirtyWorldInfoKeys = [];
  const worldInfoPatches = [];

  for (const a of archives) {
    if (!a || a.valid === false) continue;
    if (blockedArchive(a)) continue;
    const isDirty =
      (Array.isArray(a.dirtyFloors) && a.dirtyFloors.length > 0) ||
      (Array.isArray(a.dirtyRecordIds) && a.dirtyRecordIds.length > 0);
    const sourceIds = getArchiveSourceIds(a);
    const wiKey = a.worldInfoKey ?? (a.period ? `sj:period:${a.period}` : null);

    if (!isDirty) {
      const text = String(a.text ?? "").trim();
      if (text) lines.push(text);
      for (const id of sourceIds) coveredRecordIds.add(id);
      continue;
    }

    const relevantErrata = collectErrataForArchive(db, a, recordsById);
    if (isArchiveLocked(a)) {
      const lockedLines = [];
      const baseText = String(a.text ?? "").trim();
      if (baseText) lockedLines.push(baseText);
      for (const err of relevantErrata) lockedLines.push(formatErrataLine(err));
      const merged = lockedLines.join("\n");
      if (merged) lines.push(merged);
      for (const id of sourceIds) coveredRecordIds.add(id);
      if (wiKey) {
        dirtyWorldInfoKeys.push(wiKey);
        worldInfoPatches.push({ key: wiKey, period: a.period ?? "", content: merged, locked: true });
      }
      continue;
    }

    // 脏且未锁定：立刻跳过旧归档文本，回退为该期清洁单楼记录
    const fallbackLines = [];
    for (const id of sourceIds) {
      const rec = recordsById.get(id);
      if (!rec || rec.valid === false) continue;
      const err = errataMap[`rec:${rec.id}`] ?? errataMap[`floor:${rec.index}`];
      const text = String(err?.correctedSummary ?? rec.text ?? rec.summary ?? "").trim();
      if (text) fallbackLines.push(text);
      coveredRecordIds.add(id);
    }
    // 兜底：若归档仅记录了 sourceFloors 而没有 sourceIds
    if (!sourceIds.length && Array.isArray(a.sourceFloors)) {
      for (const floor of a.sourceFloors) {
        const rec = records.find((r) => r?.valid !== false && r.index === floor);
        const err = errataMap[`floor:${floor}`] ?? (rec ? errataMap[`rec:${rec.id}`] : null);
        const text = String(err?.correctedSummary ?? rec?.text ?? rec?.summary ?? "").trim();
        if (text) fallbackLines.push(text);
        if (rec?.id) coveredRecordIds.add(rec.id);
      }
    }
    const patchContent = fallbackLines.join("\n");
    if (patchContent) lines.push(patchContent);
    if (wiKey) {
      dirtyWorldInfoKeys.push(wiKey);
      worldInfoPatches.push({ key: wiKey, period: a.period ?? "", content: patchContent, locked: false });
    }
  }

  for (const r of records) {
    if (!r || r.valid === false || coveredRecordIds.has(r.id)) continue;
    const err = errataMap[`rec:${r.id}`] ?? errataMap[`floor:${r.index}`];
    const text = String(err?.correctedSummary ?? r.text ?? r.summary ?? "").trim();
    if (text) lines.push(text);
  }

  const extensionPromptText = lines.join("\n");
  const authorsNoteBlock = mergeNoteWithSentinel(existingNote, extensionPromptText, noteSentinel);

  return {
    extensionPromptText,
    authorsNoteBlock,
    dirtyWorldInfoKeys: [...new Set(dirtyWorldInfoKeys)],
    worldInfoPatches,
  };
}

/**
 * 传播单楼纠错：写入 errata、仅标脏血缘命中的月/年/范围归档，零触碰无关月份。
 */
export function propagateFloorCorrection(db, target, newRecord, options = {}) {
  if (!db || typeof db !== "object") {
    throw new Error("无效的手账对象");
  }
  if (!db.errata || typeof db.errata !== "object") db.errata = {};
  if (!Array.isArray(db.records)) db.records = [];
  if (!Array.isArray(db.archives)) db.archives = [];

  const { recordId, floor, sourceId, oldRecord } = resolveTarget(db, target, newRecord);
  const key = getErrataKey({ recordId, floor });
  const prevErr = db.errata[key];
  const prior = oldRecord && oldRecord !== newRecord ? floorScope(oldRecord).scopeKey : undefined;
  const oldText = String(oldRecord?.text ?? oldRecord?.summary ?? "").trim();
  const correctedSummary = String(
    newRecord?.text ?? newRecord?.summary ?? (typeof newRecord === "string" ? newRecord : ""),
  ).trim();

  if (oldRecord && newRecord && typeof newRecord === "object") {
    if (correctedSummary) oldRecord.text = correctedSummary;
    if (newRecord.epistemic !== undefined) oldRecord.epistemic = { ...oldRecord.epistemic, ...newRecord.epistemic };
    for (const field of ["knownBy", "restricted"]) {
      if (newRecord[field] === undefined) continue;
      oldRecord[field] = newRecord[field];
      if (oldRecord.epistemic && newRecord.epistemic?.[field] === undefined)
        oldRecord.epistemic = { ...oldRecord.epistemic, [field]: newRecord[field] };
    }
    oldRecord.revision = Number(oldRecord.revision ?? 1) + (oldRecord === newRecord ? 0 : 1);
  } else if (newRecord && typeof newRecord === "object" && !oldRecord && newRecord.id) {
    db.records.push(newRecord);
  }

  db.errata[key] = {
    key,
    recordId,
    floor,
    sourceId,
    revision: Number(prevErr?.revision ?? 0) + 1,
    oldClaimDigest: sha256Fallback(oldText).slice(0, 16),
    correctedSummary,
    updatedAt: options.now ?? Date.now(),
  };

  const recordsById = new Map(db.records.filter(Boolean).map((r) => [r.id, r]));
  const affectedMonths = [];
  const affectedYears = [];
  const affectedArchives = [];

  for (const a of db.archives) {
    if (!a || a.valid === false) continue;
    if (!archiveMatchesTarget(a, { recordId, floor }, recordsById)) continue;
    const [updated] = propagateFloorCorrectionToBuckets([a], {
      recordId, floorId: floor, patchText: correctedSummary, now: db.errata[key].updatedAt,
      oldScopeKey: options.oldScopeKey ?? a.scopeKey ?? prior,
      newScopeKey: options.newScopeKey ?? floorScope(oldRecord ?? newRecord).scopeKey,
    });
    Object.assign(a, updated);
    affectedArchives.push(a.scopeKey ?? a.period ?? a.id ?? "");
    if (typeof a.period === "string" && a.period.length === 4) {
      affectedYears.push(a.period);
    } else if (typeof a.period === "string" && /^\d{4}-\d{2}$/.test(a.period)) {
      affectedMonths.push(a.period);
    }
  }

  const delivery = compileDeliveryBundle(db, options);
  return {
    erratum: db.errata[key],
    affectedMonths: [...new Set(affectedMonths)],
    affectedYears: [...new Set(affectedYears)],
    affectedArchives: [...new Set(affectedArchives.filter(Boolean))],
    delivery,
  };
}

/**
 * 人工锁定/受保护归档保护门禁：未经显式确认禁止静默重建覆盖。
 */
export function assertRebuildAllowed(archive, { force = false } = {}) {
  if (!force && isArchiveLocked(archive)) {
    const err = new Error("该总结已人工锁定，请先确认对比后再替换");
    err.code = "MANUAL_LOCK_PROTECTED";
    throw err;
  }
  return true;
}

/**
 * 单月/单年增量重建完成后，仅清理该目标归档的脏标记与已覆盖 errata，不触碰其他月份。
 */
export function clearArchiveDirtyAfterRebuild(db, periodKey, newArchive = null) {
  if (!db || !Array.isArray(db.archives)) return { cleared: false, removedErrataKeys: [] };
  const target = db.archives.find(
    (a) => a && a.valid !== false && (a.scopeKey === periodKey || (!a.scopeKey && a.period === periodKey) || a.id === periodKey),
  );
  if (!target || (blockedArchive(target) && (!newArchive?.text || !Array.isArray(newArchive.sources))))
    return { cleared: false, removedErrataKeys: [] };

  const dirtyFloors = new Set(target.dirtyFloors ?? []);
  const dirtyRecordIds = new Set(target.dirtyRecordIds ?? []);

  if (newArchive && typeof newArchive === "object") {
    if (newArchive.text !== undefined) target.text = newArchive.text;
    if (Array.isArray(newArchive.sources)) target.sources = newArchive.sources;
    if (Array.isArray(newArchive.sourceFloors)) target.sourceFloors = newArchive.sourceFloors;
  }
  target.dirty = false;
  target.dirtyReason = null;
  target.dirtyFloors = [];
  target.dirtyRecordIds = [];
  target.revision = Number(target.revision ?? 0) + 1;

  // 仅当没有其他脏归档仍引用该 erratum 时，才移除对应 errata
  const stillDirtyFloors = new Set();
  const stillDirtyIds = new Set();
  for (const a of db.archives) {
    if (!a || a === target || a.valid === false) continue;
    for (const f of a.dirtyFloors ?? []) stillDirtyFloors.add(f);
    for (const id of a.dirtyRecordIds ?? []) stillDirtyIds.add(id);
  }

  const removedErrataKeys = [];
  if (db.errata && typeof db.errata === "object") {
    for (const [k, err] of Object.entries(db.errata)) {
      const matched =
        (err.recordId && dirtyRecordIds.has(err.recordId)) ||
        (Number.isInteger(err.floor) && dirtyFloors.has(err.floor));
      if (!matched) continue;
      const retainedElsewhere =
        (err.recordId && stillDirtyIds.has(err.recordId)) ||
        (Number.isInteger(err.floor) && stillDirtyFloors.has(err.floor));
      if (!retainedElsewhere) {
        delete db.errata[k];
        removedErrataKeys.push(k);
      }
    }
  }

  return { cleared: true, removedErrataKeys };
}
