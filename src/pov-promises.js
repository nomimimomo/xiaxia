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
  { action, resolvedFloor, chatFloors = [], now = Date.now() } = {},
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
  const floorSummary = list.find(
    (s) => s && (s.floor === resolvedFloor || s.index === resolvedFloor),
  );
  const floorOccurred =
    floorSummary?.occurredDate ?? floorSummary?.epistemic?.occurredDate ?? null;
  entry.resolution = {
    status,
    resolvedFloor,
    resolvedFloorFp: floorSummary?.floorFingerprint ?? floorSummary?.fp ?? null,
    ...(floorOccurred ? { resolvedDate: floorOccurred } : {}),
    at: now,
  };
  return { changed: true };
}
