import { stepBatchController, createBatchControllerState, classifyBatchError, decideBatchRecovery, isSkippedTarget, sleepWithAbort } from "./batch-resilience.js";
import { classifySummaryError } from "./summary-channel.js";
import { makeCompositeKey } from "./model.js";
import { isTargetDone, upsertDetail } from "./task-prompt.js";
import { advanceBackfillBudget } from "./backfill-planner.js";

export function createBudget(task, cap = task.backfill?.maxCallsPerRun) {
  if (!task.backfill || cap == null) return null;
  return { callsRemaining: Number.isSafeInteger(cap) && cap > 0 ? cap : 0, maxCallsPerRun: cap };
}

export function spendCall(budget) {
  return budget && advanceBackfillBudget(budget);
}

// All decisions here are local to the current request group.
export function decideBatchAction(state, error, budget, nowMs) {
  const info = classifyBatchError(error, { wasDispatched: true, nowMs });
  const classified = classifySummaryError(error);
  const summary = classified.uncertain ? classified : error.summaryError ?? classified;
  const uncertain = { action: "UNCERTAIN", pausedReason: summary.code ?? "uncertain_in_flight" };
  if (summary.uncertain || error.uncertain || ["TIMEOUT_CLIENT","TIMEOUT_GATEWAY"].includes(summary.code))
    return uncertain;
  if (summary.code === "REASONING_EXHAUSTED") {
    const base = Number(state.outputBudget) || 1200;
    if (!state.boosted && base < 8192 && !error.pendingSave) {
      if (budget?.callsRemaining === 0) return { action: "PAUSE", pausedReason: "budget_cap" };
      const nextMaxTokens = Math.min(8192, Math.max(2048, base * 2, Number(error.suggestedMaxTokens) || 0));
      return { ...state, action: "RETRY_BOOSTED", boosted: true, nextMaxTokens };
    }
    if (budget && (state.batchSize ?? 1) > 1 && base < 4096 && !error.pendingSave) {
      if (budget.callsRemaining === 0) return { action: "PAUSE", pausedReason: "budget_cap" };
      return { action: "SHRINK" };
    }
    return { action: "FINAL", pausedReason: "REASONING_EXHAUSTED_FINAL" };
  }
  const next = decideBatchRecovery(state, { ...error, summaryError: summary, message: error.message,
    nowMs, timeout: error.code === "ETIMEDOUT" || error.timeout },
    budget ? { ...budget, callsUsed: budget.maxCallsPerRun - budget.callsRemaining } : {});
  if (next.action === "TRIP_CIRCUIT") return { ...next, pausedReason: "connection_blocked" };
  if (info.kind === "uncertain_in_flight" && error.executed !== false && next.reasonTag !== "CORS")
    return uncertain;
  if (["RATE_LIMITED", "NETWORK_OR_CORS"].includes(summary.code) && !error.pendingSave &&
      error.executed !== true && !(state.auto && (summary.code === "RATE_LIMITED" || info.kind === "rate_limit"))) {
    if (next.action === "STOP_BUDGET_EXHAUSTED" || next.action === "DEFER_RUN")
      return { action: "PAUSE", pausedReason: next.action === "DEFER_RUN" ? "rate_limited" : "budget_cap" };
    return next;
  }
  if (info.shouldHalveBatch || /^(length|max_tokens)$/i.test(error.finishReason)) return { action: "SHRINK" };
  return { action: "STOP" };
}

export async function waitBackoff(ms, race) {
  const controller = new AbortController();
  try { await race(sleepWithAbort(ms, controller.signal)); }
  finally { controller.abort(); }
}

export function prepareBatches(task, eligible, branchId, s) {
  if (!Array.isArray(task.batches) || !task.batches.length) {
    const bSize = task.single ? 1 : Math.max(1, Math.min(50, Number(s.batch) || 1));
    const remaining = task.targets.filter((t) => eligible(t) && !isTargetDone(task, t));
    task.batches = [];
    for (let i = 0; i < remaining.length; i += bSize) {
      const slice = remaining.slice(i, i + bSize);
      task.batches.push({
        batchIndex: task.batches.length,
        startIndex: slice[0].startIndex ?? slice[0].index,
        endIndex: slice.at(-1).endIndex ?? slice.at(-1).index,
        targetKeys: slice.map(
          (x) => x.compositeKey ?? makeCompositeKey(x.id, x.hash, branchId),
        ),
        status: "pending",
        doneCount: 0,
        failedCount: 0,
        error: "",
      });
    }
  }
}

export function finishBatch(task, batch, targetByKey, stopped, batchHadError) {
  const batchDone = batch.targetKeys.filter((k) => {
    const t = targetByKey.get(k);
    return t && isTargetDone(task, t);
  }).length;
  batch.doneCount = batchDone;
  batch.failedCount = batch.targetKeys.length - batchDone;
  if (task.pausedReason) {
    batch.status = "paused";
    batch.failedCount = batch.targetKeys.filter(k => task.failed.some(f => f.compositeKey === k)).length;
  } else if (batchDone === batch.targetKeys.length) {
    batch.status = "done";
  } else if (stopped) {
    batch.status = "paused";
  } else if (batchHadError || batch.failedCount > 0) {
    batch.status = "failed";
  } else {
    batch.status = "paused";
  }
}

export function finishQueue(task, isolated, retryItem, db, branchId, stopped, paused) {
  // A cancelled or rejected retry must not erase an earlier uncertain request.
  if (isolated.length && !stopped) {
    const replaced = new Set(task.doneKeys);
    for (const item of [...(task.uncertainBatches ?? []), ...(task.quarantinedDrafts ?? [])]) {
      if (!isolated.includes(item)) for (const key of item.keys) replaced.add(key);
    }
    for (const name of ["uncertainBatches", "quarantinedDrafts"]) {
      if (!task[name]?.length) continue;
      task[name] = task[name].filter(item => !isolated.includes(item) ||
        (retryItem && item !== retryItem) || !item.keys.every(key => replaced.has(key)));
    }
  }
  const completedBatches = task.batches.filter((b) => b.status === "done").length;
  task.status = stopped
    ? "stopped"
    : paused
      ? "paused"
      : task.failed.length || task.uncertainBatches?.length || task.quarantinedDrafts?.length ||
        task.targets.some(t => !isTargetDone(task, t) && !isSkippedTarget(db, branchId, t))
        ? "partial"
        : "done";

  return completedBatches;
}

export function finalProgress(task, completedBatches, totalBatches, resolvedTrigger, modeLabel) {
  const failSummary = task.failed.length
    ? [...new Set(task.failed.map((f) => f.reason))].join("；")
    : "";
  return {
    running: false,
    kind: resolvedTrigger === "auto" ? "summary" : "manual_summary",
    batchCurrent: completedBatches,
    batchTotal: totalBatches,
    floorRange: "",
    phase: "",
    done: task.done.length,
    total: task.targets.length,
    failed: task.failed.length,
    outcome:
      task.status === "done"
        ? "success"
        : task.status === "paused"
          ? "paused"
          : task.status === "stopped"
            ? "stopped"
            : task.done.length > 0
              ? "partial"
              : "error",
    message: task.uncertainBatches?.length && task.status === "paused"
      ? "请求可能已执行，队列已暂停。请先核对结果，再决定是否重试。"
      : task.pausedReason === "REASONING_EXHAUSTED_FINAL"
      ? "思考预算耗尽，队列已暂停。请调整输出预算或模型后再继续。"
      : task.status === "done"
        ? task.regenerate
          ? `重新摘完成：已生成 ${task.done.length} 份摘要草稿，请在下方审阅并确认采用。`
          : `${modeLabel}完成：共完成 ${completedBatches}/${totalBatches} 批（${task.done.length} 回合），已通过保存读回核验。`
        : task.status === "paused"
          ? `已暂停批量任务：已完成 ${completedBatches}/${totalBatches} 批（${task.done.length}/${task.targets.length} 回合），结果已保存，可随时从下一批继续。`
          : task.status === "stopped"
            ? `已取消/停止${modeLabel}：本次已完成 ${task.done.length}/${task.targets.length} 回合，任务锁已释放。`
            : `${modeLabel}结束：成功 ${task.done.length} 回合，失败 ${task.failed.length} 回合（${failSummary || "请查看处理详情"}），可直接从失败批次断点续跑。`,
  };
}

export function createFailureRecorder(task, branchId) {
  return (targetOrId, reason, rawOutput = "") => {
    const id = typeof targetOrId === "string" ? targetOrId : targetOrId.id;
    const hash = typeof targetOrId === "object" ? targetOrId.hash : "";
    const targetObj =
      typeof targetOrId === "object"
        ? targetOrId
        : task.targets.find((x) => x.id === id);
    const index = targetObj?.index ?? null;
    const floorRange =
      targetObj?.startIndex != null && targetObj?.endIndex != null
        ? [targetObj.startIndex, targetObj.endIndex]
        : index != null
          ? [index, index]
          : null;
    const compositeKey = makeCompositeKey(id, hash, branchId);
    task.failed = task.failed.filter((x) => x.id !== id);
    task.failed.push({ id, hash, branchId, compositeKey, index, reason });
    upsertDetail(task, {
      compositeKey,
      sourceId: id,
      index,
      floorRange,
      turnIndex: targetObj?.turnIndex,
      isOpening: !!targetObj?.isOpening,
      status: "failed",
      time: "",
      location: "",
      people: [],
      text: "",
      reason,
      rawOutput: rawOutput ? String(rawOutput).slice(0, 12000) : "",
    });
  };
}

export function resetPending(task, retryItem, isolated) {
  task.requeueFloorIds = [];
  task.failed = (task.failed ?? []).filter(f => retryItem ? !retryItem.keys.includes(f.compositeKey) :
    task.backfill && isolated.some(item => item.keys.includes(f.compositeKey)));
  task.paused = false;
  for (const b of task.batches ?? []) {
    if (b.status !== "done") {
      b.status = "pending";
      b.error = "";
    }
  }
}

export function batchProgress(task, resolvedTrigger, modeLabel, stage, batchCurrent, rangeLabel = "") {
  const totalBatches = task.batches.length;
  const state = { running: true, kind: resolvedTrigger === "auto" ? "summary" : "manual_summary",
    batchCurrent, batchTotal: totalBatches, floorRange: rangeLabel, done: task.done.length,
    total: task.targets.length, failed: task.failed.length, outcome: "running" };
  if (stage === "prepare") return { ...state,
    phase: `正在准备${modeLabel}（共 ${totalBatches} 批，${task.targets.length} 回合）…`,
    message: `正在准备处理 ${task.targets.length} 个回合（共 ${totalBatches} 批）…`,
  };
  if (stage === "request") return { ...state,
    phase: `正在${modeLabel}第 ${batchCurrent}/${totalBatches} 批（第 ${rangeLabel} 楼）…`,
    message: `正在请求模型处理第 ${batchCurrent}/${totalBatches} 批（第 ${rangeLabel} 楼，已完成 ${task.done.length}/${task.targets.length} 回合）…`,
  };
  if (stage === "complete") return { ...state,
    phase: `已完成第 ${batchCurrent}/${totalBatches} 批（${task.done.length}/${task.targets.length}），待结束统一保存…`,
  };
  if (stage === "save") return { ...state,
    phase: `正在保存并读回核验（${task.done.length}/${task.targets.length}）…`,
  };
}

export function interruptedProgress(task, trigger, label, error) {
  return { running: false, kind: trigger === "auto" ? "summary" : "manual_summary",
    phase: "", done: task.done.length, total: task.targets.length, failed: task.failed.length,
    outcome: error ? "error" : "stopped",
    message: error ? label + "中断：" + error.message :
      "已取消当前" + label + "任务并释放锁定（已完成 " + task.done.length + "/" + task.targets.length + " 回合）。" };
}

export function isolateGroup(task, group, reason, uncertain, raw, fail) {
  const list = uncertain ? (task.uncertainBatches ??= []) : (task.quarantinedDrafts ??= []);
  list.push({ keys: group.map(g => g.target.compositeKey),
    floorRange: [group[0].startIndex, group.at(-1).endIndex],
    floorIds: group.flatMap(g => g.sources.map(s => s.index)), reason, raw });
  for (const x of group) fail(x.target, reason, raw);
}

export function smallerGroup(batchSize) {
  return stepBatchController(createBatchControllerState({ batchSize }),
    { type: "BATCH_TRUNCATED_OR_OVERFLOW" });
}
