import { evaluateCommitGate } from "./commit-gate.js";
import {
  canAutoDispatch, isSkippedTarget,
  transitionQueueState,
} from "./batch-resilience.js";
import { resumeAutomatic, blockAutomaticConnection } from "./automatic.js";
import { isolateGroup, smallerGroup, createBudget, spendCall, decideBatchAction, waitBackoff, prepareBatches,
  batchProgress, interruptedProgress, resetPending, finishBatch, finishQueue, finalProgress, createFailureRecorder } from "./batch-scheduler.js";
import { classifyParseOutcome, stripReasoningAndFences } from "./summary-parser-v2.js";
import {
  KEY, DEFAULT_BRANCH_ID, activeBranchId, findTurnRecord, isTurnArchived, makeCompositeKey,
  parseStructuredSummary, clone, upsert, validateBatch, fingerprint,
  log,
} from "./model.js";
import { detectStoryDate, extractRawMetadata } from "./new-date.js";
import { canonicalJson } from "./host-bridge.js";
import { formatDateLabel } from "./time.js";
import { SUMMARY_SYSTEM_PROMPT } from "./presets.js";
import {
  inspectResponse, verifyExternalScope, buildTaskSrc, summaryTurns, singleTurn,
  cleanTurnText, isTargetDone, markTargetDone, upsertDetail, resolveTurnForTarget,
  usesBackfill, backfillAccess, scheduleBackfill, buildBatchPrompt,
  planSummaryTask,
} from "./task-prompt.js";
export {
  summaryTurns, singleTurn, cleanTurnText, computeBatchChunks, formatTaskDetails,
  usesBackfill, previewBackfill,
} from "./task-prompt.js";
import {
  retrySelections, taskSaveMap, getPendingTaskSave, clearPendingTaskSaves, retryTaskSave,
  pruneTasks, captureFailedSave,
} from "./task-queue.js";
export {
  getPendingTaskSave, clearPendingTaskSaves, retryTaskSave, pruneTasks, isolationFloors,
  skipQuarantinedBatch, patchQuarantinedFloor, adoptReviewedBatch,
} from "./task-queue.js";

export async function retryQuarantinedBatch(j, task, item) {
  if (retrySelections.has(j)) throw Error("ALREADY_RETRYING");
  const next = transitionQueueState(task, { type: "RETRY_CONFIRMED", item });
  if (next.error || !j.db.tasks.includes(task) || task.imported) throw Error("任务已变化");
  retrySelections.set(j, item);
  try { return await j.resumeTask(task.id); }
  finally {
    retrySelections.delete(j);
    void resumeAutomatic(j).catch(() => {});
  }
}

function batchPaused() {
  return globalThis.document?.hidden || globalThis.document?.visibilityState === "hidden" ||
    globalThis.navigator?.onLine === false;
}

function isCancelError(err, j, runToken) {
  if (!j) return false;
  if (j.stopped || (runToken !== undefined && j.runToken !== runToken)) return true;
  if (err?.uncertain || err?.summaryError?.uncertain) return false;
  if (err?.code === "ABORTED" || err?.isCancelled || err?.name === "AbortError") return true;
  const msg = String(err?.message ?? "");
  return /clicked stop button|aborted|已取消/i.test(msg);
}

export async function runSummaryTask(j, options = {}) {
  j.assertEnabled?.();
  j.assertWritable?.();
  if (options?.resumeId && getPendingTaskSave(j, options.resumeId)) {
    return retryTaskSave(j, options.resumeId);
  }
  j.assertNotBusy?.();
  if (j.busy || j.isMainGenerating?.() || j.generation) throw Error("请先等待当前摘要或正文生成结束");
  const epoch = j.epoch, owner = j.owner;
  const token = j.beginRunToken ? j.beginRunToken() : ++j.runToken;
  j.busy = true;
  j.stopped = false;
  try {
    return await runSummaryTaskInner(j, options, token);
  } finally {
    if (epoch === j.epoch && owner === j.owner && token === j.runToken) {
      j.busy = false;
      j.paused = false;
      if (j.taskState?.running) j.taskState.running = false;
      try { if (!j.isMainGenerating?.()) j.context().activateSendButtons?.(); }
      finally { j.onUpdate?.(); }
    }
  }
}

async function runSummaryTaskInner(
  j,
  {
    start = 0,
    end = j.src.length - 1,
    ranges = null,
    single = false,
    resumeId = null,
    regenerate = false,
    batchSize = null,
    trigger = "manual",
    promptKind = null,
    expectedKey,
    targetSnapshot = null,
    exportSnapshotId = null,
    includeExternalHidden = undefined,
    externalHiddenFingerprint = undefined,
    ...scheduling
  } = {},
  executionToken,
) {
  j.assertEnabled?.();
  if (externalHiddenFingerprint !== undefined) {
    const preRanges = Array.isArray(ranges) && ranges.length ? ranges : [{ start, end }];
    verifyExternalScope(j, preRanges, externalHiddenFingerprint);
  }
  await j.refresh();
  if (j.stopped || executionToken !== j.runToken) return;
  const epoch = j.epoch,
    owner = j.owner,
    branchId = activeBranchId(j.db);
  if (expectedKey) {
    const turn = singleTurn(j.db,j.src,expectedKey);
    if (turn.startIndex !== start || turn.endIndex !== end) throw Error("自动摘要目标已改变");
  }
  let requestError;
  const resolvedTrigger = trigger === "auto" ? "auto" : "manual";
  if (resolvedTrigger === "auto" && j.db.tasks.some(t => !t.imported && t.owner === owner &&
      t.branchId === branchId && !canAutoDispatch(t))) return { status: "blocked" };
  const retryItem = resumeId && retrySelections.get(j);
  const backfill = usesBackfill(scheduling) && !regenerate && !targetSnapshot && resolvedTrigger === "manual";
  if (backfill) includeExternalHidden = false;
  const reselected = !resumeId && resolvedTrigger === "manual" &&
    (ranges?.length || start !== 0 || end !== j.src.length - 1 || regenerate);
  const eligible = t => (!retryItem || retryItem.keys.includes(t.compositeKey)) &&
    (!task?.backfill || retryItem || !isolated.some(item => item.keys.includes(t.compositeKey))) &&
    (reselected || !isSkippedTarget(j.db, branchId, t));
  const resolvedPromptKind = promptKind ?? "floor";
  const modeLabel = resolvedTrigger === "auto" ? "摘要" : "总结";
  const preMeta = j.context().chatMetadata?.[KEY];
  const beforeMeta = preMeta === undefined ? undefined : clone(preMeta);
  const baseline = canonicalJson(beforeMeta);
  let task;
  let isolated = [];

  if (resumeId) {
    task = j.db.tasks.find((t) => t.id === resumeId);
    if (!task || task.imported || task.owner !== owner)
      throw Error("任务不属于当前存档，不能继续");
    if ((task.branchId ?? DEFAULT_BRANCH_ID) !== branchId)
      throw Error("该任务属于其他记忆分支，请切换到对应分支或重新发起整理");
    if (!task.prompt || !task.settings)
      throw Error("旧任务没有完整执行快照，请重新选择范围");
    isolated = [...(task.uncertainBatches ?? []), ...(task.quarantinedDrafts ?? [])];
    if (retryItem && !isolated.includes(retryItem)) throw Error("任务已变化");
    if (!retryItem && task.backfill) {
      verifyExternalScope(j, ranges?.length ? ranges : [{ start, end }], externalHiddenFingerprint);
      for (const key of ["backfillOrder", "tailOrder", "recentPriorityCount", "maxCallsPerRun"]) {
        if (scheduling[key] !== undefined) task.backfill[key] = scheduling[key];
      }
      const ids = new Set(task.targets.map(t => t.id));
      scheduleBackfill(j, task, t => task.backfill.fullScope || ids.has(t.id));
    } else {
      if (!retryItem && task.uncertainBatches?.length) throw Error("请先确认在途请求");
      if (!task.targets.some(t => eligible(t) && !isTargetDone(task, t))) return { status: "done" };
    }
    resetPending(task, retryItem, isolated);
  } else {
    task = planSummaryTask(j, {
      start, end, ranges, single, batchSize, externalHiddenFingerprint, includeExternalHidden,
      backfill, regenerate, branchId, targetSnapshot, eligible, owner, resolvedTrigger,
      resolvedPromptKind, exportSnapshotId, scheduling
    });
    if (!task) return { status: "done" };
    j.db.tasks.push(task);
    if (exportSnapshotId) {
      const snapshot = j.db.exportSnapshots?.find((s) => s.id === exportSnapshotId);
      if (snapshot) snapshot.taskId = task.id;
    }
  }

  let budget = createBudget(task, scheduling.maxCallsPerRun);
  delete task.pausedReason;
  const runToken = executionToken;
  const assert = () => {
    j.assert();
    if (epoch !== j.epoch || j.owner !== owner)
      throw Error("存档已切换，取消旧任务");
    if (j.runToken !== runToken || activeBranchId(j.db) !== branchId || j.isPluginDisabled?.()) {
      const err = Error("已取消当前摘要任务");
      err.isCancelled = true;
      throw err;
    }
  };

  j.busy = true;
  try {
    const s = task.settings,
      promptVersion = await fingerprint(task.prompt);
    assert();
    task.single = single || task.single;
    task.status = "running";
    task.paused = false;
    j.busy = true;
    j.stopped = false;
    j.paused = false;
    j.context().deactivateSendButtons?.();

    prepareBatches(task, eligible, branchId, s);
    const totalBatches = task.batches.length;
    const progress = (...args) => j.setTaskState?.(batchProgress(task, resolvedTrigger, modeLabel, ...args));
    progress("prepare", 0);

    const targetByKey = new Map(
      task.targets.map((t) => [
        t.compositeKey ?? makeCompositeKey(t.id, t.hash, branchId),
        t,
      ]),
    );

    const fail = createFailureRecorder(task, branchId);
    const beforeTask = clone(j.db);
    const initialDoneCount = task.done.length;
    let limit = 50;
    const processedKeys = new Set();
    const createdRecordIds = new Set();
    j.onUpdate?.();

    for (let bIdx = 0; bIdx < task.batches.length; bIdx++) {
      if (j.stopped || j.paused || j.runToken !== runToken) break;
      const batch = task.batches[bIdx];
      if (batch.status === "done") continue;

      task.currentBatchIndex = bIdx;
      batch.status = "running";
      batch.error = "";

      const batchTargets = batch.targetKeys
        .map((k) => targetByKey.get(k))
        .filter((t) => t && eligible(t) && !isTargetDone(task, t));

      if (!batchTargets.length) {
        batch.status = retryItem || (task.backfill && batch.targetKeys.some(key =>
          isolated.some(item => item.keys.includes(key)))) ? "pending" : "done";
        continue;
      }

      const pendingInBatch = [...batchTargets];
      let batchHadError = false;
      let recovery;

      while (pendingInBatch.length && !j.stopped && j.runToken === runToken) {
        if (budget?.callsRemaining === 0) {
          task.pausedReason = "budget_cap";
          j.paused = true;
          break;
        }
        assert();
        await j.refresh();
        assert();
        const liveTurns = task.backfill && new Map(summaryTurns(j.db, j.src).map(t => [t.compositeKey, t]));
        let group = [];
        let input = "";
        const maxPerCall = task.single
          ? 1
          : Math.max(1, Math.min(limit, pendingInBatch.length));

        while (pendingInBatch.length && group.length < maxPerCall) {
          const target = pendingInBatch[0];
          if (j.db.tasks.some(other => other !== task && !other.imported && other.owner === owner &&
              other.uncertainBatches?.some(b => b.keys.includes(target.compositeKey)))) {
            fail(target, "请先确认在途请求");
            pendingInBatch.shift();
            batchHadError = true;
            continue;
          }
          const taskSrc = !liveTurns && buildTaskSrc(
            j,
            task.includeExternalHidden,
            task.excludedExternalFloors,
            task.includedExternalFloors,
          );
          const turn = liveTurns ? liveTurns.get(target.compositeKey) : resolveTurnForTarget(j.db, taskSrc, target);
          if (!turn || (task.backfill && !backfillAccess(j).accepts(turn))) {
            fail(target, "正文已变化或来源已删除；重新选择范围后处理新版本");
            batchHadError = true;
            pendingInBatch.shift();
            continue;
          }
          if (!task.regenerate && isTurnArchived(j.db, turn, branchId)) {
            markTargetDone(task, target);
            pendingInBatch.shift();
            continue;
          }
          let body;
          try {
            body = cleanTurnText(turn, s);
          } catch (e) {
            fail(target, e.message);
            batchHadError = true;
            pendingInBatch.shift();
            continue;
          }
          const next = [...group, { ...turn, body, target }];
          const candidate = buildBatchPrompt(task, next);
          if ((await j.context().getTokenCountAsync(SUMMARY_SYSTEM_PROMPT + "\n" + candidate)) > s.inputBudget) {
            if (group.length) break;
            fail(target, "单回合及任务提示词超过输入预算");
            batchHadError = true;
            pendingInBatch.shift();
            continue;
          }
          group = next;
          input = candidate;
          pendingInBatch.shift();
        }

        if (!group.length) continue;
        assert();

        const pendingMap = taskSaveMap(j, false);
        if (
          group.some(
            (g) =>
              j.pendingBatch?.keys.includes(g.target.compositeKey) ||
              j.pendingSummary?.compositeKey === g.target.compositeKey ||
              (pendingMap &&
                [...pendingMap.values()].some((p) =>
                  p.keys.includes(g.target.compositeKey),
                )),
          )
        )
          throw Error("请先核对待保存摘要");
        const prevDoneCount = task.done.length;
        const firstFloor = group[0].startIndex;
        const lastFloor = group.at(-1).endIndex;
        const rangeLabel =
          firstFloor === lastFloor ? `${firstFloor}` : `${firstFloor}–${lastFloor}`;
        progress("request", bIdx + 1, rangeLabel);

        let lastRaw = "";
        let dispatched = false;
        const keys = group.map(x => x.target.compositeKey);
        const attempt = recovery?.key === keys[0] ? recovery : {};
        recovery = undefined;
        const isolate = (reason, uncertain = false) => {
          isolateGroup(task, group, reason, uncertain, lastRaw, fail);
          batchHadError = true;
        };
        const shrink = () => {
          const next = smallerGroup(group.length);
          limit = next.batchSize;
          if (next.quarantine) isolate("单回合超限");
          else pendingInBatch.unshift(...group.map(x => x.target));
        };
        try {
          const systemPrompt = input.slice(0, input.lastIndexOf("\n"));
          if (attempt.delayMs) {
            await waitBackoff(attempt.delayMs, p => j.raceCancel ? j.raceCancel(p) : p);
            pendingInBatch.unshift(...group.map(x => x.target));
            recovery = { ...attempt, delayMs: 0 };
            continue;
          }
          assert();
          const suspended = batchPaused();
          while (batchPaused() && !j.stopped && !j.paused && j.runToken === runToken) {
            await new Promise(resolve => setTimeout(resolve, 250));
            if (j.stopped || j.runToken !== runToken) break;
            assert();
          }
          if (j.stopped || j.paused || j.runToken !== runToken) break;
          if (suspended) {
            recovery = attempt;
            pendingInBatch.unshift(...group.map(x => x.target));
            continue;
          }
          if (task.backfill && !group.every(backfillAccess(j).accepts)) {
            j.paused = true;
            task.pausedReason = "scope_drift";
            break;
          }
          const previousResponse = j.lastResponse;
          budget = spendCall(budget);
          dispatched = true;
          const requestSettings = attempt.boosted
            ? { ...s, outputBudget: attempt.nextMaxTokens } : s;
          const pending = j.request(input, requestSettings, systemPrompt);
          const response = await (j.raceCancel ? j.raceCancel(pending) : pending);
          assert();
          const raw = typeof response === "string" ? response : response?.text;
          const finishReason = response?.finishReason ?? response?.finish_reason ??
            (previousResponse !== j.lastResponse ? j.lastResponse?.finishReason : undefined);
          if (classifyParseOutcome(response, { finishReason }) === "REASONING_EXHAUSTED")
            throw Object.assign(Error("思考预算耗尽"), { code: "REASONING_EXHAUSTED" });
          dispatched = false;
          if (/^(length|max_tokens)$/i.test(finishReason)) {
            lastRaw = String(raw ?? "").slice(0, 12000);
            shrink();
            continue;
          }
          if (typeof raw !== "string" || !raw.trim()) throw Error("模型返回为空");
          lastRaw = raw.slice(0, 12000);
          task.raw = raw.slice(0, 30000);
          const result = task.single && !/^\[\s*\{/.test(stripReasoningAndFences(raw))
            ? (() => {
                const parsed = parseStructuredSummary(raw.trim());
                return {
                  good: [{ ...parsed, id: group[0].primary.id, text: parsed.text || raw.trim(),
                    structured: { time: parsed.time, location: parsed.location, people: parsed.people } }],
                  errors: [],
                  unknown: [],
                };
              })()
            : validateBatch(
                raw,
                group.map((g) => ({ ...g, id: g.primary.id })),
              );

          await j.refresh();
          assert();

          const gate = inspectResponse(raw, result, group.map(x => x.primary.id), finishReason);
          if (gate.shouldHalveBatch) {
            shrink();
            continue;
          }
          if (gate.decision === "partial_requeue" && result.good.length &&
              evaluateCommitGate(result, {expectedFloorIds: result.good.map(x => x.id)}).canWriteRecords) {
            // The normal failed-target queue resumes only missing turns on explicit retry.
            task.requeueFloorIds ??= [];
            task.requeueFloorIds.push(...gate.missingFloorIds);
          } else if (!gate.canWriteRecords) {
            isolate(gate.decision === "quarantine_review" ? "待审阅" : "摘要不完整");
            if (gate.decision === "quarantine_review" && !gate.missingFloorIds.length) {
              task.quarantinedDrafts.at(-1).review = result.good.map(({id, text}) => ({id, text}));
            }
            continue;
          }
          const postTaskSrc = buildTaskSrc(
            j,
            task.includeExternalHidden,
            task.excludedExternalFloors,
            task.includedExternalFloors,
          );

          const postTurns = task.backfill && new Map(summaryTurns(j.db, postTaskSrc).map(t => [t.compositeKey, t]));
          for (const output of result.good) {
            const original = group.find((x) => x.primary.id === output.id);
            const currentTurn = original && (postTurns
              ? postTurns.get(original.target.compositeKey)
              : resolveTurnForTarget(j.db, postTaskSrc, original.target));
            if (!currentTurn || (task.backfill && !backfillAccess(j).accepts(currentTurn))) {
              if (original) {
                fail(original.target, "返回前正文发生变化，未提交", lastRaw);
                batchHadError = true;
              }
              continue;
            }
            const cKey = currentTurn.compositeKey;
            if (task.regenerate) {
              const base = findTurnRecord(j.db, currentTurn, branchId);
              const rawMeta = extractRawMetadata(
                currentTurn.raw,
                output.text,
                j.db.settings.timeAnchor ?? "",
              );
              const mergedStructured = {
                time: output.structured?.time || output.time || rawMeta.time || "",
                location: output.structured?.location || output.location || rawMeta.location || "",
                people:
                  output.structured?.people?.length
                    ? output.structured.people
                    : output.people?.length
                      ? output.people
                      : rawMeta.people,
              };
              const detDate = detectStoryDate(
                currentTurn.raw,
                mergedStructured.time ? `${mergedStructured.time} ${output.text}` : output.text,
                j.db.settings.timeAnchor ?? "",
              );
              if (!mergedStructured.time && detDate.value && !detDate.conflict) {
                mergedStructured.time = detDate.value;
              }
              task.drafts ??= [];
              task.drafts = task.drafts.filter(
                (d) => d.sourceId !== currentTurn.primary.id || d.accepted,
              );
              task.drafts.push({
                compositeKey: cKey,
                branchId,
                sourceId: currentTurn.primary.id,
                sourceIds: currentTurn.sourceIds,
                floorRange: [currentTurn.startIndex, currentTurn.endIndex],
                hash: currentTurn.contentVersion,
                recordId: base?.id,
                revision: base?.revision,
                text: output.text,
                structured: mergedStructured,
                rawOutput: lastRaw,
                manual: base?.manual || base?.protected,
                accepted: false,
              });
              markTargetDone(task, original.target);
              upsertDetail(task, {
                compositeKey: cKey,
                sourceId: currentTurn.primary.id,
                recordId: base?.id ?? "",
                index: currentTurn.primary.index,
                floorRange: [currentTurn.startIndex, currentTurn.endIndex],
                turnIndex: currentTurn.turnIndex,
                isOpening: !!currentTurn.isOpening,
                status: "draft",
                time: mergedStructured.time || (base?.date?.value ? formatDateLabel(base.date) : ""),
                location: mergedStructured.location || "",
                people: mergedStructured.people ?? [],
                text: output.text,
                reason: "",
                rawOutput: lastRaw,
              });
              continue;
            }
            const record = upsert(j.db, currentTurn, output.text, {
              branchId,
              method: "api",
              trigger: resolvedTrigger,
              promptVersion,
              structured: output.structured,
              ...(output.toldDate !== undefined ? { toldDate: output.toldDate } : {}),
              ...(output.occurredDate !== undefined ? { occurredDate: output.occurredDate } : {}),
              ...(output.factKind !== undefined ? { factKind: output.factKind } : {}),
              ...(output.targetDateText !== undefined ? { targetDateText: output.targetDateText } : {}),
              ...(output.items !== undefined ? { items: output.items } : {}),
              ...(output.quotes !== undefined ? { quotes: output.quotes } : {}),
              ...(output.epistemic !== undefined ? { epistemic: output.epistemic } : {}),
            });
            if (record) {
              createdRecordIds.add(record.id);
              markTargetDone(task, original.target);
              task.failed = task.failed.filter((x) => x.id !== output.id);
              upsertDetail(task, {
                compositeKey: cKey,
                sourceId: currentTurn.primary.id,
                recordId: record.id,
                index: currentTurn.primary.index,
                floorRange: [currentTurn.startIndex, currentTurn.endIndex],
                turnIndex: currentTurn.turnIndex,
                isOpening: !!currentTurn.isOpening,
                status: "done",
                time:
                  record.structured?.time ||
                  (record.date?.value ? formatDateLabel(record.date) : ""),
                location: record.structured?.location || "",
                people: record.structured?.people ?? [],
                text: record.text,
                reason: "",
                rawOutput: lastRaw,
              });
            } else {
              fail(original.target, "记录已人工保护或退出记忆，未覆盖", lastRaw);
              batchHadError = true;
            }
          }
          log(
            j.db,
            modeLabel,
            `第 ${bIdx + 1}/${totalBatches} 项校验成功 ${result.good.length} 项，待核对 ${result.errors.length} 项`,
          );
          for (const id of result.errors) {
            const orig = group.find((x) => x.primary.id === id);
            fail(orig?.target ?? id, "缺失、重复、空摘要或未匹配目标回合", lastRaw);
            batchHadError = true;
          }
          if (result.unknown.length) log(j.db, "校验", "目标外 ID 已忽略");
        } catch (e) {
          if (epoch !== j.epoch || j.owner !== owner) {
            throw Error("存档已切换，取消旧任务");
          }
          if (isCancelError(e, j, runToken) && !(dispatched && e?.name === "TypeError" && !j.stopped)) {
            // Clean user cancellation (including SillyTavern "Clicked stop button"):
            // DO NOT pollute task.failed with stop-button errors; unwind cleanly!
            j.stopped = true;
            batch.status = "paused";
            batch.error = "";
            break;
          }
          assert();
          if (dispatched) {
            const next = decideBatchAction({ ...attempt, auto: resolvedTrigger === "auto",
              batchSize: group.length, outputBudget: s.outputBudget }, e, budget, Date.now());
            if (next.action === "TRIP_CIRCUIT") blockAutomaticConnection(j, s);
            if (next.pausedReason) {
              j.paused = true;
              task.pausedReason = next.pausedReason;
            }
            if (next.action === "UNCERTAIN" || next.action === "FINAL") {
              const uncertain = next.action === "UNCERTAIN";
              isolate(uncertain ? "请求结果待确认" : "思考预算耗尽", uncertain);
              requestError = uncertain ? e : Object.assign(Error("思考预算耗尽"), {
                code: next.pausedReason, cause: e, summaryError: { code: next.pausedReason, retryable: false },
              });
              break;
            }
            if (next.action === "PAUSE") break;
            if (next.action === "SHRINK") { shrink(); continue; }
            if (next.action === "QUARANTINE") { isolate(next.reasonTag); continue; }
            if (["RETRY_BOOSTED", "RETRY_BACKOFF"].includes(next.action)) {
              limit = Math.min(limit, next.batchSize);
              recovery = { ...next, key: keys[0] };
              pendingInBatch.unshift(...group.map(x => x.target));
              continue;
            }
          }
          batchHadError = true;
          requestError = e;
          batch.error = e.message;
          for (const x of group) fail(x.target, e.message, lastRaw);
          log(j.db, modeLabel, `第 ${bIdx + 1}/${totalBatches} 项失败：${e.message}`);
        }
        if (j.stopped || j.paused || j.runToken !== runToken) break;
        assert();
        if (!batchHadError || task.done.length > prevDoneCount) {
          for (const g of group) processedKeys.add(g.target.compositeKey);
        }
        progress("complete", bIdx + 1, rangeLabel);
        j.onUpdate?.();
      }

      if (j.runToken !== runToken) break;

      finishBatch(task, batch, targetByKey, j.stopped, batchHadError);
      if (j.paused && !j.stopped) {
        task.paused = true;
        break;
      }
    }

    if (j.runToken !== runToken) return;

    const completedBatches = finishQueue(task, isolated, retryItem, j.db, branchId, j.stopped, j.paused);
    if (j.runToken !== runToken) return {status:"stopped"};
    if (j.stopped) {
      j.setTaskState?.({running:false,phase:"",outcome:"stopped"});
      return {status:"stopped"};
    }
    assert();
    const attempt = expectedKey && j.db.settings.autoAttempts?.[expectedKey];
    if (attempt && typeof attempt === "object") attempt.state = requestError ? "review" : task.status;
    progress("save", completedBatches);
    const saveCtx = j.context();
    const metaRef = saveCtx?.chatMetadata;
    const prevMetaEntry = metaRef?.[KEY];
    const prevMetaClone =
      prevMetaEntry === undefined ? undefined : clone(prevMetaEntry);
    if (task.done.length > initialDoneCount && typeof j.syncEntitiesInDb === "function") {
      j.syncEntitiesInDb(j.db, j.db.records.filter((r) => r?.valid !== false));
    }
    try {
      await j.save();
    } catch (error) {
      assert();
      captureFailedSave(j, error, {
        task, initialDoneCount, metaRef, prevMetaEntry, prevMetaClone, beforeTask,
        createdRecordIds, epoch, owner, branchId, start, end, processedKeys, beforeMeta, baseline, targetByKey, expectedKey
      });
      throw error;
    }
    assert();
    clearPendingTaskSaves(j, task.id);
    if (task.status === "done" && (!task.backfill || createdRecordIds.size) &&
        !task.targets.some(t => isSkippedTarget(j.db, branchId, t))) await j.hide();
    assert();
    await j.inject();

    j.setTaskState?.(finalProgress(task, completedBatches, totalBatches, resolvedTrigger, modeLabel));
    return {status:task.status,requestError, ...(task.pausedReason ? { pausedReason: task.pausedReason } : {})};
  } catch (e) {
    if (epoch === j.epoch && owner === j.owner && j.runToken === runToken) {
      if (isCancelError(e, j, runToken)) {
        task.status = "stopped";
        j.setTaskState?.(interruptedProgress(task, resolvedTrigger, modeLabel));
        return;
      }
      task.status = "interrupted";
      j.setTaskState?.(interruptedProgress(task, resolvedTrigger, modeLabel, e));
    }
    throw e;
  } finally {
    if (epoch === j.epoch && j.runToken === runToken) {
      if (task.status === "running") task.status = "interrupted";
      pruneTasks(j.db);
    }
  }
}
