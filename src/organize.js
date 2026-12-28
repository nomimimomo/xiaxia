import * as M from "./model.js";
import { archiveInput, archiveRangeInput } from "./archive.js";
import { singleTurn, runSummaryTask, usesBackfill } from "./tasks.js";
import { auditHiddenRange, verifyScopeFingerprint } from "./external-hidden.js";

export function auditOrganizeRange(j, start, end) {
  const ctx = j?.context?.() ?? {};
  const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
  let resolvedStart = start;
  let resolvedEnd = end;
  if (
    resolvedStart === undefined ||
    resolvedStart === null ||
    resolvedEnd === undefined ||
    resolvedEnd === null
  ) {
    const def =
      typeof j?.windowState === "function" ? j.windowState()?.defaultRange : null;
    const useDefault =
      def &&
      def.hasPending !== false &&
      Number.isInteger(def.start) &&
      Number.isInteger(def.end);
    if (resolvedStart === undefined || resolvedStart === null) {
      resolvedStart = useDefault ? def.start : 0;
    }
    if (resolvedEnd === undefined || resolvedEnd === null) {
      resolvedEnd = useDefault ? def.end : Math.max(0, chat.length - 1);
    }
  }
  return auditHiddenRange(chat, resolvedStart, resolvedEnd, ctx);
}

function assertOrganizeScopeFingerprint(j, start, end, options) {
  const fp = options?.externalHiddenFingerprint;
  if (fp === undefined || fp === null || fp === "") return;
  const ctx = j?.context?.() ?? {};
  const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
  const hasRanges = Array.isArray(options?.ranges) && options.ranges.length > 0;
  const scopeStart = hasRanges
    ? Math.min(...options.ranges.map((r) => r.start))
    : start;
  const scopeEnd = hasRanges
    ? Math.max(...options.ranges.map((r) => r.end))
    : end;
  const expectedAudit =
    typeof fp === "string"
      ? { start: scopeStart, end: scopeEnd, fingerprint: fp }
      : fp;
  if (!verifyScopeFingerprint(chat, expectedAudit, ctx)) {
    const err = Error("选定范围的楼层可见性已发生变化，请重新确认后再整理");
    err.code = "SCOPE_DRIFT";
    throw err;
  }
}

// v1.2 Trigger Separation:
// - Automatic sliding-window rolling (`automatic.js`) exclusively uses the "摘要" (floor) pipeline.
// - All manual range/batch organize & redo operations (`organize`) route through the "总结" (manual)
//   pipeline using RP turn units and full chat history (including hidden floors), unless explicitly
//   invoked with `options.extractOnly === true` to extract existing inline tags without calling a model.
export async function organize(
  j,
  start = 0,
  end = j.src.length - 1,
  redo = false,
  options = {},
) {
  j.assertEnabled?.();
  j.assertWritable();
  j.assertNotBusy?.();
  if (j.busy || j.isMainGenerating?.() || j.generation)
    throw Error("请等待当前任务结束");
  assertOrganizeScopeFingerprint(j, start, end, options);
  // Old single-row UI callers also enter here. Route a single bounded turn
  // straight to the atomic API, before any whole-chat refresh or batch planning.
  if (
    options.single === true &&
    !usesBackfill(options) &&
    options.extractOnly !== true &&
    options.includeExternalHidden === undefined &&
    options.externalHiddenFingerprint === undefined
  ) {
    const ranges = options.ranges?.length ? options.ranges : [{ start, end }];
    if (ranges.length === 1) {
      const range = ranges[0];
      const turn = singleTurn(j.db, j.src, range.start);
      if (range.start >= turn.startIndex && range.end <= turn.endIndex && range.end >= range.start)
        return j.summarizeSingleTurn(turn.compositeKey, { redo, adoptDirectly: !!options.adoptDirectly });
    }
  }
  await j.refresh();
  const hasRanges = Array.isArray(options?.ranges) && options.ranges.length > 0;
  if (!hasRanges) {
    if (
      !Number.isInteger(start) ||
      !Number.isInteger(end) ||
      start < 0 ||
      end < start ||
      end >= j.src.length
    )
      throw Error("楼层范围无效");
  } else {
    for (const r of options.ranges) {
      if (
        !Number.isInteger(r.start) ||
        !Number.isInteger(r.end) ||
        r.start < 0 ||
        r.end < r.start ||
        r.end >= j.src.length
      )
        throw Error("所选批次范围无效");
    }
  }
  // Explicit inline-tag extraction (no model call) ONLY when caller opts in with extractOnly: true
  if (options?.extractOnly === true) {
    if (!redo) {
      if (hasRanges) {
        const minStart = Math.min(...options.ranges.map((r) => r.start));
        const maxEnd = Math.max(...options.ranges.map((r) => r.end));
        return j.extractRange(minStart, maxEnd, { ranges: options.ranges });
      }
      return j.extractRange(start, end);
    }
    return extractRedo(j, start, end, hasRanges ? options.ranges : null);
  }

  // Journal.batch forwards only legacy fields. Keep its pending-save guard here too.
  if (!redo && usesBackfill(options)) {
    if (j.pendingBatch?.start === start && j.pendingBatch.end === end) return j.retryBatchSave();
    const { backfillOrder, tailOrder, recentPriorityCount, maxCallsPerRun } = options;
    const resume = options.resumeBackfill && !hasRanges && start === 0 && end === j.src.length - 1
      ? j.db.tasks.findLast(t => !t.imported && t.owner === j.owner && t.branchId === M.activeBranchId(j.db) &&
          t.backfill?.fullScope && t.pausedReason === "budget_cap" && t.status === "paused" &&
          !t.single && t.backfill.batchSize === (options.batchSize ?? 6))
      : null;
    return runSummaryTask(j, {
      resumeId: resume?.id,
      start, end, ranges: hasRanges ? options.ranges : null, single: options.single === true,
      batchSize: options.batchSize ?? 6, promptKind: options.promptKind ?? "manual",
      backfill: true, backfillOrder, tailOrder, recentPriorityCount, maxCallsPerRun,
      includeExternalHidden: false, externalHiddenFingerprint: options.externalHiddenFingerprint,
    });
  }

  // v1.3: All manual range/batch organize & redo operations go through the unified "总结" pipeline
  // using sequential 1-turn-per-call execution by default (cancels 5/10-turn bundling).
  const hasExplicitMultiBatch =
    Number.isInteger(options?.batchSize) && options.batchSize > 1;
  const runSingle =
    options?.single !== undefined ? !!options.single : !hasExplicitMultiBatch;
  return j.batch(start, end, runSingle, redo, {
    ranges: hasRanges ? options.ranges : null,
    batchSize: options?.batchSize ?? 1,
    trigger: "manual",
    promptKind: options?.promptKind ?? "manual",
    includeExternalHidden: options?.includeExternalHidden,
    externalHiddenFingerprint: options?.externalHiddenFingerprint,
  });
}

async function extractRedo(j, start, end, ranges) {
  const epoch = j.epoch;
  const runToken = j.beginRunToken ? j.beginRunToken() : ++j.runToken;
  j.busy = true;
  j.setTaskState?.({
    running: true,
    kind: "extract",
    phase: "正在按当前规则重做提取草稿…",
    done: 0,
    total: 0,
    failed: 0,
    outcome: "running",
    message: "正在重新提取选定范围的摘要草稿…",
  });
  try {
    const rule = M.clone(j.rule()),
      branchId = M.activeBranchId(j.db),
      task = {
        id: M.uid(),
        owner: j.owner,
        branchId,
        at: Date.now(),
        targets: [],
        done: [],
        doneKeys: [],
        failed: [],
        drafts: [],
        details: [],
        status: "done",
        kind: "extract",
        raw: "",
      };
    const inScope = (idx) =>
      Array.isArray(ranges) && ranges.length
        ? ranges.some((r) => idx >= r.start && idx <= r.end)
        : idx >= start && idx <= end;
    for (const source of j.src.filter((s) => inScope(s.index))) {
      if (j.runToken !== runToken) break;
      const record = j.db.records.find(
        (r) =>
          r.valid &&
          !r.retired &&
          (r.branchId ?? M.DEFAULT_BRANCH_ID) === branchId &&
          r.sourceId === source.id &&
          (r.hash === source.hash || r.primaryHash === source.hash),
      );
      if (!record) continue;
      const cKey = record.compositeKey ?? M.makeCompositeKey(source.id, record.hash, branchId);
      task.targets.push({
        id: source.id,
        hash: record.hash,
        branchId,
        compositeKey: cKey,
        index: source.index,
      });
      try {
        const extractedRaw = M.extract(source.raw, rule);
        const parsed = M.parseStructuredSummary(extractedRaw, record.date?.value ?? "");
        task.drafts.push({
          compositeKey: cKey,
          branchId,
          recordId: record.id,
          sourceId: source.id,
          hash: record.hash,
          revision: record.revision,
          text: parsed.text || extractedRaw,
          structured: {
            time: parsed.time,
            location: parsed.location,
            people: parsed.people,
          },
          manual: !!record.manual,
        });
        task.done.push(source.id);
        task.doneKeys.push(cKey);
        task.details.push({
          compositeKey: cKey,
          sourceId: source.id,
          recordId: record.id,
          index: source.index,
          status: "draft",
          time: parsed.time,
          location: parsed.location,
          people: parsed.people,
          text: parsed.text || extractedRaw,
          reason: "",
        });
      } catch (e) {
        task.failed.push({ id: source.id, hash: record.hash, branchId, compositeKey: cKey, reason: e.message });
        task.details.push({
          compositeKey: cKey,
          sourceId: source.id,
          recordId: record.id,
          index: source.index,
          status: "failed",
          time: "",
          location: "",
          people: [],
          text: "",
          reason: e.message,
        });
      }
    }
    if (j.runToken !== runToken) return;
    if (!task.targets.length) throw Error("选定范围没有可重做的已有摘要");
    task.status = task.failed.length ? "partial" : "done";
    j.db.tasks.push(task);
    await j.save();
    j.setTaskState?.({
      running: false,
      kind: "extract",
      phase: "",
      done: task.done.length,
      total: task.targets.length,
      failed: task.failed.length,
      outcome: task.failed.length
        ? task.done.length
          ? "partial"
          : "empty"
        : "success",
      message: task.done.length
        ? `重做提取完成：已生成 ${task.done.length} 份摘要草稿${task.failed.length ? `，另有 ${task.failed.length} 楼未匹配` : ""}，请在下方审阅采用。`
        : "选定范围均未匹配到新摘要，原摘要保持不变。",
    });
  } catch (e) {
    if (epoch === j.epoch && j.runToken === runToken) {
      j.setTaskState?.({
        running: false,
        kind: "extract",
        phase: "",
        outcome: "error",
        message: "重做提取失败：" + e.message,
      });
    }
    throw e;
  } finally {
    if (epoch === j.epoch && j.runToken === runToken) j.busy = false;
    j.onUpdate?.();
  }
}

export function pendingBuckets(db, period) {
  const branch = M.activeBranchId(db);
  const existing = db.archives.filter(a => !a.imported && (a.branchId ?? M.DEFAULT_BRANCH_ID) === branch && a.period === period);
  if (!db.records.some(r => M.contextEligible(db, r, { allowRetired: true }) &&
      !r.date?.conflict && r.date?.value?.startsWith(period))) return [];
  return archiveInput(db, period, { isGroup: true }).buckets.flatMap(input => {
    const old = existing.find(a => a.scopeKey === input.scopeKey);
    if (old?.manual || old?.protected || old?.manualLock) return [];
    if (old?.valid && !old.needsUpdate && !old.dirty && old.sources?.length === input.sources.length &&
        old.sources.every((s,i) => s.id === input.sources[i].id && s.revision === input.sources[i].revision)) return [];
    return [{ ...input, id: old?.id }];
  });
}

export function stalePeriods(db, src, isGroup = false) {
  const now = M.currentStoryDate(db, src);
  const number = (v) => Number(v.slice(0, 4)) * 12 + Number(v.slice(5, 7) || 1);
  const branchId = M.activeBranchId(db);
  const periods = [...new Set(db.records.filter((r) => !r.imported && r.valid &&
    (r.branchId ?? M.DEFAULT_BRANCH_ID) === branchId && r.date?.value?.length >= 4 && !r.date.conflict && !r.date.anchorInvalid)
    .map((r) => r.date.value.length === 4 || (now && number(now) - number(r.date.value) >= db.settings.yearAge)
      ? r.date.value.slice(0, 4) : r.date.value.slice(0, 7)))].sort();
  return periods.filter((period) => {
    if (isGroup) return pendingBuckets(db, period).length > 0;
    const old = db.archives.find((a) => !a.imported && (a.branchId ?? M.DEFAULT_BRANCH_ID) === branchId && a.period === period);
    return !old?.manual && !old?.protected && (!old?.valid || old.needsUpdate);
  });
}

export async function consolidate(j) {
  j.assertEnabled?.();
  j.assertWritable();
  j.assertNotBusy?.();
  const epoch = j.epoch, owner = j.owner;
  const token = j.beginRunToken ? j.beginRunToken() : ++j.runToken;
  j.busy = true;
  j.stopped = false;
  let created = 0;
  try {
    await j.refresh();
    if (epoch !== j.epoch || token !== j.runToken) return;
    const ctx = j.context?.() ?? {};
    const isGroup = !!(ctx.isGroup || j.db.isGroup || (ctx.groupId != null && ctx.groupId !== ""));
    const periods = stalePeriods(j.db, j.src, isGroup);
    const jobs = periods.flatMap(period => isGroup
      ? pendingBuckets(j.db, period).map(({ scopeKey }) => ({ period, scopeKey }))
      : [{ period }]);
    if (!periods.length) {
      j.setTaskState?.({ running: false, kind: "consolidate", outcome: "empty", phase: "", message: "没有待更新的可靠剧情阶段；已有最新总结、受保护或日期待确认。" });
      return;
    }
    j.setTaskState?.({ running: true, kind: "consolidate", outcome: "running", done: 0, total: jobs.length, failed: 0 });
    for (const { period, scopeKey } of jobs) {
      if (j.stopped || token !== j.runToken || epoch !== j.epoch) break;
      j.setTaskState?.({ phase: "正在整理 " + period, message: "正在生成阶段总结草稿…" });
      const metadata = { period };
      const draft = !isGroup ? await j.archive(period, { parentToken: token })
        : await j._archiveDraft(() => {
          const input = pendingBuckets(j.db, period).find(b => b.scopeKey === scopeKey);
          if (!input) throw Error("Archive scope changed");
          Object.assign(metadata, { scopeKey, scopeKind: input.scopeKind, knownBy: input.knownBy,
            dirty: false, dirtyReason: null, dirtyFloors: [], dirtyRecordIds: [], needsUpdate: false, errata: [] });
          return input;
        }, metadata, { parentToken: token });
      if (j.stopped || token !== j.runToken || epoch !== j.epoch) break;
      j.db.archiveDrafts ??= [];
      j.db.archiveDrafts = j.db.archiveDrafts.filter((x) => x.id !== draft.id);
      j.db.archiveDrafts.push(draft);
      await j.save();
      created++;
      j.onUpdate?.();
    }
    if (epoch === j.epoch && token === j.runToken) j.setTaskState?.({ running: false, outcome: j.stopped ? "stopped" : "success", phase: "", done: created, message: "阶段总结已生成 " + created + " 份草稿，请审阅采用。" });
  } catch (e) {
    if (epoch === j.epoch && token === j.runToken) j.setTaskState?.({ running: false, outcome: e.isCancelled ? "stopped" : "error", phase: "", message: "阶段总结未完成：" + e.message });
    if (!e.isCancelled) throw e;
  } finally {
    if (epoch === j.epoch && owner === j.owner && token === j.runToken) {
      j.busy = false;
      if (j.taskState?.running) j.taskState.running = false;
      try { if (!j.isMainGenerating?.()) j.context().activateSendButtons?.(); }
      finally { j.onUpdate?.(); }
    }
  }
}

export async function consolidateRange(j, options = {}) {
  return j._archiveDraft(() => archiveRangeInput(j.db, j.src, options), { kind: "range" }, { saveDraft: true });
}
