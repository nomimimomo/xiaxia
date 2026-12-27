import { sha256Fallback } from "./crypto.js";

export const PROMISE_ACTIONS_BY_KIND = Object.freeze({
  promise: Object.freeze([
    Object.freeze({ action: "fulfilled", label: "已履行", needsFloor: true }),
    Object.freeze({ action: "unfulfilled", label: "未履行", needsFloor: false }),
    Object.freeze({ action: "cancelled", label: "取消", needsFloor: false }),
  ]),
  plan: Object.freeze([
    Object.freeze({ action: "completed", label: "已完成", needsFloor: true }),
    Object.freeze({ action: "changed", label: "变更", needsFloor: false }),
    Object.freeze({ action: "cancelled", label: "取消", needsFloor: false }),
  ]),
  wish: Object.freeze([
    Object.freeze({ action: "realized", label: "已实现", needsFloor: true }),
    Object.freeze({ action: "abandoned", label: "放弃", needsFloor: false }),
  ]),
  rumor: Object.freeze([
    Object.freeze({ action: "confirmed", label: "已证实", needsFloor: true }),
    Object.freeze({ action: "debunked", label: "已证伪", needsFloor: true }),
  ]),
  prediction: Object.freeze([
    Object.freeze({ action: "fulfilled", label: "已应验", needsFloor: true }),
    Object.freeze({ action: "unfulfilled", label: "未应验", needsFloor: false }),
  ]),
});

const NEEDS_FLOOR_ACTIONS = new Set([
  "fulfill",
  "fulfilled",
  "completed",
  "realized",
  "confirmed",
  "debunked",
]);

const STATUS_MAP = Object.freeze({
  fulfill: "fulfilled",
  fulfilled: "fulfilled",
  unfulfilled: "unfulfilled",
  completed: "completed",
  changed: "changed",
  realized: "realized",
  abandoned: "abandoned",
  confirmed: "confirmed",
  debunked: "debunked",
  void: "voided",
  voided: "voided",
  cancelled: "cancelled",
});

const ALLOWED_ACTIONS_BY_KIND = Object.freeze({
  promise: new Set(["fulfilled", "fulfill", "unfulfilled", "cancelled", "void", "voided"]),
  plan: new Set(["completed", "changed", "cancelled", "void", "voided"]),
  wish: new Set(["realized", "abandoned", "void", "voided"]),
  rumor: new Set(["confirmed", "debunked"]),
  prediction: new Set(["fulfilled", "fulfill", "unfulfilled"]),
});

function entryStartFloor(entry) {
  if (Array.isArray(entry?.floorRange) && Number.isInteger(entry.floorRange[0])) return entry.floorRange[0];
  if (Number.isInteger(entry?.index)) return entry.index;
  if (Number.isInteger(entry?.floor)) return entry.floor;
  return null;
}

function isInvalidEvidenceMsg(msg, srcItem) {
  if (!msg) return true;
  if (!String(msg.mes ?? "").trim()) return true;
  if (msg.is_system === true && !msg.is_user && !msg.extra?.storyJournalHidden) return true;
  if (srcItem?.isTrueSystem || srcItem?.manualSummary) return true;
  return false;
}

function coversFloor(s, floor) {
  if (s.floor === floor || s.index === floor) return true;
  if (Array.isArray(s.floorRange) && s.floorRange.length >= 2) {
    return floor >= s.floorRange[0] && floor <= s.floorRange[1];
  }
  return false;
}

function getFloorFingerprint(msg, srcItem, floorSummary) {
  if (srcItem?.hash) return String(srcItem.hash);
  if (floorSummary?.floorFingerprint) return String(floorSummary.floorFingerprint);
  if (floorSummary?.fp) return String(floorSummary.fp);
  return sha256Fallback(String(msg?.mes ?? "")).slice(0, 16);
}

function norm(value) {
  return String(value ?? "").trim().toLowerCase();
}

function getRegistryItems(entityRegistry) {
  if (!entityRegistry) return [];
  if (Array.isArray(entityRegistry.items)) return entityRegistry.items;
  if (Array.isArray(entityRegistry)) return entityRegistry;
  return [];
}

export function getPromiseFactKind(entry) {
  return entry?.factKind ?? entry?.epistemic?.factKind ?? null;
}

/**
 * 人物视角归类：严格区分「已知」「旧版未标」「视角不可见」三态。
 */
export function classifyEntryForPov(entry, entityId, entityRegistry) {
  if (!entityId) return "known";
  const ep = entry?.epistemic;
  if (!ep || ep.legacyUnverifiedEpistemic === true) {
    return "legacy_unverified";
  }

  const target = getRegistryItems(entityRegistry).find((e) => e?.id === entityId);
  const matchKeys = new Set(
    [entityId, target?.name, ...(target?.aliases ?? [])]
      .filter(Boolean)
      .map(norm),
  );

  const pool = [...(ep.participants ?? []), ...(ep.knownBy ?? [])];
  const isKnown = pool.some((ref) => matchKeys.has(norm(ref)));
  return isKnown ? "known" : "hidden_from_pov";
}

/**
 * 过滤视图纯函数：零变异、零 API。
 */
export function filterSummariesForView(
  summaries,
  filterState = {},
  entityRegistry = null,
  activeBranchFp = null,
) {
  const list = Array.isArray(summaries) ? summaries : [];
  const active = list.filter((s) => {
    if (!s) return false;
    if (!activeBranchFp || !s.branchFp) return true;
    return s.branchFp === activeBranchFp;
  });

  const tab = filterState?.tab ?? "all";
  if (tab === "open_promises") {
    return {
      items: active.filter((s) => {
        const kind = getPromiseFactKind(s);
        return Boolean(kind && kind !== "fact" && !s.resolution?.status);
      }),
      legacyUnverifiedCount: 0,
    };
  }

  if (tab === "pov" && filterState?.entityId) {
    const known = [];
    const legacy = [];
    for (const s of active) {
      const cls = classifyEntryForPov(s, filterState.entityId, entityRegistry);
      if (cls === "known") known.push(s);
      else if (cls === "legacy_unverified") legacy.push(s);
    }
    return {
      items: filterState.showLegacyUnverified ? [...known, ...legacy] : known,
      legacyUnverifiedCount: legacy.length,
    };
  }

  return { items: active, legacyUnverifiedCount: 0 };
}

/**
 * 手动跟进 / 撤销待跟进条目：
 * - 永久保留原始 factKind（承诺/计划/愿望/传闻/预言），绝不篡改为 fact；
 * - 需要依据楼层的动作必须校验合法 resolvedFloor，绝不盲绑无关尾楼；
 * - 支持 action: "reopen" 撤销并重新选择依据楼层；
 * - 仅在依据楼层自身已有可靠 occurredDate 时记录 resolvedDate，绝不编造日期，0 API。
 */
export function applyPromiseResolution(
  dbOrJournal,
  entryId,
  { action, resolvedFloor, chatFloors = [], src = null, activeBranchId = null, now = Date.now() } = {},
) {
  const store = dbOrJournal?.db ?? dbOrJournal;
  const list = Array.isArray(store?.summaries)
    ? store.summaries
    : Array.isArray(store?.records)
      ? store.records
      : [];
  const entry = list.find((s) => s?.id === entryId);
  const currentKind = getPromiseFactKind(entry);
  if (!entry || !currentKind || currentKind === "fact") {
    return { changed: false };
  }

  if (action === "reopen") {
    if (!entry.resolution) return { changed: false };
    delete entry.resolution;
    return { changed: true };
  }

  const allowed = ALLOWED_ACTIONS_BY_KIND[currentKind];
  if (!allowed || !allowed.has(action)) {
    return { changed: false, error: "INVALID_ACTION_FOR_KIND" };
  }

  const status = STATUS_MAP[action];
  if (!status) return { changed: false };

  if (!NEEDS_FLOOR_ACTIONS.has(action)) {
    entry.resolution = { status, at: now };
    return { changed: true };
  }

  if (
    !Number.isInteger(resolvedFloor) ||
    resolvedFloor < 0 ||
    resolvedFloor >= chatFloors.length
  ) {
    return { changed: false, error: "INVALID_FLOOR" };
  }
  const msg = chatFloors[resolvedFloor];
  const srcItem = Array.isArray(src) ? src.find((x) => x?.index === resolvedFloor) ?? src[resolvedFloor] : null;
  if (isInvalidEvidenceMsg(msg, srcItem)) {
    return { changed: false, error: "INVALID_EVIDENCE_FLOOR" };
  }
  const entryFloor = entryStartFloor(entry);
  if (entryFloor !== null && resolvedFloor < entryFloor) {
    return { changed: false, error: "EVIDENCE_BEFORE_PROMISE" };
  }
  const floorSummary = list.find(
    (s) =>
      s &&
      s.valid !== false &&
      !s.retired &&
      !s.imported &&
      (activeBranchId == null || (s.branchId ?? "main") === activeBranchId) &&
      coversFloor(s, resolvedFloor),
  );
  const dateInvalid = Boolean(floorSummary?.date?.conflict || floorSummary?.date?.anchorInvalid);
  const floorOccurred = !dateInvalid
    ? (floorSummary?.occurredDate ?? floorSummary?.epistemic?.occurredDate ?? null)
    : null;
  const resolvedSourceId = srcItem?.id ?? msg?.extra?.storyJournalId ?? floorSummary?.sourceId ?? null;
  const resolvedFloorFp = getFloorFingerprint(msg, srcItem, floorSummary);
  entry.resolution = {
    status,
    resolvedFloor,
    ...(resolvedSourceId ? { resolvedSourceId } : {}),
    resolvedFloorFp,
    ...(floorOccurred ? { resolvedDate: floorOccurred } : {}),
    at: now,
  };
  return { changed: true };
}

/**
 * 只读核验已跟进条目的依据楼层是否仍然有效（越界删除、变空/系统楼、内容指纹变更）。
 * 不触碰 chat[].mes，不触发保存。
 */
export function verifyPromiseEvidence(db, chatFloors = [], src = null, activeBranchId = null) {
  const list = Array.isArray(db?.summaries)
    ? db.summaries
    : Array.isArray(db?.records)
      ? db.records
      : [];
  const invalidIds = [];
  for (const entry of list) {
    if (!entry?.resolution || !Number.isInteger(entry.resolution.resolvedFloor)) continue;
    if (activeBranchId != null && (entry.branchId ?? "main") !== activeBranchId) continue;
    const floor = entry.resolution.resolvedFloor;
    let reason = null;
    if (!Array.isArray(chatFloors) || floor < 0 || floor >= chatFloors.length) {
      reason = "floor_deleted";
    } else {
      const msg = chatFloors[floor];
      const srcItem = Array.isArray(src) ? src.find((x) => x?.index === floor) ?? src[floor] : null;
      if (isInvalidEvidenceMsg(msg, srcItem)) {
        reason = "floor_invalid";
      } else if (entry.resolution.resolvedFloorFp) {
        const expected = String(entry.resolution.resolvedFloorFp);
        const mesFp = sha256Fallback(String(msg?.mes ?? "")).slice(0, 16);
        const floorSummary = list.find(
          (s) =>
            s &&
            s.valid !== false &&
            !s.retired &&
            !s.imported &&
            (activeBranchId == null || (s.branchId ?? "main") === activeBranchId) &&
            coversFloor(s, floor),
        );
        const candidates = new Set([
          mesFp,
          srcItem?.hash ? String(srcItem.hash) : "",
          floorSummary?.floorFingerprint ? String(floorSummary.floorFingerprint) : "",
          floorSummary?.fp ? String(floorSummary.fp) : "",
        ].filter(Boolean));
        if (!candidates.has(expected)) reason = "content_changed";
      }
    }
    if (reason) {
      entry.resolution.evidenceInvalid = true;
      entry.resolution.evidenceReason = reason;
      invalidIds.push(entry.id);
    } else if (entry.resolution.evidenceInvalid || entry.resolution.evidenceReason) {
      delete entry.resolution.evidenceInvalid;
      delete entry.resolution.evidenceReason;
    }
  }
  return invalidIds;
}
