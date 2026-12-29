import { isSkippedTarget, transitionQueueState } from "./batch-resilience.js";
import { resumeAutomatic } from "./automatic.js";
import { KEY, DEFAULT_BRANCH_ID, activeBranchId, findTurnRecord, makeCompositeKey, clone, upsert } from "./model.js";
import { canonicalJson } from "./host-bridge.js";
import { baselineOf } from "./journal-save.js";
import { buildTaskSrc, isTargetDone, markTargetDone, resolveTurnForTarget } from "./task-prompt.js";

const retrySelections = new WeakMap();

function canRestoreMeta(c, metaRef, prevEntry, error, pendingCommit) {
  const liveMeta = c?.chatMetadata;
  if (!metaRef || !liveMeta || liveMeta !== metaRef) return false;
  const current = liveMeta[KEY];
  if (current === prevEntry) return true;
  const written = error?.commitSnapshot ?? pendingCommit?.snapshot;
  return Boolean(
    written &&
      current !== undefined &&
      canonicalJson(current) === canonicalJson(written),
  );
}

function hasRecordConflict(remote, rec, branchId) {
  const recBranch = rec.branchId ?? branchId ?? DEFAULT_BRANCH_ID;
  const recVersion = rec.contentVersion ?? rec.hash ?? "";
  const recKey =
    rec.compositeKey ?? makeCompositeKey(rec.sourceId, recVersion, recBranch);
  const recSources = new Set(
    Array.isArray(rec.sourceIds) && rec.sourceIds.length
      ? rec.sourceIds
      : [rec.sourceId],
  );
  const excluded = new Set(remote?.settings?.excludedSourceIds ?? []);
  for (const sid of recSources) {
    if (excluded.has(sid)) return true;
  }
  const tombstoned = (remote?.tombstones ?? []).some(
    (t) =>
      (!t.branchId || t.branchId === recBranch) &&
      recSources.has(t.sourceId) &&
      (!t.hash || t.hash === recVersion || t.hash === rec.primaryHash),
  );
  if (tombstoned) return true;

  for (const existing of remote?.records ?? []) {
    if (existing.imported || existing.retired || existing.valid === false) continue;
    if ((existing.branchId ?? DEFAULT_BRANCH_ID) !== recBranch) continue;
    const existingVersion = existing.contentVersion ?? existing.hash ?? "";
    const existingKey =
      existing.compositeKey ??
      makeCompositeKey(existing.sourceId, existingVersion, recBranch);
    const existingSources =
      Array.isArray(existing.sourceIds) && existing.sourceIds.length
        ? existing.sourceIds
        : [existing.sourceId];
    const overlaps =
      existing.id === rec.id ||
      existingKey === recKey ||
      existing.sourceId === rec.sourceId ||
      existingSources.some((sid) => recSources.has(sid));
    if (overlaps) return true;
  }
  return false;
}

function isDeltaAlreadyApplied(remote, entry) {
  const delta = entry?.delta;
  if (!remote || !delta) return false;
  if (
    remote.owner !== entry.owner ||
    remote.bookId !== entry.bookId ||
    activeBranchId(remote) !== entry.branch
  ) {
    return false;
  }
  const remoteTask = (remote.tasks ?? []).find((t) => t.id === entry.id);
  if (!remoteTask || remoteTask.status !== delta.task?.status) return false;
  if (!delta.records.length) return true;
  return delta.records.every((rec) =>
    (remote.records ?? []).some(
      (r) =>
        r.id === rec.id &&
        (r.compositeKey ?? "") === (rec.compositeKey ?? "") &&
        r.text === rec.text,
    ),
  );
}

function mergeTaskDelta(remote, entry) {
  const merged = clone(remote);
  merged.records ??= [];
  for (const rec of entry.delta.records) {
    merged.records.push(clone(rec));
  }
  merged.tasks ??= [];
  if (entry.delta.task) {
    const idx = merged.tasks.findIndex((t) => t.id === entry.delta.task.id);
    const taskCopy = clone(entry.delta.task);
    if (idx >= 0) merged.tasks[idx] = taskCopy;
    else merged.tasks.push(taskCopy);
  }
  if (entry.delta.autoAttempt) {
    merged.settings ??= {};
    merged.settings.autoAttempts ??= {};
    merged.settings.autoAttempts[entry.delta.autoAttempt.key] = clone(
      entry.delta.autoAttempt.value,
    );
  }
  pruneTasks(merged);
  return merged;
}

const pendingTaskSaves = new WeakMap();

function taskSaveMap(j, create = false) {
  if (!j || typeof j !== "object") return null;
  let map = pendingTaskSaves.get(j);
  if (map) {
    if (j.stopped && j.pendingBatch === null) {
      map.clear();
    } else {
      for (const [id, entry] of map) {
        const taskInDb = j.db?.tasks?.find((t) => t.id === id);
        const committed =
          j.pendingBatch === null &&
          j.lastSave?.verified === true &&
          Boolean(taskInDb && taskInDb.status !== "interrupted");
        if (entry.epoch !== j.epoch || entry.owner !== j.owner || committed) {
          map.delete(id);
        }
      }
    }
  }
  if (!map && create) {
    map = new Map();
    pendingTaskSaves.set(j, map);
  }
  return map ?? null;
}

export function getPendingTaskSave(j, taskId = null) {
  const map = taskSaveMap(j, false);
  if (!map || !map.size) return null;
  if (taskId != null) return map.get(taskId) ?? null;
  if (j.pendingBatch?.id && map.has(j.pendingBatch.id)) {
    return map.get(j.pendingBatch.id);
  }
  return [...map.values()].at(-1) ?? null;
}

export function clearPendingTaskSaves(j, taskId = null) {
  const map = pendingTaskSaves.get(j);
  if (!map) return;
  if (taskId != null) map.delete(taskId);
  else map.clear();
}

export async function retryTaskSave(j, taskId = null) {
  const entry = getPendingTaskSave(j, taskId);
  if (!entry) return null;
  j.assertEnabled?.();
  j.assertWritable?.();
  j.assertNotBusy?.();
  const token = j.beginRunToken ? j.beginRunToken() : ++j.runToken;
  j.busy = true;
  const guard = (allowCommitted = false) => {
    j.assertEnabled?.();
    j.assertWritable?.();
    if (
      (!allowCommitted && getPendingTaskSave(j, entry.id) !== entry) ||
      token !== j.runToken ||
      j.epoch !== entry.epoch ||
      j.owner !== entry.owner ||
      activeBranchId(j.db) !== entry.branch
    ) {
      throw Error("已取消补存或存档已切换");
    }
  };
  try {
    guard();
    const remote = await j.readServer();
    guard();
    const targetByKey = new Map(
      (entry.delta?.targets ?? []).map((t) => [t.compositeKey, t]),
    );
    for (const key of entry.keys) {
      const turn = await j._readSingleTurn(key);
      guard();
      const target = targetByKey.get(key);
      if (
        target &&
        (turn.primary.id !== target.sourceId ||
          turn.contentVersion !== target.contentVersion ||
          activeBranchId(j.db) !== target.branchId)
      ) {
        throw Error("目标回合版本或分支已变化，已保留草稿");
      }
    }
    const exactVerified = canonicalJson(remote) === canonicalJson(entry.snapshot);
    const deltaVerified = !exactVerified && isDeltaAlreadyApplied(remote, entry);
    const verified = exactVerified || deltaVerified;
    const sameBaseline = !verified && canonicalJson(remote) === entry.baseline;
    const remoteAdvanced =
      !verified &&
      !sameBaseline &&
      Boolean(
        remote &&
          typeof remote === "object" &&
          Number.isSafeInteger(remote.revision) &&
          remote.revision > (entry.baseRevision ?? 0),
      );

    let nextDb = null;
    let nextBaseline = null;
    if (verified) {
      nextDb = clone(remote);
    } else if (sameBaseline) {
      if (canonicalJson(j.db) !== entry.local) {
        throw Error("本地记录已变化，请先核对");
      }
      nextDb = clone(entry.snapshot);
    } else if (remoteAdvanced && entry.delta) {
      if (
        remote.owner !== entry.owner ||
        remote.bookId !== entry.bookId ||
        activeBranchId(remote) !== entry.branch
      ) {
        throw Error("服务端记录归属或分支已变化，已保留草稿，请先核对");
      }
      for (const rec of entry.delta.records) {
        if (hasRecordConflict(remote, rec, entry.branch)) {
          throw Error("服务端该回合已存在冲突记录，已保留草稿，请先核对");
        }
      }
      nextDb = mergeTaskDelta(remote, entry);
      nextBaseline = baselineOf(remote);
    } else {
      throw Error("服务端记录已变化，请先核对");
    }

    const before = j.db;
    const beforeBaseline = j.verifiedBaseline;
    const c = j.context();
    const metaRef = c?.chatMetadata;
    const prevMetaEntry = metaRef?.[KEY];
    const prevMetaClone =
      prevMetaEntry === undefined ? undefined : clone(prevMetaEntry);
    j.db = nextDb;
    if (nextBaseline) j.verifiedBaseline = nextBaseline;

    if (verified) {
      if (j.context()?.chatMetadata === metaRef && metaRef) {
        metaRef[KEY] = clone(remote);
      }
      j.saved = true;
      j.lastSave = { verified: true, at: Date.now(), revision: remote.revision };
      j.verifiedBaseline = baselineOf(remote);
      j.pendingCommit = null;
    } else {
      try {
        await j.save();
        guard(true);
      } catch (error) {
        if (getPendingTaskSave(j, entry.id) === entry && token === j.runToken) {
          entry.snapshot = clone(
            error?.commitSnapshot ?? j.pendingCommit?.snapshot ?? entry.snapshot,
          );
          j.db = before;
          j.verifiedBaseline = beforeBaseline;
          if (canRestoreMeta(j.context(), metaRef, prevMetaEntry, error, j.pendingCommit)) {
            if (metaRef[KEY] !== prevMetaEntry) {
              if (prevMetaClone === undefined) delete metaRef[KEY];
              else metaRef[KEY] = prevMetaClone;
            }
          }
        }
        throw error;
      }
    }
    clearPendingTaskSaves(j, entry.id);
    if (j.pendingBatch?.id === entry.id) j.pendingBatch = null;
    if (
      !j.isPluginDisabled?.() &&
      !j.isReadOnly?.() &&
      j.epoch === entry.epoch &&
      j.owner === entry.owner &&
      j.identity?.() === entry.owner &&
      token === j.runToken
    ) {
      await j.inject?.();
    }
    if (j.epoch === entry.epoch && j.owner === entry.owner && token === j.runToken) {
      j.setTaskState?.({
        running: false,
        phase: "",
        outcome: "success",
        message: "本批摘要已核验，未重新请求模型。",
      });
    }
    return { status: "verified" };
  } finally {
    if (token === j.runToken && j.epoch === entry.epoch) j.busy = false;
  }
}

export function pruneTasks(db) {
  const limit = Number.isSafeInteger(db.settings?.taskRetention) && db.settings.taskRetention >= 0 ? db.settings.taskRetention : 20;
  const completed = (db.tasks ?? []).filter((t) => t.status === "done")
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  const keep = new Set(completed.slice(0, limit).map((t) => t.id));
  for (const snapshot of db.exportSnapshots ?? []) if (snapshot.status !== "done" && snapshot.taskId) keep.add(snapshot.taskId);
  db.tasks = (db.tasks ?? []).filter((t) => t.status !== "done" || keep.has(t.id));
}

export function isolationFloors(j, task, item) {
  if (item.floorIds?.length) return item.floorIds;
  // v2.7 stored target source IDs but no explicit floor list.
  const ids = new Set(task.targets.filter(t => item.keys.includes(t.compositeKey))
    .flatMap(t => t.sourceIds ?? [t.id]));
  return j.src.filter(s => ids.has(s.id) && s.index >= item.floorRange[0] &&
    s.index <= item.floorRange[1]).map(s => s.index);
}

export function skipQuarantinedBatch(j, task, item, reason = "user_skipped") {
  return resolveIsolation(j, task, item, { type: "SKIP_AND_UNLOCK", reason, at: Date.now() });
}

export function patchQuarantinedFloor(j, task, item, floorIdx, summaryText) {
  return resolveIsolation(j, task, item, { type: "MANUAL_PATCH_FLOOR", floorIdx, summaryText });
}

async function resolveIsolation(j, task, item, action) {
  j.assertEnabled?.();
  await j.refresh();
  await j.change(db => {
    const branchId = activeBranchId(db);
    if (!db.tasks.includes(task) || task.imported || task.owner !== j.owner ||
        task.branchId !== branchId || retrySelections.has(j)) throw Error("任务已变化");
    const targets = task.targets.filter(t => item.keys.includes(t.compositeKey));
    if (!targets.length || targets.length !== item.keys.length) throw Error("目标已变化");
    const patch = action.type === "MANUAL_PATCH_FLOOR";
    const state = { ...task, skippedRanges: db.skippedRanges };
    const next = transitionQueueState(state, { ...action, item,
      floorIds: patch ? isolationFloors(j, task, item) : undefined });
    if (next.error) throw Error(next.error);
    if (patch) {
      const src = buildTaskSrc(j, task.includeExternalHidden, task.excludedExternalFloors,
        task.includedExternalFloors);
      const source = src.find(s => s.index === action.floorIdx);
      const target = targets.find(t => t.sourceIds.includes(source?.id));
      const turn = target && resolveTurnForTarget(db, src, target);
      if (!turn || !turn.sources.includes(source) || source.ambiguous || source.isTrueSystem ||
          turn.startIndex !== target.startIndex || turn.endIndex !== target.endIndex ||
          findTurnRecord(db, turn, branchId) || db.records.some(r => !r.imported && r.valid &&
            r.branchId === branchId && r.sourceId === source.id) ||
          !upsert(db, source, action.summaryText.trim(), {
            branchId, method: "manual", manual: true, protected: true,
          })) throw Error("原文或摘要已变化");
    } else db.skippedRanges = next.skippedRanges;
    task.quarantinedDrafts = next.quarantinedDrafts ?? [];
    task.uncertainBatches = next.uncertainBatches ?? [];
    if (next.autoCursor !== undefined) task.autoCursor = next.autoCursor;
    if (next.resolved) {
      if (patch) for (const target of targets) markTargetDone(task, target);
      task.failed = task.failed.filter(f => !item.keys.includes(f.compositeKey));
      if (task.targets.every(t => isTargetDone(task, t) || isSkippedTarget(db, branchId, t))) {
        task.status = "done";
        task.paused = false;
      }
    }
  }, action.type === "SKIP_AND_UNLOCK" ? "跳过摘要" : "补录摘要");
  void resumeAutomatic(j).catch(() => {});
}

export async function adoptReviewedBatch(j, task, item) {
  j.assertEnabled?.();
  await j.refresh();
  return j.change(db => {
    const branchId = activeBranchId(db);
    if (!db.tasks.includes(task) || task.imported || task.owner !== j.owner ||
        task.branchId !== branchId || !task.quarantinedDrafts.includes(item) ||
        !item.review?.length || item.review.length !== item.keys.length) throw Error("草稿已变化");
    for (const output of item.review) {
      const target = task.targets.find(t => item.keys.includes(t.compositeKey) &&
        (t.sourceId ?? t.id) === output.id);
      const turn = target && resolveTurnForTarget(db, j.src, target);
      if (!turn || !output.text?.trim() || findTurnRecord(db, turn, branchId) ||
          !upsert(db, turn, output.text, { branchId, method: "manual", manual: true }))
        throw Error("原文或摘要已变化");
      markTargetDone(task, target);
      task.failed = task.failed.filter(f => f.id !== output.id);
    }
    task.quarantinedDrafts = task.quarantinedDrafts.filter(x => x !== item);
    if (task.done.length === task.targets.length) task.status = "done";
  }, "采用摘要");
}

function captureFailedSave(j, error, {
  task, initialDoneCount, metaRef, prevMetaEntry, prevMetaClone, beforeTask,
  createdRecordIds, epoch, owner, branchId, start, end, processedKeys, beforeMeta, baseline, targetByKey, expectedKey
}) {
  if (task.done.length > initialDoneCount) {
    if (error && typeof error === "object" && Object.isExtensible(error)) {
      error.pendingSave = true;
    }
    const commitSnapshot = error?.commitSnapshot ?? j.pendingCommit?.snapshot;
    const snapshot = clone(commitSnapshot ?? j.db);
    j.db = beforeTask;
    const previous = beforeTask.tasks.find((t) => t.id === task.id);
    if (previous) previous.status = "interrupted";
    pruneTasks(beforeTask);
    if (canRestoreMeta(j.context(), metaRef, prevMetaEntry, error, j.pendingCommit)) {
      if (metaRef[KEY] !== prevMetaEntry) {
        if (prevMetaClone === undefined) {
          delete metaRef[KEY];
        } else {
          metaRef[KEY] = prevMetaClone;
        }
      }
    }
    const deltaRecords = (snapshot.records ?? [])
      .filter((r) => createdRecordIds.has(r.id))
      .map((r) => clone(r));
    const deltaTask = clone(
      snapshot.tasks?.find((t) => t.id === task.id) ?? task,
    );
    const entry = {
      epoch,
      owner,
      bookId: snapshot.bookId ?? j.db.bookId,
      branch: branchId,
      branchId,
      start,
      end,
      id: task.id,
      keys: [...processedKeys],
      baseRevision: beforeMeta?.revision ?? 0,
      baseline,
      snapshot,
      local: canonicalJson(beforeTask),
      delta: {
        records: deltaRecords,
        task: deltaTask,
        targets: [...processedKeys].map((k) => {
          const t = targetByKey.get(k);
          return {
            compositeKey: k,
            sourceId: t?.sourceId ?? t?.id ?? k.split("::")[0],
            contentVersion: t?.contentVersion ?? t?.hash ?? "",
            branchId,
          };
        }),
        autoAttempt:
          expectedKey && snapshot.settings?.autoAttempts?.[expectedKey]
            ? {
                key: expectedKey,
                value: clone(snapshot.settings.autoAttempts[expectedKey]),
              }
            : null,
      },
    };
    taskSaveMap(j, true).set(task.id, entry);
    j.pendingBatch = entry;
  }
}

export { retrySelections, taskSaveMap, captureFailedSave };
