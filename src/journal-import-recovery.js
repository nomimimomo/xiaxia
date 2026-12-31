import { planKey } from "./auto-context.js";
import { detectStoryDate } from "./new-date.js";
import { singleTurn, clearPendingTaskSaves } from "./tasks.js";
import { recordUndo, restoreUndo } from "./recovery.js";
import { canonicalJson } from "./host-bridge.js";
import * as M from "./model.js";
import { baselineOf } from "./journal-save.js";
import { applyPromiseResolution } from "./pov-promises.js";
import { floorScope } from "./epistemic-partition.js";
import { bumpDerivedCacheEpoch } from "./derived-cache.js";

const ARCHIVE_CORRECTION_FIELDS = [
  "dirty",
  "dirtyReason",
  "dirtyFloors",
  "dirtyRecordIds",
  "sources",
  "sourceFloors",
  "errata",
];

// Capture only changed fields. Truncate append-only lists by length so even
// large imports and duplicate legacy ids can be undone without storing payloads.
function memoryPatch(before, after, kind, entryId) {
  const patch = { entryId, changes: [], prevDirtyPeriods: {} };
  function diff(old, next, path) {
    if (Object.is(old, next)) return;
    if (Array.isArray(old) && Array.isArray(next) && old.length <= next.length) {
      if (old.length !== next.length) patch.changes.push([[...path, "length"], old.length]);
      old.forEach((item, i) => diff(item, next[i], [...path, i]));
    } else if (old && next && typeof old === "object" && typeof next === "object"
        && !Array.isArray(old) && !Array.isArray(next)) {
      for (const key of new Set([...Object.keys(old), ...Object.keys(next)])) {
        if (!Object.hasOwn(old, key)) patch.changes.push([[...path, key]]);
        else if (!Object.hasOwn(next, key)) patch.changes.push([[...path, key], old[key]]);
        else diff(old[key], next[key], [...path, key]);
      }
    } else patch.changes.push([path, old]);
  }
  const list = Array.isArray(before.summaries) ? "summaries" : "records";
  if (kind === "import_commit") {
    for (const key of [list, "legacyHistory", "checksum", "entityRegistry", "secrets"]) {
      if (!Object.hasOwn(before, key) && Object.hasOwn(after, key)) patch.changes.push([[key]]);
      else diff(before[key], after[key], [key]);
    }
  } else {
    const key = kind === "floor_correction" ? "records" : list;
    const i = before[key].findIndex(x => x.id === entryId);
    diff(before[key][i], after[key][i], [key, i]);
    if (kind === "floor_correction") {
      for (const task of before.tasks) {
        const current = after.tasks.find(t => t.id === task.id);
        task.drafts?.forEach((draft, index) => {
          if (draft.recordId === entryId && draft.accepted !== current?.drafts?.[index]?.accepted)
            patch.draft = { taskId: task.id, index, ...("accepted" in draft ? { accepted: draft.accepted } : {}) };
        });
      }
      for (const field of ["errata", "entityRegistry"]) {
        if (!Object.hasOwn(before, field) && Object.hasOwn(after, field)) patch.changes.push([[field]]);
        else diff(before[field], after[field], [field]);
      }
      before.archives.forEach((a, index) => {
        const b = after.archives[index];
        if (!b) return;
        const changed = ARCHIVE_CORRECTION_FIELDS.filter(
          (k) => JSON.stringify(a[k]) !== JSON.stringify(b[k]),
        );
        if (changed.length) {
          patch.prevDirtyPeriods[index] = {
            _keys: changed,
            ...Object.fromEntries(
              changed.filter((k) => Object.hasOwn(a, k)).map((k) => [k, a[k]]),
            ),
          };
        }
      });
    }
  }
  return patch;
}

function restoreMemoryPatch(db, patch) {
  for (const [path, ...previous] of patch.changes) {
    const target = path.slice(0,-1).reduce((obj, key) => obj[key], db);
    const key = path.at(-1);
    if (!previous.length) delete target[key];
    else if (key === "length" && Array.isArray(target)) target.length = previous[0];
    else Object.defineProperty(target, key, {
      value: structuredClone(previous[0]), writable: true, enumerable: true, configurable: true,
    });
  }
  if (patch.draft) {
    const { taskId, index } = patch.draft;
    const draft = db.tasks.find(t => t.id === taskId)?.drafts?.[index];
    if (draft?.recordId === patch.entryId) {
      if ("accepted" in patch.draft) draft.accepted = patch.draft.accepted;
      else delete draft.accepted;
    }
  }
  for (const [index, entry] of Object.entries(patch.prevDirtyPeriods)) {
    const archive = db.archives[index];
    if (!archive) continue;
    const keys = Array.isArray(entry?._keys)
      ? entry._keys
      : ["dirty", "dirtyFloors", "dirtyRecordIds"];
    for (const key of keys) delete archive[key];
    for (const key of keys) {
      if (Object.hasOwn(entry, key)) archive[key] = structuredClone(entry[key]);
    }
  }
}

export async function commitV2Import({ loadCold, importLock }, diffPreview, decisionsMap) {
  this.assertWritable();
  const chatKey = this._activeChatLockKey ?? this._currentChatLockKey();
  const epoch = this.epoch;
  const checkChat = () => { if (epoch !== this.epoch) throw Error("导入期间聊天已切换"); };
  const { commitImportAtomic } = await loadCold("recovery");
  checkChat();
  let before, patch, committedDb;
  const runAtomic = async (lock) => {
    checkChat();
    this.assertWritable();
    return commitImportAtomic({
      diffPreview,
      decisionsMap,
      sourceIndex: {
        liveSourceIds: new Set((this.src ?? []).map((s) => s.id)),
        liveHashes: new Map((this.src ?? []).map((s) => [s.id, s.hash])),
      },
      hostIO: {
        acquireLock: async () => ({ acquired: true, token: "journal-tx" }),
        releaseLock: async () => {},
        getJournal: () => { checkChat(); before = this.db; return before; },
        setJournal: (next) => {
          if (this.epoch !== epoch) throw Error("导入期间聊天已切换");
          if (!committedDb) {
            committedDb = next;
            this.syncEntitiesInDb(next, next.records ?? []);
            patch = memoryPatch(before, next, "import_commit");
          }
          this.db = next;
        },
        saveChat: async () => {
          checkChat();
          await this.save(null, { [importLock]: { chatKey, signal: lock?.signal } });
        },
        readBackVerify: async () => { checkChat(); return this.lastSave?.verified === true; },
      },
    });
  };
  const res = this.tabCoord?.withLock && chatKey
    ? await this.tabCoord.withLock(chatKey, runAtomic, {
        generation: this.tabCoord.getChatGeneration?.(chatKey) ?? 0,
      })
    : await runAtomic();
  checkChat();
  if (res?.pauseAutoOps) {
    this.remoteStale = true;
    this.remoteStaleInfo = { source: "rollback_unverified" };
    this.onUpdate?.();
  }
  if (res?.ok && this.db === committedDb && this.epoch === epoch) {
    res.undo = this.pushMemoryFrame("import_commit", before.revision, patch);
  }
  return res;
}

export async function resolvePromise(entryId, resolutionOpts = {}) {
  const memory = { kind: "promise_resolve", entryId };
  let result;
  await this.change(db => {
    result = applyPromiseResolution(db, entryId, {
      chatFloors: this.context().chat,
      src: this.src,
      activeBranchId: M.activeBranchId(db),
      ...resolutionOpts,
    });
    memory.skip = !result.changed;
  }, "跟进承诺", memory);
  return memory.undo ? { ...result, undo: memory.undo } : result;
}

export async function undoLastMemoryOp() {
  this.assertWritable();
  const { epoch } = this;
  const frames = this.undoStack.frames;
  const top = frames.at(-1);
  if (!top) return { ok: false, reason: "EMPTY" };
  if (this.memoryUndoPending || top.afterStateVersion !== this.db.revision ||
      top.stateVersion !== this.db.stateVersion || top.bookId !== this.db.bookId ||
      top.branchId !== M.activeBranchId(this.db))
    return { ok: false, reason: "VERSION_DRIFT" };
  this.memoryUndoPending = true;
  try {
    await this.change(db => restoreMemoryPatch(db, top.patch), "撤销上次记忆操作", {
      committed: () => {
        if (frames.at(-1) !== top) return;
        frames.pop();
        const previous = frames.at(-1);
        if (previous && previous.afterStateVersion === top.beforeRevision)
          previous.afterStateVersion = this.db.revision;
      },
    });
    return { ok: true, kind: top.kind };
  } finally {
    if (epoch === this.epoch) this.memoryUndoPending = false;
  }
}

export async function deleteRecord(recordId) {
  const result = await this.deleteRecords([recordId]);
  if (!result.removed) throw Error("未找到可删除的摘要记录");
}

export async function deleteRecords(ids) {
  this.assertWritable();
  this.assertNotBusy();
  if (!Array.isArray(ids)) throw Error("摘要标识须为数组");
  const selected = new Set(ids);
  const result = { removed: 0, restoredTurns: 0 };
  await this.change((db) => {
    const branchId = M.activeBranchId(db);
    const targets = db.records.filter(
      (r) =>
        selected.has(r.id) &&
        !r.imported &&
        (r.branchId ?? M.DEFAULT_BRANCH_ID) === branchId,
    );
    if (!targets.length) return;
    const removedIds = new Set(targets.map((r) => r.id));
    const removedKeys = new Set(targets.map((r) => r.compositeKey));
    const beforePending = new Set(M.pendingTurns(db, this.src).map((t) => t.id));
    const removeSourceIds = new Set(
      targets.flatMap((target) => target.sourceIds?.length ? target.sourceIds : [target.sourceId]),
    );
    // Only remove plugin-side summary record; NEVER touch SillyTavern chat messages!
    db.records = db.records.filter((r) => !removedIds.has(r.id));
    db.tombstones = (db.tombstones ?? []).filter(
      (t) =>
        !(
          (!t.branchId || t.branchId === branchId) &&
          removeSourceIds.has(t.sourceId)
        ),
    );
    if (db.settings.autoAttempts) {
      for (const key of removedKeys) delete db.settings.autoAttempts[key];
      for (const sid of removeSourceIds) {
        delete db.settings.autoAttempts[sid];
      }
    }
    for (const task of db.tasks ?? []) {
      if ((task.branchId ?? M.DEFAULT_BRANCH_ID) !== branchId) continue;
      task.done = (task.done ?? []).filter((id) => !removeSourceIds.has(id));
      task.doneKeys = (task.doneKeys ?? []).filter((k) => !removedKeys.has(k));
      for (const d of task.details ?? []) {
        if (removedIds.has(d.recordId) || removeSourceIds.has(d.sourceId)) {
          d.status = "deleted";
          d.recordId = "";
        }
      }
      for (const b of task.batches ?? []) {
        const count = (b.targetKeys ?? []).filter((k) => removedKeys.has(k)).length;
        if (count) {
          b.status = "pending";
          b.doneCount = Math.max(0, (b.doneCount ?? count) - count);
        }
      }
    }
    result.removed = targets.length;
    result.restoredTurns = M.pendingTurns(db, this.src).filter((t) => !beforePending.has(t.id)).length;
    this.syncEntitiesInDb(db);
  }, "删除摘要");
  return result;
}

export async function deleteRecordsBySources(sourceIds) {
  if (!Array.isArray(sourceIds)) throw Error("来源标识须为数组");
  const selected = new Set(sourceIds);
  return this.deleteRecords((this.db?.records ?? []).filter((r) => selected.has(r.sourceId) || r.sourceIds?.some((id) => selected.has(id))).map((r) => r.id));
}

export async function deleteTask(id) {
  this.assertWritable();
  await this._changeTasks((db) => {
    const task = db.tasks.find((t) => t.id === id);
    if (!task) throw Error("未找到任务记录");
    if (task.status === "running") throw Error("运行中任务不可删除");
    db.tasks = db.tasks.filter((t) => t.id !== id);
  }, "删除任务记录");
}

export async function clearTasks(options = { scope: "all" }) {
  this.assertWritable();
  const scope = typeof options === "string" ? options : options?.scope;
  if (!["done", "failed", "all"].includes(scope)) throw Error("任务清理范围无效");
  let removed = 0;
  await this._changeTasks((db) => {
    const before = db.tasks.length;
    db.tasks = db.tasks.filter((t) => t.status === "running" ||
      (scope === "done" ? t.status !== "done" : scope === "failed" ? !["failed", "partial", "paused", "stopped", "interrupted"].includes(t.status) : false));
    removed = before - db.tasks.length;
  }, "清理任务记录");
  return { removed };
}

export async function _changeTasks(fn, reason) {
  this.assertWritable();
  const db = this.db, epoch = this.epoch, previous = db.tasks;
  fn(db);
  M.log(db, "操作", reason);
  try {
    await this.save();
  } catch (error) {
    if (epoch === this.epoch && this.db === db) {
      const known = new Set(db.tasks.map((t) => t.id));
      db.tasks.push(...previous.filter((t) => !known.has(t.id)));
    }
    throw error;
  } finally {
    this.onUpdate?.();
  }
}

export async function deleteRecordBySource(sourceId) {
  const branchId = M.activeBranchId(this.db);
  const rec = (this.db?.records ?? []).find(
    (r) =>
      !r.imported &&
      (r.branchId ?? M.DEFAULT_BRANCH_ID) === branchId &&
      r.valid &&
      (r.sourceId === sourceId || (r.sourceIds ?? []).includes(sourceId)),
  );
  if (!rec) throw Error("该回合当前没有已保存的摘要");
  return this.deleteRecord(rec.id);
}

export async function change({ healthOnly, canRestoreMeta }, fn, reason = "编辑", memory = null) {
  this.assertWritable();
  if (this.busy) throw Error("任务正在运行，请先停止并等待当前请求结束");
  const before = M.clone(this.db), epoch = this.epoch;
  const c = this.context(), metaRef = c?.chatMetadata, prevMeta = metaRef?.[M.KEY];
  let committed = false;
  try {
    await fn(this.db);
    if (memory?.skip) return;
    if (epoch !== this.epoch || this.identity() !== this.owner) throw Error("设置保存期间聊天已切换");
    if (memory?.[healthOnly]) {
      // Metadata only. No reconciliation, visibility edits or generation.
      await this.save(null, { [healthOnly]:true });
      if (epoch !== this.epoch) throw Error("设置保存期间聊天已切换");
      committed = true;
      memory.committed();
      bumpDerivedCacheEpoch(this.db, "health");
      this.preview = this.registration = null;
      return;
    }
    M.log(this.db, "操作", reason);
    const patch = memory?.kind && memoryPatch(before, this.db, memory.kind, memory.entryId);
    if (!memory) recordUndo(this.db, before, reason);
    bumpDerivedCacheEpoch(this.db, "change");
    await this.refresh();
    if (epoch !== this.epoch) throw Error("设置保存期间聊天已切换");
    const expanded = this.db.settings.window > before.settings.window;
    if (this.db.settings.window !== before.settings.window) {
      this.preview = this.registration = null;
      this.context().setExtensionPrompt?.(M.KEY,"",1,0);
    }
    const protectedIds = expanded ? new Set(this.windowState().windowTurns.flatMap(t=>t.sourceIds)) : new Set();
    await this.applyVisibility(this.src.filter(x=>protectedIds.has(x.id)),false,true);
    if (epoch !== this.epoch) throw Error("设置保存期间聊天已切换");
    committed = true;
    if (patch) memory.undo = this.pushMemoryFrame(memory.kind, before.revision, patch);
    memory?.committed?.();
    await this.inject();
    if (patch) return memory.undo;
  } catch (e) {
    if (!committed && epoch === this.epoch && this.owner === before.owner && this.identity() === this.owner) {
      this.db = before;
      const live = this.context();
      if (canRestoreMeta(live, metaRef, prevMeta, e, this.pendingCommit)) {
        const restored = M.clone(before);
        metaRef[M.KEY] = restored;
        live.updateChatMetadata?.({ [M.KEY]: restored });
      }
      live?.setExtensionPrompt?.(M.KEY, "", 1, 0);
    }
    throw e;
  }
}

export async function undo() {
  this.assertWritable();
  if (this.busy) throw Error("请先结束当前任务");
  const before = M.clone(this.db), epoch = this.epoch;
  const check = () => { if (epoch !== this.epoch) throw Error("撤销期间聊天已切换"); };
  try {
    restoreUndo(this.db);
    await this.refresh();
    check();
    await this.save();
    check();
    await this.hide();
    check();
    await this.inject();
  } catch (e) {
    if (epoch === this.epoch) this.db = before;
    throw e;
  }
}

export async function retryBatchSave({ canRestoreMeta }) {
  const pending = this.pendingBatch;
  if (!pending) return;
  this.assertEnabled();
  this.assertWritable();
  this.assertNotBusy();
  const token = this.beginRunToken();
  this.busy = true;
  const guard = () => {
    this.assertEnabled();
    this.assertWritable();
    if (this.pendingBatch !== pending || token !== this.runToken ||
        this.epoch !== pending.epoch || this.owner !== pending.owner ||
        M.activeBranchId(this.db) !== pending.branch)
      throw Error("已取消补存或存档已切换");
  };
  try {
    guard();
    const remote = await this.readServer();
    guard();
    for (const key of pending.keys) {
      await this._readSingleTurn(key);
      guard();
    }
    const verified = canonicalJson(remote) === canonicalJson(pending.snapshot);
    if (!verified && canonicalJson(remote) !== pending.baseline)
      throw Error("服务端记录已变化，请先核对");
    if (canonicalJson(this.db) !== pending.local)
      throw Error("本地记录已变化，请先核对");
    const before = this.db;
    const metaRef = this.context()?.chatMetadata, prevMeta = metaRef?.[M.KEY];
    this.db = M.clone(pending.snapshot);
    if (verified) {
      if (this.context()?.chatMetadata === metaRef && metaRef) {
        metaRef[M.KEY] = M.clone(remote);
      }
      this.saved = true;
      this.lastSave = {verified:true,at:Date.now(),revision:remote.revision};
      this.verifiedBaseline = baselineOf(remote);
      this.verifiedKey = planKey(this);
      this.pendingCommit = null;
    } else {
      try {
        await this.save();
        guard();
      } catch (error) {
        if (this.pendingBatch === pending && token === this.runToken) {
          pending.snapshot = M.clone(error.commitSnapshot ?? pending.snapshot);
          this.db = before;
          if (canRestoreMeta(this.context(), metaRef, prevMeta, error, this.pendingCommit)) {
            metaRef[M.KEY] = M.clone(before);
          }
        }
        throw error;
      }
    }
    this.pendingBatch = null;
    if (pending.id != null) clearPendingTaskSaves(this, pending.id);
    if (
      !this.isPluginDisabled() &&
      !this.isReadOnly() &&
      this.epoch === pending.epoch &&
      this.owner === pending.owner &&
      this.identity() === pending.owner &&
      token === this.runToken
    ) {
      await this.inject();
    }
    if (this.epoch === pending.epoch && this.owner === pending.owner && token === this.runToken) {
      this.setTaskState({running:false,phase:"",outcome:"success",message:"本批摘要已核验，未重新请求模型。"});
    }
    return {status:"verified"};
  } finally {
    if (token === this.runToken && this.epoch === pending.epoch) this.busy = false;
  }
}

export async function toggleTurnExcluded({ canRestoreMeta }, sourceId, excluded) {
  this.assertWritable();
  this.assertNotBusy();
  const turn = singleTurn(this.db, this.src, sourceId, { allowExcluded: true });
  const primaryId = turn.primary.id;
  const before = M.clone(this.db.settings.excludedSourceIds ?? []);
  const next = new Set(before);
  const value = excluded === undefined ? !next.has(primaryId) : !!excluded;
  if (value) next.add(primaryId); else next.delete(primaryId);
  const epoch = this.epoch, owner = this.owner, token = this.beginRunToken();
  const metaRef = this.context()?.chatMetadata, prevMeta = metaRef?.[M.KEY];
  this.busy = true;
  try {
    this.db.settings.excludedSourceIds = [...next];
    // save() performs full canonical readback verification. No change()/hide():
    // ignoring a turn must never change any native floor's visibility or text.
    await this.save();
    return value;
  } catch (error) {
    if (epoch === this.epoch && owner === this.owner) {
      this.db.settings.excludedSourceIds = before;
      if (canRestoreMeta(this.context(), metaRef, prevMeta, error, this.pendingCommit)) {
        metaRef[M.KEY] = M.clone(this.db);
      }
    }
    throw error;
  } finally {
    if (epoch === this.epoch && owner === this.owner && token === this.runToken) this.busy = false;
    this.onUpdate?.();
  }
}

export async function adoptFloorDraft(draft) {
  this.assertWritable();
  const { epoch } = this;
  await this.refresh();
  if (epoch !== this.epoch) throw Error("采用期间聊天已切换");
  return this.change((db) => {
    if (!draft.recordId) {
      const turn = singleTurn(db, this.src, draft.compositeKey);
      if (draft.owner !== this.owner || M.findTurnRecord(db, turn))
        throw Error("原文或摘要版本变化，草稿未采用");
      if (!M.upsert(db, turn, draft.text, { structured: draft.structured, method: "api",
        trigger: "manual", manual: true, protected: true,
        ...(draft.toldDate !== undefined ? { toldDate: draft.toldDate } : {}),
        ...(draft.occurredDate !== undefined ? { occurredDate: draft.occurredDate } : {}),
        ...(draft.factKind !== undefined ? { factKind: draft.factKind } : {}),
        ...(draft.targetDateText !== undefined ? { targetDateText: draft.targetDateText } : {}),
        ...(draft.items !== undefined ? { items: draft.items } : {}),
        ...(draft.quotes !== undefined ? { quotes: draft.quotes } : {}),
        ...(draft.epistemic !== undefined ? { epistemic: draft.epistemic } : {}) }))
        throw Error("原文或摘要版本变化，草稿未采用");
      return;
    }
    const r = db.records.find((x) => x.id === draft.recordId);
    if (
      draft.owner !== this.owner ||
      !r?.valid ||
      (r.hash !== draft.hash && r.contentVersion !== draft.contentVersion) ||
      r.revision !== draft.revision
    )
      throw Error("原文或摘要版本变化，草稿未采用");
    const prevScopeKey = floorScope(r).scopeKey;
    r.text = draft.text;
    if (draft.structured) r.structured = M.clone(draft.structured);
    if (draft.epistemic) {
      r.schemaVersion = 2;
      r.factKind = draft.factKind ?? "fact";
      r.toldDate = draft.toldDate ?? null;
      r.occurredDate = draft.occurredDate ?? null;
      r.targetDateText = draft.targetDateText ?? null;
      r.items = Array.isArray(draft.items) ? M.clone(draft.items) : [];
      r.quotes = Array.isArray(draft.quotes) ? M.clone(draft.quotes) : [];
      r.epistemic = M.clone(draft.epistemic);
    }
    if (draft.knownBy !== undefined) r.knownBy = M.clone(draft.knownBy);
    if (draft.restricted !== undefined) r.restricted = !!draft.restricted;
    if (draft.date?.value || (!r.date?.manual && draft.date)) {
      r.date = M.clone(draft.date);
    } else if (draft.structured?.time) {
      const s = this.src.find((x) => x.id === r.sourceId);
      const det = detectStoryDate(
        s?.raw ?? "",
        `${draft.structured.time} ${draft.text}`,
        db.settings.timeAnchor ?? "",
      );
      if (det.value) r.date = det;
    }
    r.revision++;
    r.manual = true;
    r.protected = true;
    r.updatedAt = Date.now();
    this.propagateCorrection(db, r, { oldScopeKey: prevScopeKey });
  }, "采用单楼重做草稿", draft.recordId ? { kind: "floor_correction", entryId: draft.recordId } : null);
}

export async function adoptSummaryDraft(taskId, sourceId) {
  const memory = { kind: "floor_correction" };
  this.assertWritable();
  const { epoch } = this;
  await this.refresh();
  if (epoch !== this.epoch) throw Error("采用期间聊天已切换");
  return this.change((db) => {
    const task = db.tasks.find((t) => t.id === taskId),
      draft = task?.drafts?.find(
        (d) => d.sourceId === sourceId && !d.accepted,
      );
    if (!draft || task.owner !== this.owner)
      throw Error("草稿所属存档已变化");
    const record = db.records.find((r) => r.id === draft.recordId);
    const turns = M.buildRpTurns(db, this.src);
    const turn = turns.find((t) => t.primary.id === sourceId);
    const source = this.src.find((s) => s.id === sourceId);
    const currentHash = turn ? turn.contentVersion : source?.hash;
    if (
      !source ||
      (currentHash !== draft.hash && source.hash !== draft.hash) ||
      !record ||
      !record.valid ||
      record.revision !== draft.revision
    )
      throw Error("原文或摘要版本已变化，旧草稿未采用");
    memory.entryId = record.id;
    const prevScopeKey = floorScope(record).scopeKey;
    record.text = draft.text;
    if (draft.structured) record.structured = M.clone(draft.structured);
    if (draft.epistemic) record.epistemic = M.clone(draft.epistemic);
    if (draft.knownBy !== undefined) record.knownBy = M.clone(draft.knownBy);
    if (draft.restricted !== undefined) record.restricted = !!draft.restricted;
    const combinedRaw = turn ? turn.raw : source.raw;
    const det = detectStoryDate(
      combinedRaw,
      draft.structured?.time ? `${draft.structured.time} ${draft.text}` : draft.text,
      db.settings.timeAnchor ?? "",
    );
    if (det.value && !record.date?.manual) {
      record.date = det;
    }
    record.revision++;
    record.manual = true;
    record.protected = true;
    record.updatedAt = Date.now();
    this.propagateCorrection(db, record, { oldScopeKey: prevScopeKey });
    draft.accepted = true;
  }, "采用批量重做草稿", memory);
}
