export const MAX_UNDO_STEPS = 5;
export const MAX_UNDO_PATCH_BYTES = 64 * 1024; // 单步补丁硬上限 64KB

export function revertAliasMerge(entityRegistry, patch) {
  const next = structuredClone(entityRegistry);
  const items = Array.isArray(next) ? next : next.items;
  const before = new Map(structuredClone(patch.previousItems).map(e => [e.id, e]));
  for (const [i, item] of items.entries()) {
    if (before.has(item.id)) items[i] = before.get(item.id);
  }
  if (patch.hadMap) next.aliasMap = structuredClone(patch.previousMap);
  else delete next.aliasMap;
  return next;
}

function estimateBytes(patch) {
  try {
    return JSON.stringify(patch ?? {}).length * 2;
  } catch {
    return MAX_UNDO_PATCH_BYTES + 1;
  }
}

function getVersion(journal) {
  return journal?.stateVersion ?? journal?.revision ?? 0;
}

function findCollectionAndKey(journal) {
  if (Array.isArray(journal?.summaries)) return { list: journal.summaries, key: "summaries" };
  if (Array.isArray(journal?.records)) return { list: journal.records, key: "records" };
  return { list: null, key: null };
}

function findPeriodsList(journal) {
  if (Array.isArray(journal?.periods)) return journal.periods;
  if (Array.isArray(journal?.archives)) return journal.archives;
  return null;
}

/**
 * 有界 5 步纯内存统一撤销栈（逆操作补丁，严禁写入 chat_metadata）。
 */
export class BoundedUndoStack {
  constructor(maxSteps = MAX_UNDO_STEPS) {
    this.maxSteps = maxSteps;
    this.frames = [];
  }

  push(frame) {
    const payload = frame && Object.hasOwn(frame, "patch")
      ? frame.patch
      : frame && Object.hasOwn(frame, "previous")
        ? frame.previous
        : frame;
    const approxBytes = Number.isFinite(frame?.approxBytes)
      ? frame.approxBytes
      : estimateBytes(payload);
    if (approxBytes > MAX_UNDO_PATCH_BYTES) {
      return { pushed: false, reason: "PATCH_TOO_LARGE" };
    }
    this.frames.push({ ...frame, approxBytes });
    if (this.frames.length > this.maxSteps) {
      this.frames.shift();
    }
    return { pushed: true, size: this.frames.length };
  }

  clear() {
    this.frames.length = 0;
  }

  /**
   * 乐观锁校验并生成撤销后的新状态；若版本漂移返回 VERSION_DRIFT 且不修改原 journal。
   */
  popAndApplyInverse(journal) {
    const top = this.frames.at(-1);
    if (!top) return { ok: false, reason: "EMPTY" };

    if (getVersion(journal) !== top.afterStateVersion) {
      return { ok: false, reason: "VERSION_DRIFT" };
    }

    const next = structuredClone(journal);
    const { kind, patch = {} } = top;
    const { list, key } = findCollectionAndKey(next);

    if (kind === "alias_merge") {
      const registry = next.entityRegistry;
      const items = Array.isArray(registry) ? registry : registry?.items;
      if (!Array.isArray(items) || !patch.previousItems?.every(e => items.some(i => i.id === e.id)))
        return { ok: false, reason: "VERSION_DRIFT" };
      next.entityRegistry = revertAliasMerge(registry, patch);
    } else if (kind === "promise_resolve" && list) {
      const target = list.find((s) => s.id === patch.entryId);
      if (target) {
        if ("prevFactKind" in patch) target.factKind = patch.prevFactKind;
        if ("prevOccurredDate" in patch) target.occurredDate = patch.prevOccurredDate;
        if (patch.prevResolution) target.resolution = structuredClone(patch.prevResolution);
        else delete target.resolution;
        if (patch.prevEpistemic) target.epistemic = structuredClone(patch.prevEpistemic);
      }
    } else if (kind === "floor_correction" && list) {
      const target = list.find((s) => s.id === patch.entryId);
      if (target && patch.prevFields) {
        Object.assign(target, structuredClone(patch.prevFields));
      }
      const periods = findPeriodsList(next);
      if (periods && patch.prevDirtyPeriods) {
        for (const [periodId, prevDirty] of Object.entries(patch.prevDirtyPeriods)) {
          const p = periods.find((x) => x.id === periodId || x.period === periodId);
          if (p) {
            if ("dirty" in p || typeof prevDirty === "boolean") p.dirty = prevDirty;
            else p.dirtyFloors = structuredClone(prevDirty);
          }
        }
      }
    } else if (kind === "import_commit" && list && key) {
      const addedSet = new Set(patch.addedSummaryIds ?? []);
      next[key] = list.filter((s) => !addedSet.has(s.id));
      for (const prevEntry of patch.replacedSummaries ?? []) {
        const idx = next[key].findIndex((s) => s.id === prevEntry.id);
        if (idx !== -1) next[key][idx] = structuredClone(prevEntry);
        else next[key].push(structuredClone(prevEntry));
      }
      const addedLegacy = new Set(patch.addedLegacyIds ?? []);
      if (addedLegacy.size && Array.isArray(next.legacyHistory)) {
        next.legacyHistory = next.legacyHistory.filter((h) => !addedLegacy.has(h.id));
      }
    }

    this.frames.pop();
    return { ok: true, kind, nextJournal: next };
  }
}
