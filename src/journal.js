import { clearAutomatic } from "./automatic.js";
import { detectBranchClone, projectForkedDb } from "./branch-clone.js";
import { deliver } from "./native-delivery.js";
import { beginNative, invalidateNative, guardNote } from "./mirrors.js";
import { contextPlan, planKey } from "./auto-context.js";
import { listAvailablePresets, loadPresetByName, presetEntries, detectPromptIds, defaultSelectedPromptIds, inferRule, summaryPromptText, SUMMARY_SYSTEM_PROMPT } from "./presets.js";
import { storyCalendarIndex } from "./new-date.js";
import { runSummaryTask, computeBatchChunks, pruneTasks, clearPendingTaskSaves } from "./tasks.js";
import { canonicalJson, chatIdentity, detectHostGenerating, extractChatMetadata, hasActiveChat, listConnectionProfiles, normalizeCharacterId, normalizeChatFileName, normalizeGroupId, resolveChatId, withMaskedFloatingPrompt } from "./host-bridge.js";
import * as M from "./model.js";
import {baselineOf, commitJournal, saveGuard} from "./journal-save.js";
import {createCrossTabCoordinator, normalizeChatLockKey} from "./cross-tab.js";
import { verifyPromiseEvidence } from "./pov-promises.js";
import { hasSecrets, invalidateEvidencesForSources } from "./secrets.js";
import {propagateFloorCorrection} from "./correction.js";
import { bumpDerivedCacheEpoch } from "./derived-cache.js";
import { sha256Hex } from "./env-compat.js";
import {extractHostCharacters, syncEntityRegistry} from "./entity-registry.js";
// runHealthCheck() is synchronous even before the first async inspection.
import { runJournalHealthCheck } from "./health-check.js";
const healthOnly = Symbol("healthOnly");
import {BoundedUndoStack} from "./undo-stack.js";

const coldCache = new Map();
function loadCold(name) {
  if (coldCache.has(name)) return coldCache.get(name);
  let pending;
  switch (name) {
    case "visibility": pending = import("./journal-visibility.js"); break;
    case "archiveTx": pending = import("./journal-archive-tx.js"); break;
    case "importRecovery": pending = import("./journal-import-recovery.js"); break;
    case "runtime": pending = import("./runtime-self-check.js"); break;
    case "recovery": pending = import("./recovery-v2.js"); break;
    case "health": pending = import("./health-check.js"); break;
    case "archive": pending = import("./archive.js"); break;
    case "organize": pending = import("./organize.js"); break;
    case "response": pending = import("./response-parse.js"); break;
    case "diagnostics": pending = import("./journal-diagnostics.js"); break;
    case "channel": pending = import("./summary-channel.js"); break;
    default: throw Error("Unknown journal module");
  }
  pending = pending.catch(error => {
    coldCache.delete(name);
    throw error;
  });
  coldCache.set(name, pending);
  return pending;
}

// Guard both first imports and cached promises before entering a transaction.
async function dispatch(journal, domain, method, ...args) {
  const { epoch, runToken } = journal;
  const tx = await loadCold(domain);
  if (epoch !== journal.epoch) throw Error("操作期间聊天已切换");
  if (domain === "archiveTx" && runToken !== journal.runToken) throw Error("整理已取消或聊天已切换");
  return tx[method].call(journal, ...args);
}

function idleTaskState() {
  return {
    running: false,
    kind: "",
    phase: "",
    batchCurrent: 0,
    batchTotal: 0,
    floorRange: "",
    done: 0,
    total: 0,
    failed: 0,
    outcome: "idle",
    message: "",
    updatedAt: 0,
  };
}

function reconcileSecretEvidences(db, src, preferredReason = "") {
  if (!hasSecrets(db)) return 0;
  const activeBranch = M.activeBranchId(db);
  const byId = new Map((Array.isArray(src) ? src : []).map((x) => [x.id, x]));
  const items = db.secrets?.items ?? {};
  const missing = [];
  const changed = [];
  for (const ev of Object.values(db.secrets?.evidences ?? {})) {
    if (!ev || ev.manual === true || ev.invalidated || !ev.sourceId) continue;
    const item = items[ev.secretId];
    if (item?.branchId && item.branchId !== activeBranch) continue;
    const live = byId.get(ev.sourceId);
    if (!live) {
      missing.push({ sourceId: ev.sourceId, deleted: true });
    } else if (ev.contentFingerprint && live.hash !== ev.contentFingerprint) {
      changed.push({ sourceId: ev.sourceId, contentFingerprint: live.hash });
    }
  }
  let total = 0;
  if (missing.length) {
    const r = invalidateEvidencesForSources(
      db,
      missing,
      preferredReason === "branch_diverged" ? "branch_diverged" : "deleted",
      { branchId: activeBranch },
    );
    total += r.changed ?? 0;
  }
  if (changed.length) {
    const r = invalidateEvidencesForSources(
      db,
      changed,
      preferredReason === "swiped" ? "swiped" : "edited",
      { branchId: activeBranch },
    );
    total += r.changed ?? 0;
  }
  return total;
}

function canRestoreMeta(c, metaRef, prevEntry, error, pendingCommit) {
  const liveMeta = c?.chatMetadata;
  if (!metaRef || !liveMeta || liveMeta !== metaRef) return false;
  const current = liveMeta[M.KEY];
  if (current === prevEntry) return true;
  const written = error?.commitSnapshot ?? pendingCommit?.snapshot;
  return Boolean(written && current !== undefined && canonicalJson(current) === canonicalJson(written));
}

const importLock = Symbol("importLock");


export class Journal {
  constructor(getContext, options = {}) {
    this.context = getContext;
    this.busy = false;
    this.stopped = false;
    this.paused = false;
    this.generation = false;
    this.generationStartedAt = 0;
    this.saved = false;
    this.hasChat = false;
    this.epoch = 0;
    this.runToken = 0;
    this._activeCancel = null;
    this._summarizing = false;
    this._summaryScopes = new Set();
    this.queue = Promise.resolve();
    this.taskState = idleTaskState();
    this.remoteStale = false;
    this.remoteStaleInfo = null;
    this.runtimeHostEntities = [];
    this._activeChatLockKey = null;
    this.healthUndo = new BoundedUndoStack(10);
    this.undoStack = new BoundedUndoStack();
    this.tabCoord = options?.crossTab ?? createCrossTabCoordinator();
    this.tabCoord?.setOnRemoteStale?.((ev) => {
      const currentKey = this._activeChatLockKey ?? this._currentChatLockKey();
      if (!currentKey) return;
      if (ev?.chatKey && ev.chatKey !== currentKey) return;
      this.remoteStale = true;
      this.remoteStaleInfo = ev ?? null;
      this.onUpdate?.();
    });
  }

  _currentChatLockKey() {
    if (!this.hasChat || !this.owner) return null;
    return normalizeChatLockKey(this.owner, this.db?.bookId ?? "");
  }

  syncEntitiesInDb(db, records = []) {
    if (!db || typeof db !== "object") return;
    if (!db.entityRegistry || typeof db.entityRegistry !== "object") {
      db.entityRegistry = { items: [] };
    }
    const list = Array.isArray(records) ? records.filter(Boolean) : [];
    if (!list.length) {
      if (this.runtimeHostEntities?.length) {
        syncEntityRegistry(db.entityRegistry, { hostCharacters: this.runtimeHostEntities });
      }
      return;
    }
    for (const rec of list) {
      syncEntityRegistry(db.entityRegistry, {
        hostCharacters: this.runtimeHostEntities,
        summary: rec,
      });
    }
  }

  async commitV2Import(diffPreview, decisionsMap) {
    return dispatch(this, "importRecovery", "commitV2Import", { loadCold, importLock }, diffPreview, decisionsMap);
  }

  pushMemoryFrame(kind, beforeRevision, patch) {
    return this.undoStack.push({
      kind, beforeRevision, patch, afterStateVersion: this.db.revision,
      stateVersion: this.db.stateVersion, bookId: this.db.bookId, branchId: M.activeBranchId(this.db),
    });
  }

  async resolvePromise(entryId, resolutionOpts = {}) {
    return dispatch(this, "importRecovery", "resolvePromise", entryId, resolutionOpts);
  }

  async undoLastMemoryOp() {
    return dispatch(this, "importRecovery", "undoLastMemoryOp");
  }

  async reloadAfterRemoteStale() {
    this.remoteStale = false;
    this.remoteStaleInfo = null;
    await this.load();
  }

  async reconcileOnResume() {
    if (!this.hasChat || this.isReadOnly() || this.busy || this.isPluginDisabled()) return false;
    const c = this.context();
    if (!hasActiveChat(c) || this.identity(c) !== this.owner) return false;
    const epoch = this.epoch;
    const owner = this.owner;
    const stored = await this.readServer(c).catch(() => null);
    if (!stored || epoch !== this.epoch || this.identity() !== owner) return false;
    const remoteRev = Number(stored.revision);
    const localRev = Number(this.verifiedBaseline?.revision ?? this.loadedBaseline?.revision ?? this.db?.revision ?? 0);
    if (Number.isFinite(remoteRev) && remoteRev > localRev) {
      this.remoteStale = true;
      this.remoteStaleInfo = { rev: remoteRev, source: "resume" };
      this.onUpdate?.();
      return true;
    }
    return false;
  }

  destroyCrossTab() {
    this.tabCoord?.destroy?.();
  }

  isPluginDisabled() {
    const global = this.context()?.extensionSettings?.[M.KEY];
    if (global?.enabled === false || (global?.enabled === undefined && global?.globalDisabled === true)) return true;
    if (
      this.db?.settings?.pluginDisabled ||
      this.db?.settings?.summaryMode === "disabled"
    ) {
      return true;
    }
    return false;
  }

  isPluginEnabled() {
    return !this.isPluginDisabled();
  }

  async setPluginEnabled(enabled) {
    return this.setPluginDisabled(!enabled);
  }

  assertEnabled() {
    if (this.isPluginDisabled()) {
      throw Error(
        "当前处于「不启用插件」模式，已暂停摘要与总结；如需整理请先重新启用插件",
      );
    }
  }

  async setPluginDisabled(disabled) {
    const next = !!disabled;
    const c = this.context();
    if (this.hasChat) this.assertWritable();
    const epoch = this.epoch;
    invalidateNative(this);
    this.preview = this.registration = null;
    if (next) c?.setExtensionPrompt?.(M.KEY, "", 1, 0);
    const previousGlobal = M.clone(c?.extensionSettings?.[M.KEY] ?? {});
    if (c) {
      c.extensionSettings ??= {};
      c.extensionSettings[M.KEY] ??= {};
      c.extensionSettings[M.KEY].globalDisabled = next;
      c.extensionSettings[M.KEY].enabled = !next;
      c.saveSettingsDebounced?.();
    }
    if (!this.hasChat) {
      if (next && this.busy) {
        this.cancelTask("已切换为「不启用插件」，当前任务已取消并释放锁定。");
      }
      if (this.db?.settings) {
        this.db.settings.pluginDisabled = next;
        if (next) {
          if (this.db.settings.summaryMode !== "disabled") this.db.settings.prevSummaryMode = this.db.settings.summaryMode;
          this.db.settings.summaryMode = "disabled";
          this.db.settings.autoExtract = false;
        } else if (this.db.settings.summaryMode === "disabled") {
          this.db.settings.summaryMode = this.db.settings.prevSummaryMode || "manual";
          this.db.settings.autoExtract = this.db.settings.summaryMode === "extract";
        }
      }
      this.onUpdate?.();
      return;
    }
    this.assertWritable();
    if (next && this.busy) {
      this.cancelTask("已切换为「不启用插件」，当前任务已取消并释放锁定。");
    }
    try {
      await this.change((db) => {
        db.settings.pluginDisabled = next;
        if (next) {
          if (db.settings.summaryMode && db.settings.summaryMode !== "disabled") {
            db.settings.prevSummaryMode = db.settings.summaryMode;
          }
          db.settings.summaryMode = "disabled";
          db.settings.autoExtract = false;
        } else if (db.settings.summaryMode === "disabled") {
          db.settings.summaryMode = db.settings.prevSummaryMode && db.settings.prevSummaryMode !== "disabled" ? db.settings.prevSummaryMode : "manual";
          db.settings.autoExtract = db.settings.summaryMode === "extract";
        }
      }, next ? "不启用插件" : "重新启用插件");
    } catch (error) {
      if (epoch !== this.epoch || this.identity() !== this.owner) throw error;
      if (next && this.db.settings.pluginDisabled) {
        this.onUpdate?.();
        throw error;
      }
      c.extensionSettings[M.KEY] = previousGlobal;
      c.saveSettingsDebounced?.();
      this.onUpdate?.();
      throw error;
    }
    if (epoch !== this.epoch || this.identity() !== this.owner) return;
    if (next) {
      this.generation = false;
      this.generationStartedAt = 0;
      this.preview = null;
      this.context()?.setExtensionPrompt?.(M.KEY, "", 1, 0);
    }
    this.onUpdate?.();
  }

  beginRunToken() {
    this.runToken += 1;
    return this.runToken;
  }

  raceCancel(promise) {
    let rejectCancel;
    const cancelPromise = new Promise((_, reject) => {
      rejectCancel = () => {
        const err = Error("已取消当前摘要任务");
        err.isCancelled = true;
        reject(err);
      };
    });
    const entry = { abort: () => rejectCancel?.() };
    this._cancelListeners ??= new Set();
    this._cancelListeners.add(entry);
    return Promise.race([promise, cancelPromise]).finally(() => {
      this._cancelListeners?.delete(entry);
    });
  }

  cancelTask(reason = "已取消当前摘要/整理任务并释放锁定，可随时重新发起。") {
    clearAutomatic(this);
    clearPendingTaskSaves(this);
    this.pendingCommit = null;
    this.pendingBatch = null;
    this.pendingSummary = null;
    this.pendingForkCommit = false;
    this.runToken += 1;
    this.stopped = true;
    this.paused = false;
    this.busy = false;
    this.generation = false;
    this.generationStartedAt = 0;
    const cancel = this._activeCancel;
    this._activeCancel = null;
    this._summaryScopes.clear();
    this._summarizing = false;
    try {
      cancel?.abort();
    } catch {}
    if (this._cancelListeners) {
      for (const listener of [...this._cancelListeners]) {
        try {
          listener.abort();
        } catch {}
      }
      this._cancelListeners.clear();
    }
    for (const t of this.db?.tasks ?? []) {
      if (t && t.status === "running") {
        t.status = "stopped";
        for (const b of t.batches ?? []) {
          if (b.status === "running") b.status = "paused";
        }
      }
    }
    this.context()?.activateSendButtons?.();
    this.setTaskState({
      running: false,
      outcome: "stopped",
      phase: "",
      message: reason,
    });
  }

  isMainGenerating() {
    if (!this.generation) return false;
    const hostState = detectHostGenerating(this.context());
    if (hostState === false) {
      this.generation = false;
      this.generationStartedAt = 0;
      return false;
    }
    if (
      this.generationStartedAt > 0 &&
      Date.now() - this.generationStartedAt > 5 * 60 * 1000 &&
      hostState !== true
    ) {
      this.generation = false;
      this.generationStartedAt = 0;
      return false;
    }
    return true;
  }

  pauseTask() {
    if (!this.busy) return;
    this.paused = true;
    this.setTaskState({
      phase: "已请求暂停：将在当前批次完成后暂停并保留已完成结果…",
      message: "当前批次完成后自动暂停，已保存的批次不会重复调用模型。",
    });
  }

  setTaskState(patch) {
    this.taskState = {
      ...this.taskState,
      ...patch,
      updatedAt: Date.now(),
    };
    this.onUpdate?.();
  }

  clearTaskFeedback() {
    if (!this.busy) {
      this.taskState = idleTaskState();
      this.onUpdate?.();
    }
  }

  assertNotBusy() {
    if (this.busy) {
      const detail = this.taskState?.phase ? `（${this.taskState.phase}）` : "";
      throw Error(`已有整理任务正在运行中${detail}，请等待完成或点击「暂停/停止」`);
    }
    if (this.isMainGenerating()) {
      throw Error("正文正在生成中，请等正文输出完成后再执行整理");
    }
  }

  forceUnlockTask() {
    this.cancelTask("已手动解除任务等待状态，可重新发起整理。");
  }

  identity(c = this.context()) {
    return chatIdentity(c);
  }

  hasActiveChat(c = this.context()) {
    return hasActiveChat(c);
  }

  isReadOnly(c = this.context()) {
    return !!c?.readOnly;
  }

  assert() {
    const c = this.context();
    if (this.identity(c) !== this.owner) throw Error("聊天已切换，取消当前操作");
    if (!hasActiveChat(c)) throw Error("当前未打开聊天存档，请在书架中选择一本存档");
  }

  assertWritable() {
    this.assert();
    if (this.isReadOnly())
      throw Error("正在只读翻阅存档，请先打开对应聊天再进行保存或整理");
  }

  // Resolve against live sources, never against a cached floor number.
  async listAttachedSummaries(filter = {}) {
    const entries = this.pendingAttachments?.db === this.db
      ? this.pendingAttachments.before : this.db?.summaryAttachments;
    return this.resolveAttachments(entries ?? [], filter);
  }

  async resolveAttachments(entries, filter = {}) {
    const db = this.db, c = this.context(), epoch = this.epoch;
    if (!entries.length || this.identity(c) !== this.owner || db.owner !== this.owner) return [];
    const rows = await M.sources(c.chat, {readOnly:true});
    if (db !== this.db || epoch !== this.epoch || this.identity() !== this.owner) return [];
    const by = new Map(rows.map(s=>[s.id,s]));
    const records = new Map(db.records.map(r=>[r.id,r]));
    const result = [];
    for (const a of entries) {
      const r = records.get(a.recordId), s = by.get(a.sourceId);
      if (!r?.valid || r.retired || r.imported || !s || s.isTrueSystem ||
          r.branchId !== M.activeBranchId(db) || a.branchId !== r.branchId ||
          a.revision !== r.revision || a.contentVersion !== r.contentVersion ||
          a.owner !== this.owner || a.bookId !== db.bookId ||
          (filter.sourceId != null && filter.sourceId !== s.id)) continue;
      const ids = r.sourceIds?.length ? r.sourceIds : [r.sourceId];
      if (!ids.includes(s.id) || ids.some(id=>!by.has(id) || by.get(id).ambiguous) ||
          ids.map(id=>by.get(id).hash).join("+") !== a.contentVersion) continue;
      const swipes = ids.map(id=>c.chat[by.get(id).index]?.swipe_id ?? 0);
      if (a.swipes && canonicalJson(a.swipes) !== canonicalJson(swipes)) continue;
      result.push({...a, swipes, index:s.index, text:r.text});
    }
    return result;
  }

  attachSummary({recordId, sourceId, branchId, contentVersion, revision}) {
    return this.writeAttachment({recordId, sourceId, branchId, contentVersion, revision});
  }

  detachSummary(id) {
    return this.writeAttachment(null, id);
  }

  async writeAttachment(input, removeId) {
    this.assertWritable();
    const db = this.db, epoch = this.epoch, c = this.context();
    const check = () => {
      this.assertWritable();
      if (this.db !== db || this.epoch !== epoch) throw Error("附注所属存档已切换");
    };
    const work = async () => {
      check();
      const before = db.summaryAttachments ?? [];
      let id = removeId, next;
      if (input) {
        const entry = {...input, owner:this.owner, bookId:db.bookId};
        const [match] = await this.resolveAttachments([entry]);
        check();
        if (!match) throw Error("摘要或目标正文版本已失效");
        entry.swipes = match.swipes;
        const old = before.find(a=>Object.keys(entry).every(k=>canonicalJson(a[k]) === canonicalJson(entry[k])));
        if (old) return {id:old.id, verified:true};
        id = M.uid();
        next = [...before, {...entry,id}];
      } else {
        next = before.filter(a=>a.id !== id);
        if (next.length === before.length) return {id,verified:true};
      }
      const metaRef = this.context()?.chatMetadata;
      const prevMeta = metaRef?.[M.KEY];
      this.pendingAttachments = {db, before};
      db.summaryAttachments = next;
      try {
        await this.save();
        check();
        return {id,verified:true};
      } catch (error) {
        if (db.summaryAttachments === next) {
          db.summaryAttachments = before;
          if (canRestoreMeta(this.context(), metaRef, prevMeta, error, this.pendingCommit) &&
              metaRef[M.KEY]?.owner === db.owner)
            metaRef[M.KEY].summaryAttachments = M.clone(before);
        }
        throw error;
      } finally {
        this.pendingAttachments = null;
      }
    };
    const pending = (this.attachmentQueue ?? Promise.resolve()).then(work);
    this.attachmentQueue = pending.catch(()=>{});
    return pending;
  }

  listConnections(binding = this.db?.settings?.profile) {
    return listConnectionProfiles(() => this.context(), binding);
  }

  listPresets() {
    return listAvailablePresets(this.context());
  }

  calendarIndex() {
    return storyCalendarIndex(this.db, this.src);
  }

  windowState() {
    return M.slidingWindowState(this.db, this.src);
  }

  batchChunks(batchSize = null) {
    return computeBatchChunks(this.db, this.src, batchSize);
  }

  async forkBranch(name = "", reason = "手动新建记忆分支") {
    this.assertWritable();
    await this.change((db) => {
      M.forkMemoryBranch(db, this.src, { name, reason });
    }, "新建记忆分支");
  }

  async switchBranch(branchId) {
    this.assertWritable();
    await this.change((db) => {
      M.switchMemoryBranch(db, this.src, branchId);
    }, "切换记忆分支");
  }

  async deleteRecord(recordId) {
    return dispatch(this, "importRecovery", "deleteRecord", recordId);
  }

  async deleteRecords(ids) {
    return dispatch(this, "importRecovery", "deleteRecords", ids);
  }

  async deleteRecordsBySources(sourceIds) {
    return dispatch(this, "importRecovery", "deleteRecordsBySources", sourceIds);
  }

  async deleteTask(id) {
    return dispatch(this, "importRecovery", "deleteTask", id);
  }

  async clearTasks(options = { scope: "all" }) {
    return dispatch(this, "importRecovery", "clearTasks", options);
  }

  async _changeTasks(fn, reason) {
    return dispatch(this, "importRecovery", "_changeTasks", fn, reason);
  }

  consolidateRange(options) {
    return dispatch(this, "archiveTx", "consolidateRange", { loadCold }, options);
  }

  async deleteRecordBySource(sourceId) {
    return dispatch(this, "importRecovery", "deleteRecordBySource", sourceId);
  }

  async savePrompts({
    floor,
    month,
    year,
    manual,
    entryOverrides,
    selectedPromptIds,
    promptMode,
    preset,
  } = {}) {
    this.assertWritable();
    await this.change((db) => {
      const s = db.settings;
      if (promptMode === "preset" || promptMode === "follow" || promptMode === "custom" || promptMode === "builtin") {
        s.promptMode = promptMode;
      }
      if (preset !== undefined) {
        s.preset = String(preset ?? "").trim();
        if (s.preset && s.promptMode !== "custom" && s.promptMode !== "builtin") {
          s.promptMode = "preset";
        } else if (!s.preset && promptMode === "follow") {
          s.promptMode = "follow";
        }
      }
      s.promptOverrides ??= {};
      const applyKind = (kind, settingKey, value) => {
        if (value === undefined) return;
        const clean = String(value ?? "").trim();
        if (clean) {
          s.promptOverrides[kind] = clean;
          if (settingKey) s[settingKey] = clean;
        } else {
          delete s.promptOverrides[kind];
        }
      };
      applyKind("floor", "prompt", floor);
      applyKind("month", "monthPrompt", month);
      applyKind("year", "yearPrompt", year);
      applyKind("manual", null, manual);
      if (entryOverrides && typeof entryOverrides === "object") {
        s.entryOverrides = { ...(s.entryOverrides ?? {}), ...entryOverrides };
      }
      if (Array.isArray(selectedPromptIds)) {
        s.selectedPromptIds = [...selectedPromptIds];
      }
      const activePresetName =
        s.promptMode === "preset" && s.preset ? s.preset : this.preset();
      const key = (this.context().mainApi ?? "current") + ":" + activePresetName;
      s.activePromptPresetKey = key;
      s.promptBindings ??= {};
      s.promptBindings[key] = {
        promptIds: s.promptIds,
        archivePromptIds: s.archivePromptIds,
        selectedPromptIds: s.selectedPromptIds,
        promptOverrides: M.clone(s.promptOverrides),
        entryOverrides: M.clone(s.entryOverrides ?? {}),
      };
    }, "保存摘要提示词");
    return {
      verified: this.saved,
      revision: this.lastSave?.revision ?? this.db.revision,
      activeFloorPrompt: this.prompts("floor"),
      activeManualPrompt: this.prompts("manual"),
      preset: this.preset(),
      promptMode: this.db.settings.promptMode,
    };
  }

  async load() {
    const prevChatKey = this._activeChatLockKey;
    if (prevChatKey) {
      this.tabCoord?.bumpChatGeneration?.(prevChatKey);
      this.tabCoord?.abortPending?.(prevChatKey, "chat_switched");
    }
    this.remoteStale = false;
    this.remoteStaleInfo = null;
    this.runtimeHostEntities = [];
    this.healthUndo.clear();
    this.undoStack?.clear?.();
    this._activeChatLockKey = null;
    this.tabCoord?.setActiveChatKey?.(null);
    invalidateNative(this);
    this.registration = this.verifiedKey = null;
    if (this._summaryScopes.size || this._activeCancel)
      this.cancelTask("存档切换，已取消旧摘要请求。");
    clearAutomatic(this);
    clearPendingTaskSaves(this);
    this.pendingBatch = null;
    this.pendingSummary = null;
    this.pendingForkCommit = false;
    const epoch = ++this.epoch;
    this.memoryUndoPending = false;
    this.preview = null;
    this.stopped = true;
    this.paused = false;
    this.busy = false;
    this.generation = false;
    this.generationStartedAt = 0;
    this.taskState = idleTaskState();
    const c = this.context();
    if (!c.readOnly) c.setExtensionPrompt?.(M.KEY, "", 1, 0);
    this.owner = this.identity(c);
    this.loadedBaseline = baselineOf(c.chatMetadata?.[M.KEY]);
    this.verifiedBaseline = this.pendingCommit = null;
    const chatId = resolveChatId(c);
    this.hasChat = chatId !== null;
    if (!this.hasChat) {
      this.db = M.fresh(this.owner);
      this.src = [];
      this.saved = false;
      this._baselineExternalHiddenCount = 0;
      this._baselineMesSha256 = null;
      return;
    }
    const rawStored = c.chatMetadata?.[M.KEY];
    if (rawStored && typeof rawStored === "object") {
      const cloneInfo = detectBranchClone(rawStored, c.chatMetadata, this.owner);
      if (cloneInfo.kind === "branch_clone") {
        const projected = projectForkedDb(
          rawStored,
          Array.isArray(c.chat) ? c.chat : [],
          cloneInfo,
          this.owner,
          new Date().toISOString(),
        );
        this.db = projected.db;
        this.pendingForkCommit = projected.pendingForkCommit;
      } else {
        this.db = M.clone(rawStored);
        this.pendingForkCommit = cloneInfo.kind === "rename_only";
      }
    } else {
      this.db = M.fresh(this.owner);
    }
    if (this.db.schema !== 1) throw Error("不兼容的手账版本");
    const previousSettings = this.db.settings ?? {};
    this.db.settings = { ...M.clone(M.defaults), ...previousSettings };
    if (previousSettings.summaryMode === undefined) {
      this.db.settings.summaryMode =
        previousSettings.autoExtract === false ? "manual" : "extract";
    }
    if (previousSettings.pluginDisabled === undefined) {
      this.db.settings.pluginDisabled =
        this.db.settings.summaryMode === "disabled";
    }
    if (this.db.settings.pluginDisabled) {
      this.db.settings.summaryMode = "disabled";
    }
    const global = c.extensionSettings?.[M.KEY];
    if (!c.readOnly && global && (typeof global.enabled === "boolean" || typeof global.globalDisabled === "boolean")) {
      const enabled = global.enabled ?? !global.globalDisabled;
      this.db.settings.pluginDisabled = !enabled;
      if (!enabled) {
        if (this.db.settings.summaryMode !== "disabled") this.db.settings.prevSummaryMode = this.db.settings.summaryMode;
        this.db.settings.summaryMode = "disabled";
        this.db.settings.autoExtract = false;
      } else if (this.db.settings.summaryMode === "disabled") {
        this.db.settings.summaryMode = this.db.settings.prevSummaryMode && this.db.settings.prevSummaryMode !== "disabled" ? this.db.settings.prevSummaryMode : "manual";
        this.db.settings.autoExtract = this.db.settings.summaryMode === "extract";
      }
    }
    if (previousSettings.apiMode === undefined) {
      this.db.settings.apiMode = previousSettings.profile ? "profile" : "follow";
    }
    if (!this.db.settings.summaryHidePolicy) {
      this.db.settings.autoHide = previousSettings.autoHide ?? true;
      this.db.settings.summaryHidePolicy = 1;
    }
    if (
      !Number.isSafeInteger(this.db.settings.consolidateThreshold) ||
      this.db.settings.consolidateThreshold < 1
    ) {
      this.db.settings.consolidateThreshold = M.defaults.consolidateThreshold;
    }
    // Clean up removed legacy settings per latest specification.
    delete this.db.settings.autoMetabolism;
    delete this.db.settings.displayCount;
    delete this.db.settings.presetApi;
    delete this.db.settings.panelWidth;
    delete this.db.settings.panelHeight;
    this.db.growthCorrections ??= {};
    this.db.owner = this.owner;
    this.db.bookId ??= M.uid();
    M.migrateDb(this.db);
    const nextChatKey = normalizeChatLockKey(this.owner, this.db.bookId);
    if (nextChatKey && nextChatKey !== prevChatKey) {
      this.tabCoord?.bumpChatGeneration?.(nextChatKey);
      this.tabCoord?.abortPending?.(nextChatKey, "chat_switched");
    }
    const { visibilitySources } = await loadCold("visibility");
    if (epoch !== this.epoch) return;
    const src = await visibilitySources(c);
    if (epoch !== this.epoch) return;
    this.src = src;
    if (!this.db.settings.excludedSourceIds) {
      this.db.settings.excludedSourceIds = this.src
        .filter((x) => (this.db.settings.excluded ?? []).includes(x.index))
        .map((x) => x.id);
    }
    this.hydratePreset();
    M.reconcile(this.db, this.src);
    verifyPromiseEvidence(this.db, c.chat, this.src, M.activeBranchId(this.db));
    if (!c.readOnly) reconcileSecretEvidences(this.db, this.src);
    M.pruneRecovery(this.db);
    this.saved = false;
    if (!c.readOnly && this.db.records.some(r=>r.sourceState === "pending")) {
      const stored = await this.readServer(c).catch(()=>null);
      if (epoch !== this.epoch || this.identity() !== this.owner) return;
      if (stored && canonicalJson(stored) === canonicalJson(c.chatMetadata[M.KEY]))
        M.confirmEvidence(this.db,stored);
    }
    const loadedHash = this.loadedBaseline?.canonical
      ? await M.fingerprint(this.loadedBaseline.canonical)
      : undefined;
    if (epoch !== this.epoch || this.identity() !== this.owner) return;
    this._activeChatLockKey = nextChatKey;
    this.runtimeHostEntities = extractHostCharacters(c);
    this.tabCoord?.setActiveChatKey?.(nextChatKey);
    if (loadedHash !== undefined) {
      this.tabCoord?.setLocalSha256?.(nextChatKey, loadedHash);
    }
    const chatArr = Array.isArray(c.chat) ? c.chat : [];
    this._baselineExternalHiddenCount = chatArr.filter(
      (m) => m?.is_system && !m?.extra?.storyJournalHidden,
    ).length;
    this._baselineMesSha256 =
      chatArr.length <= 5000
        ? await sha256Hex(JSON.stringify(chatArr.map((m) => String(m?.mes ?? ""))))
        : null;
    if (epoch !== this.epoch || this.identity() !== this.owner) return;
    bumpDerivedCacheEpoch(this.db, "load");
    M.log(this.db, "读取", "读取当前存档，校验来源、分支与派生记录");
    if (!this.isReadOnly() && this.isPluginDisabled()) {
      try {
        await guardNote(this);
      } catch (error) {
        if (epoch !== this.epoch || this.identity() !== this.owner || error.nativeStale) return;
        throw Object.assign(error, {nativeCleanup:true});
      }
    }
  }

  async refresh() {
    this.assert();
    const epoch = this.epoch, c = this.context();
    const secretReason = this._pendingSecretReason || "";
    this._pendingSecretReason = "";
    const { visibilitySources, ownedNow, markCurrent } = await loadCold("visibility");
    if (epoch !== this.epoch) throw Error("读取期间聊天已切换");
    const src = await visibilitySources(c);
    if (epoch !== this.epoch) throw Error("读取期间聊天已切换");
    this.src = src;
    this.assert();
    if (!c.readOnly) {
      for (const source of this.src) {
        source.owned = ownedNow(c.chat[source.index]);
        if (source.owned && !source.system) {
          const message = c.chat[source.index];
          markCurrent(message, false);
          this.db.settings.hideExempt ??= [];
          if (!this.db.settings.hideExempt.includes(source.id))
            this.db.settings.hideExempt.push(source.id);
          source.owned = false;
        }
      }
    }
    M.reconcile(this.db, this.src);
    verifyPromiseEvidence(this.db, c.chat, this.src, M.activeBranchId(this.db));
    // Automatic memory branch isolation when rollback followed by new divergent story turns is detected:
    // creates a new branch version while preserving all old-branch summaries intact.
    if (!c.readOnly && this.db.branchAlert?.kind === "diverged") {
      const prevAlert = this.db.branchAlert;
      const forked = M.forkMemoryBranch(this.db, this.src, {
        reason: "回退后产生新剧情走向，自动建立独立记忆分支",
      });
      this.db.branchAlert = {
        kind: "forked",
        branchId: forked.id,
        parentBranchId: forked.parentBranchId,
        missingCount: prevAlert.missingCount,
        message: `检测到回退后产生新剧情，已自动建立新记忆分支「${forked.name}」并完整保留旧分支历史摘要，避免旧剧情污染新分支。`,
        at: Date.now(),
      };
    }
    if (!c.readOnly) {
      reconcileSecretEvidences(
        this.db,
        this.src,
        this.db.branchAlert?.kind === "forked" ? "branch_diverged" : secretReason,
      );
    }
    bumpDerivedCacheEpoch(this.db, "refresh");
    return this.src;
  }

  async readServer(c = this.context(), {signal, inspect} = {}) {
    const groupId = normalizeGroupId(c.groupId);
    const group = groupId !== null;
    const chatId = resolveChatId(c);
    if (!chatId) throw Error("服务端读回失败：缺少聊天标识");
    const cid = normalizeCharacterId(c.characterId);
    const ch = !group && cid !== null ? c.characters?.[cid] : null;
    if (!group && (!ch || !ch.avatar))
      throw Error("服务端读回失败：未找到当前角色信息");
    const r = await fetch(group ? "/api/chats/group/get" : "/api/chats/get", {
      signal,
      method: "POST",
      cache: "no-store",
      headers: c.getRequestHeaders?.() ?? {},
      body: JSON.stringify(
        group
          ? { id: chatId }
          : {
              ch_name: ch.name,
              file_name: normalizeChatFileName(chatId),
              avatar_url: ch.avatar,
            },
      ),
    });
    if (!r.ok) throw Error("服务端读回失败 " + r.status);
    const data = await r.json();
    if (!Array.isArray(data) || (data.length && !data[0]?.chat_metadata))
      throw Object.assign(Error("服务端读回聊天头无效"),{verifyReason:"invalid_header"});
    inspect?.(data);
    const meta = extractChatMetadata(data);
    return meta?.[M.KEY];
  }

  async save(native = null, {inspect, [importLock]: held, [healthOnly]: health} = {}) {
    const checkRemoteStale = () => {
      if (this.remoteStale) {
        const err = Error("当前聊天已在其他页签更新，请先重载后再保存");
        err.code = "REMOTE_STALE";
        err.remoteStaleInfo = this.remoteStaleInfo;
        throw err;
      }
    };
    checkRemoteStale();
    const scopeGuard = saveGuard(this,native);
    const guard = () => {
      held?.signal?.throwIfAborted();
      scopeGuard();
    };
    const work = async () => {
      checkRemoteStale();
      guard();
      const chatKey = this._activeChatLockKey ?? this._currentChatLockKey();
      const commit = async () => {
        checkRemoteStale();
        guard();
        if (!health) {
          M.sanitizeMemories(this.db);
          pruneTasks(this.db);
        }
        const result = await commitJournal(this,native,guard,inspect);
        if (result?.verified) this.pendingForkCommit = false;
        if (result?.verified && chatKey) {
          const hash =
            result.hash ??
            (this.verifiedBaseline?.canonical
              ? await M.fingerprint(this.verifiedBaseline.canonical)
              : undefined);
          if (hash !== undefined) {
            result.hash = hash;
            this.tabCoord?.setLocalSha256?.(chatKey, hash);
          }
          try {
            this.tabCoord?.publishCommit?.({
              chatKey,
              rev: result.revision,
              sha256: hash,
              kind: inspect ? "hide" : "journal",
            });
          } catch {}
        }
        return result;
      };
      // commitV2Import already holds the non-reentrant coordinator lock.
      if (held && held.chatKey !== chatKey) throw Error("导入期间存档锁已变化");
      if (!held && this.tabCoord?.withLock && chatKey) {
        let skipped = false;
        const result = await this.tabCoord.withLock(chatKey, commit, {
          onSkipped: () => {
            skipped = true;
          },
        });
        if (skipped) guard();
        return result;
      }
      return commit();
    };
    const queued = this.queue.then(work, work);
    this.queue = queued.catch(() => {});
    return queued;
  }

  async inspectHealth() {
    const {db,epoch} = this, revision = db.revision;
    const { readPrequelHealthStatus } = await loadCold("health");
    if (epoch !== this.epoch) throw Error("体检期间聊天已切换");
    const status = this.prequelStatusMap ?? await readPrequelHealthStatus(db);
    if (this.db !== db || this.epoch !== epoch || db.revision !== revision) throw Error("存档已变化，请重新体检");
    return {issues:this.runHealthCheck(status),
      unchecked:status instanceof Map && [...status.values()].includes("unchecked")};
  }

  runHealthCheck(status = this.prequelStatusMap) {
    return runJournalHealthCheck(this.db, this.src.length, status, this.src);
  }

  repairHealthIssues(issues) {
    return this.commitHealthChange((stack, { applySafeHealthRepairs }) => applySafeHealthRepairs(this.db, this.src.length, issues, stack), "修复存档");
  }

  undoHealthRepair() {
    return this.commitHealthChange(stack => stack.popAndApplyInverse(this.db), "撤销存档修复");
  }

  async commitHealthChange(plan, reason) {
    if (this.healthPending) throw Error("正在保存修复");
    this.assertWritable();
    const { db, epoch } = this, revision = db.revision;
    const health = await loadCold("health");
    if (this.healthPending || epoch !== this.epoch || db !== this.db || revision !== db.revision)
      throw Error("存档已变化，请重新体检");
    this.assertWritable();
    const stack = new health.HealthUndoStack();
    stack.frames = this.healthUndo.frames.map(frame => ({...frame}));
    const result = plan(stack, health);
    if (result.ok === false) throw Error("没有可撤销的修复或存档已变化");
    if (result.changed === false) return false;
    this.healthPending = true;
    try {
      await this.change(db => {
        for (const key of Object.keys(db)) if (!Object.hasOwn(result.nextDb,key)) delete db[key];
        Object.assign(db,result.nextDb);
      }, reason, { [healthOnly]: true, committed: () => { this.healthUndo = stack; } });
      return true;
    } finally {
      this.healthPending = false;
    }
  }

  async change(fn, reason = "编辑", memory = null) {
    return dispatch(this, "importRecovery", "change", { healthOnly, canRestoreMeta }, fn, reason, memory);
  }

  async undo() {
    return dispatch(this, "importRecovery", "undo");
  }

  preset() {
    const s = this.db?.settings;
    if (s?.promptMode === "preset" && s.preset) return s.preset;
    return this.context().getPresetManager?.()?.getSelectedPresetName?.() ?? "";
  }

  presetData() {
    const s = this.db.settings,
      c = this.context();
    const raw = loadPresetByName(c, s.promptMode === "preset" ? s.preset : "");
    return presetEntries(raw, c.characterId);
  }

  hydratePreset() {
    const s = this.db.settings,
      entries = this.presetData(),
      ids = detectPromptIds(entries, "floor");
    if (!s.presetInitialized && ids.length && s.promptMode === "builtin") {
      s.promptMode = "follow";
      s.promptIds = ids;
      s.archivePromptIds = detectPromptIds(entries, "archive");
      s.selectedPromptIds = defaultSelectedPromptIds(entries);
      s.presetInitialized = true;
    }
    const presetName = this.preset();
    const key = (this.context().mainApi ?? "current") + ":" + presetName;
    if (s.promptMode === "follow" && s.activePromptPresetKey !== key) {
      s.promptBindings ??= {};
      const prevPresetName = s.activePromptPresetKey
        ? s.activePromptPresetKey.slice(s.activePromptPresetKey.indexOf(":") + 1)
        : "";
      if (s.activePromptPresetKey)
        s.promptBindings[s.activePromptPresetKey] = {
          promptIds: s.promptIds,
          archivePromptIds: s.archivePromptIds,
          selectedPromptIds: s.selectedPromptIds,
          promptOverrides: M.clone(s.promptOverrides ?? {}),
          entryOverrides: M.clone(s.entryOverrides ?? {}),
        };
      const saved = s.promptBindings[key];
      if (saved) Object.assign(s, M.clone(saved));
      else if (s.activePromptPresetKey && prevPresetName !== presetName) {
        s.promptIds = ids;
        s.archivePromptIds = detectPromptIds(entries, "archive");
        s.selectedPromptIds = defaultSelectedPromptIds(entries);
        s.promptOverrides = {};
        s.entryOverrides = {};
      }
      s.activePromptPresetKey = key;
    }
    if (!s.rules[key] || s.rules[key].automatic) {
      const inferred = inferRule(entries, this.src.slice(-50));
      if (inferred) s.rules[key] = inferred;
    }
  }

  rule() {
    return (
      this.db.settings.rules[
        (this.context().mainApi ?? "current") + ":" + this.preset()
      ] ??
      this.db.settings.rules[this.preset()] ??
      this.db.settings.rules.default
    );
  }

  async extractRange(
    start = 0,
    end = this.src.length - 1,
    { silent = false, ranges = null } = {},
  ) {
    return dispatch(this, "archiveTx", "extractRange", { canRestoreMeta }, start, end, { silent, ranges });
  }

  prompts(kind = "floor") {
    this.hydratePreset();
    return summaryPromptText(
      this.db.settings,
      this.presetData(),
      kind,
      (t) => this.context().substituteParams?.(t) ?? t,
    );
  }

  async request(prompt, settings = this.db.settings, systemPrompt = SUMMARY_SYSTEM_PROMPT) {
    this.assertEnabled();
    if (this.isMainGenerating()) throw Error("正文生成中，请稍后执行摘要");
    if (this._activeCancel) throw Error("已有摘要请求正在运行");
    const c = this.context();
    if (settings.apiMode && !["profile","follow"].includes(settings.apiMode))
      throw Object.assign(Error("不支持的独立 API 模式"), {code:"INVALID_CONFIG"});
    const scope = {};
    this._summaryScopes.add(scope);
    this._summarizing = true;
    const ownedBusy = !this.busy;
    const epoch = this.epoch, token = this.runToken;
    if (ownedBusy) this.busy = true;
    // Older task callers pass a combined string for budget accounting; split it
    // at their explicitly supplied system prefix, never infer instructions from RP text.
    const body = String(prompt ?? "").startsWith(systemPrompt + "\n")
      ? String(prompt).slice(systemPrompt.length + 1) : String(prompt ?? "");
    const isolatedSystem = SUMMARY_SYSTEM_PROMPT + "\n" + systemPrompt;
    const useProfile =
      settings.apiMode === "profile" ||
      (settings.apiMode !== "follow" && !!settings.profile);

    const timeoutMs = Number(settings.requestTimeoutMs) || 120000;
    const controller =
      typeof AbortController === "function" ? new AbortController() : null;
    let rejectCancel;
    const cancelPromise = new Promise((_, reject) => {
      rejectCancel = () => {
        const err = Error("已取消当前摘要任务");
        err.isCancelled = true;
        reject(err);
      };
    });
    const activeCancel = {
      abort: () => {
        try {
          controller?.abort();
        } catch {}
        rejectCancel?.();
      },
    };
    this._activeCancel = activeCancel;

    const withGuards = (promise) => {
      const racers = [promise, cancelPromise];
      let timer;
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        racers.push(
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              controller?.abort();
              reject(Error("摘要请求超时，已自动释放任务锁；请检查连接后重试"));
            }, timeoutMs);
          }),
        );
      }
      return Promise.race(racers).finally(() => {
        clearTimeout(timer);
        if (this._activeCancel === activeCancel) this._activeCancel = null;
      });
    };

    let parser;
    let rawResp;
    try {
      const { requestIsolatedSummary, classifySummaryError } = await loadCold("channel");
      if (epoch !== this.epoch || token !== this.runToken) throw Error("请求已取消或聊天已切换");
      const channelText = await withMaskedFloatingPrompt(
        !!this.db.noteMirrorHash,
        async () => {
          if (useProfile) {
            const info = listConnectionProfiles(c, settings.profile);
            if (!info.canSend)
              throw Object.assign(Error("独立 API 连接管理器：" + info.reason + "；请重新选择或显式切回跟随模式，未自动切换主连接"), {code:"INVALID_CONFIG"});
          } else if (typeof c.generateRaw !== "function") {
            throw Error("当前酒馆缺少静默隔离请求接口，请配置独立 API 连接；未调用正文生成");
          }
          try {
            return await requestIsolatedSummary({
              ctx: c,
              profileId: useProfile ? settings.profile : "",
              useProfile,
              systemPrompt: isolatedSystem,
              userPrompt: body,
              maxTokens: settings.outputBudget,
              signal: controller?.signal,
              wrapPromise: async (p) => {
                rawResp = await withGuards(p);
                return rawResp;
              },
            });
          } catch (err) {
            err.summaryError = classifySummaryError(err);
            throw err;
          }
        },
        () => this.identity() === this.owner,
      );
      parser = loadCold("response");
      const parsed = (await parser).parseModelResponse(rawResp ?? channelText);
      if (epoch !== this.epoch || token !== this.runToken) throw Error("请求已取消或聊天已切换");
      if (channelText) parsed.text = channelText;
      this.lastResponse = parsed;
      if (!parsed.text) {
        const err = Error(`模型未返回可用正文（finishReason=${parsed.finishReason || "未提供"}；blockReason=${parsed.blockReason || "未提供"}），请核对 outputBudget、思考预算与安全参数后重试`);
        Object.assign(err, parsed);
        throw err;
      }
      return parsed.text;
    } catch (error) {
      // Preserve the original request error if the parser itself is unavailable.
      const mod = await (parser ?? loadCold("response")).catch(() => null);
      if (!mod || epoch !== this.epoch) throw error;
      const metadata = mod.parseModelResponse(rawResp && error.code === "REASONING_EXHAUSTED" ? rawResp : error);
      if (metadata.finishReason || metadata.blockReason) {
        error.finishReason = metadata.finishReason;
        error.blockReason = metadata.blockReason;
        if (!String(error.message).includes("finishReason=")) {
          const suffix = error.code === "REASONING_EXHAUSTED"
            ? `（finishReason=${metadata.finishReason || "未提供"}；blockReason=${metadata.blockReason || "未提供"}），请核对 outputBudget、思考预算与安全参数后重试`
            : `（finishReason=${metadata.finishReason || "未提供"}；blockReason=${metadata.blockReason || "未提供"}）`;
          error.message += suffix;
        }
      }
      if (!error.summaryError) {
        const ch = await loadCold("channel").catch(() => null);
        if (epoch !== this.epoch) throw error;
        if (ch?.classifySummaryError) error.summaryError = ch.classifySummaryError(error);
      }
      throw error;
    } finally {
      if (this._activeCancel === activeCancel) this._activeCancel = null;
      this._summaryScopes.delete(scope);
      this._summarizing = this._summaryScopes.size > 0;
      if (ownedBusy && epoch === this.epoch && token === this.runToken) {
        this.busy = false;
        if (!this.isMainGenerating()) c.activateSendButtons?.();
      }
    }
  }

  async retryBatchSave() {
    return dispatch(this, "importRecovery", "retryBatchSave", { canRestoreMeta });
  }

  async batch(
    start = 0,
    end = this.src.length - 1,
    single = false,
    regenerate = false,
    options = {},
  ) {
    this.assertEnabled();
    this.assertWritable();
    if (this.pendingBatch?.start === start && this.pendingBatch.end === end) return this.retryBatchSave();
    return runSummaryTask(this, {
      start,
      end,
      single,
      regenerate,
      expectedKey: options.expectedKey,
      ranges: options?.ranges ?? null,
      batchSize: options?.batchSize ?? null,
      trigger: options?.trigger ?? "manual",
      promptKind: options?.promptKind ?? null,
      includeExternalHidden: options?.includeExternalHidden,
      externalHiddenFingerprint: options?.externalHiddenFingerprint,
    });
  }

  async resumeTask(id, single = false) {
    this.assertEnabled();
    this.assertWritable();
    if (this.pendingBatch?.id === id) return this.retryBatchSave();
    return runSummaryTask(this, { resumeId: id, single });
  }

  async _readSingleTurn(key) {
    return dispatch(this, "archiveTx", "_readSingleTurn", key);
  }

  async summarizeSingleTurn(turnKeyOrSourceId, { redo = false, adoptDirectly = false, promptKind = "floor" } = {}) {
    return dispatch(this, "archiveTx", "summarizeSingleTurn", { canRestoreMeta }, turnKeyOrSourceId, { redo, adoptDirectly, promptKind });
  }

  async toggleTurnExcluded(sourceId, excluded) {
    return dispatch(this, "importRecovery", "toggleTurnExcluded", { canRestoreMeta }, sourceId, excluded);
  }

  async generateFloorDraft(recordId, { promptKind = null } = {}) {
    return dispatch(this, "archiveTx", "generateFloorDraft", recordId, { promptKind });
  }

  propagateCorrection(db, record, options = {}) {
    if (
      Array.isArray(db.archives) &&
      db.archives.some(
        (a) =>
          a &&
          a.valid !== false &&
          ((Array.isArray(a.sources) &&
            a.sources.some((s) => (typeof s === "string" ? s : s?.id) === record.id)) ||
            (Array.isArray(a.sourceFloors) && a.sourceFloors.includes(record.index))),
      )
    ) {
      propagateFloorCorrection(
        db,
        { recordId: record.id, floor: record.index, sourceId: record.sourceId },
        record,
        options,
      );
    }
    if (!db.entityRegistry || typeof db.entityRegistry !== "object") {
      db.entityRegistry = { items: [] };
    }
    syncEntityRegistry(db.entityRegistry, {
      hostCharacters: this.runtimeHostEntities,
      summary: record,
    });
  }

  async adoptFloorDraft(draft) {
    return dispatch(this, "importRecovery", "adoptFloorDraft", draft);
  }

  async adoptSummaryDraft(taskId, sourceId) {
    return dispatch(this, "importRecovery", "adoptSummaryDraft", taskId, sourceId);
  }

  async archive(period, options = {}) {
    return dispatch(this, "archiveTx", "archive", { loadCold }, period, options);
  }

  async _archiveDraft(inputFactory, metadata, { parentToken, saveDraft = false } = {}) {
    return dispatch(this, "archiveTx", "_archiveDraft", inputFactory, metadata, { parentToken, saveDraft });
  }

  async adoptArchive(draft) {
    return dispatch(this, "archiveTx", "adoptArchive", draft);
  }

  async readSource(record) {
    await this.refresh();
    if (record.imported) return null;
    const source = this.src.find((x) => x.id === record.sourceId);
    if (!source) return null;
    const ids = record.sourceIds?.length ? record.sourceIds : [record.sourceId];
    const resolved = ids.map((id) => this.src.find((s) => s.id === id));
    const currentVersion = resolved.every(Boolean) ? resolved.map((s) => s.hash).join("+") : "";
    const expected = record.contentVersion ?? record.hash;
    const primaryHash = record.primaryHash ?? (String(expected).includes("+") ? String(expected).split("+").at(-1) : record.hash);
    if (source.hash === primaryHash && currentVersion === expected) return { ...source, matches: true };
    const message = this.context().chat[source.index];
    for (const swipe of message?.swipes ?? [])
      if ((await M.fingerprint(String(swipe))) === primaryHash) {
        const oldVersion = resolved.map((s, i) => ids[i] === record.sourceId ? primaryHash : s?.hash ?? "").join("+");
        if (oldVersion === expected) return { ...source, raw: String(swipe), matches: true, oldSwipe: true };
      }
    return { ...source, matches: false };
  }

  async applyVisibility(sources, hidden, forceSave = false) {
    return dispatch(this, "visibility", "applyVisibility", { canRestoreMeta }, sources, hidden, forceSave);
  }

  async restoreAllHidden() {
    return dispatch(this, "visibility", "restoreAllHidden");
  }

  async restoreGaps(ids) {
    return dispatch(this, "visibility", "restoreGaps", ids);
  }

  async restoreSource(id) {
    return dispatch(this, "visibility", "restoreSource", id);
  }

  async restoreOwned(ids, gapsOnly = false) {
    return dispatch(this, "visibility", "restoreOwned", ids, gapsOnly);
  }

  async hide() {
    return dispatch(this, "visibility", "hide");
  }

  hiddenOwnership() {
    const turns = M.buildRpTurns(this.db, this.src);
    const bySource = new Map(turns.flatMap((turn) => turn.sourceIds.map((id) => [id, turn])));
    return (this.src ?? []).map((s) => {
      const turn = bySource.get(s.id);
      return { sourceId: s.id, index: s.index, hidden: !!s.system,
        owner: s.owned ? "storyJournalHidden" : s.system ? "external" : "visible",
        userinput: !!s.user || !!turn?.userSources.some((u) => u.id === s.id),
        turnId: turn?.id ?? null, archived: !!(turn && M.findTurnRecord(this.db, turn)) };
    });
  }

  async collectRuntimeSelfCheck(options = {}) {
    const epoch = this.epoch;
    const { collectJournalSelfCheck } = await loadCold("diagnostics");
    if (epoch !== this.epoch) throw Error("自检期间聊天已切换");
    const ctx = this.context?.() ?? {};
    const chatArr = Array.isArray(ctx.chat) ? ctx.chat : [];
    const currentSha256 = await sha256Hex(
      JSON.stringify(chatArr.map((m) => String(m?.mes ?? ""))),
    );
    if (epoch !== this.epoch) throw Error("自检期间聊天已切换");
    const baselineSha256 = this._baselineMesSha256 ?? currentSha256;
    const externalHiddenAfter = chatArr.filter(
      (m) => m?.is_system && !m?.extra?.storyJournalHidden,
    ).length;
    const externalHiddenBefore =
      typeof this._baselineExternalHiddenCount === "number"
        ? this._baselineExternalHiddenCount
        : externalHiddenAfter;
    const journal = this;
    const diagCtx = {
      db: this.db,
      src: this.src,
      context: () => this.context?.() ?? {},
      preview: this.preview,
      tabCoord: this.tabCoord,
      owner: this.owner,
      get epoch() { return journal.epoch; },
      baselineSha256,
      runtimeHostEntities: this.runtimeHostEntities,
    };
    return collectJournalSelfCheck(diagCtx, {
      ...options,
      currentSha256,
      externalHiddenBefore,
    });
  }

  async inject(tx = beginNative(this)) {
    this.registration = null;
    this.assert();
    if (this.isReadOnly()) return;
    if (this.isPluginDisabled()) {
      this.preview = null;
      this.context().setExtensionPrompt?.(M.KEY, "", 1, 0);
      await guardNote(this,tx);
      return;
    }
    await this.refresh();
    if (!tx.current()) return;
    const epoch = this.epoch;
    const key = planKey(this);
    this.preview = null;
    const p = await contextPlan(this);
    if (epoch !== this.epoch || this.identity() !== this.owner || key !== planKey(this)) return;
    try {
      await deliver(this,p,tx);
      if (!tx.current()) return;
    } catch (error) {
      if (!tx.current()) return;
      if (epoch === this.epoch && this.identity() === this.owner) {
        this.preview = {...p,registered:false,label:"登记失败，实发未核实"};
        this.registration = {key,plan:this.preview};
      }
      throw error;
    }
    if (epoch !== this.epoch || this.identity() !== this.owner || (p.registered && key !== planKey(this))) return;
    p.label = p.registered ? "已登记扩展槽，实发未核实" : "未登记扩展槽，实发未核实";
    p.gapSourceIds = this.src.filter(x=>x.system && x.owned &&
      (!p.registered || !p.coveredSourceIds.includes(x.id))).map(x=>x.id);
    this.preview = p;
    if (key === planKey(this)) this.registration = {key,plan:p};
  }
}
