import * as M from "./model.js";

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
    j.db.tasks = j.db.tasks.slice(-2);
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

export async function consolidate(j) {
  j.assertEnabled?.();
  j.assertWritable();
  j.assertNotBusy?.();
  await j.refresh();
  const db = j.db,
    epoch = j.epoch,
    now = M.currentStoryDate(db, j.src),
    number = (v) => Number(v.slice(0, 4)) * 12 + Number(v.slice(5, 7) || 1);
  const periods = [
    ...new Set(
      db.records
        .filter(
          (r) =>
            r.valid &&
            r.date?.value?.length >= 4 &&
            !r.date.conflict &&
            !r.date.anchorInvalid,
        )
        .map((r) => {
          if (r.date.value.length === 4) return r.date.value;
          return now && number(now) - number(r.date.value) >= db.settings.yearAge
            ? r.date.value.slice(0, 4)
            : r.date.value.slice(0, 7);
        }),
    ),
  ].sort();
  if (!periods.length) throw Error("尚未识别到可靠剧情时间，请先整理摘要");

  const pendingPeriods = periods.filter((period) => {
    const old = db.archives.find((a) => a.period === period);
    if (old?.manual || old?.protected) return false;
    if (old?.valid && !old.needsUpdate) return false;
    return true;
  });
  if (!pendingPeriods.length) {
    j.setTaskState?.({
      running: false,
      kind: "consolidate",
      phase: "",
      done: 0,
      total: 0,
      failed: 0,
      outcome: "empty",
      message: "所有已识别的剧情阶段均已有最新总结或处于保护状态，无需重新整理。",
    });
    return;
  }

  let created = 0;
  const runToken = j.beginRunToken ? j.beginRunToken() : ++j.runToken;
  j.stopped = false;
  j.setTaskState?.({
    running: true,
    kind: "consolidate",
    phase: `正在整理阶段总结（0/${pendingPeriods.length}）…`,
    done: 0,
    total: pendingPeriods.length,
    failed: 0,
    outcome: "running",
    message: `准备整理 ${pendingPeriods.length} 个剧情阶段…`,
  });
  try {
    for (let i = 0; i < pendingPeriods.length; i++) {
      if (j.stopped || j.runToken !== runToken) break;
      const period = pendingPeriods[i];
      if (epoch !== j.epoch) throw Error("聊天已切换，停止整理");
      j.setTaskState?.({
        running: true,
        kind: "consolidate",
        phase: `正在整理 ${period}（${i + 1}/${pendingPeriods.length}）…`,
        done: created,
        total: pendingPeriods.length,
        outcome: "running",
        message: `正在生成 ${period} 的阶段总结草稿…`,
      });
      const draft = await j.archive(period);
      if (j.stopped || j.runToken !== runToken) break;
      if (epoch !== j.epoch) throw Error("聊天已切换");
      db.archiveDrafts ??= [];
      db.archiveDrafts = db.archiveDrafts
        .filter((x) => x.id !== draft.id)
        .slice(-19);
      db.archiveDrafts.push(draft);
      await j.save();
      created++;
      j.onUpdate?.();
    }
    if (j.stopped || j.runToken !== runToken) {
      j.setTaskState?.({
        running: false,
        kind: "consolidate",
        phase: "",
        done: created,
        total: pendingPeriods.length,
        outcome: "stopped",
        message: `已取消阶段总结（已生成 ${created} 份草稿），任务锁已释放。`,
      });
      return;
    }
    j.setTaskState?.({
      running: false,
      kind: "consolidate",
      phase: "",
      done: created,
      total: pendingPeriods.length,
      failed: 0,
      outcome: "success",
      message: `阶段总结草稿已生成（共 ${created} 份），请在下方审阅并采用。`,
    });
  } catch (e) {
    if (epoch === j.epoch) {
      if (e?.isCancelled || j.stopped || /clicked stop button|已取消/i.test(String(e?.message ?? ""))) {
        j.setTaskState?.({
          running: false,
          kind: "consolidate",
          phase: "",
          done: created,
          total: pendingPeriods.length,
          outcome: "stopped",
          message: `已取消阶段总结（已生成 ${created} 份草稿），任务锁已释放。`,
        });
        return;
      }
      j.setTaskState?.({
        running: false,
        kind: "consolidate",
        phase: "",
        done: created,
        total: pendingPeriods.length,
        outcome: "error",
        message: "整理成总结未完成：" + e.message,
      });
    }
    throw e;
  }
}
