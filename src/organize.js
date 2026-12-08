import * as M from "./model.js";

export async function organize(
  j,
  start = 0,
  end = j.src.length - 1,
  redo = false,
) {
  j.assertWritable();
  j.assertNotBusy?.();
  if (j.busy || j.generation) throw Error("请等待当前任务结束");
  await j.refresh();
  if (
    !Number.isInteger(start) ||
    !Number.isInteger(end) ||
    start < 0 ||
    end < start ||
    end >= j.src.length
  )
    throw Error("楼层范围无效");
  j.db.settings.autoHide = true;
  if (j.db.settings.summaryMode !== "extract")
    return j.batch(start, end, false, redo);
  if (!redo) return j.extractRange(start, end);

  const epoch = j.epoch;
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
      task = {
        id: M.uid(),
        owner: j.owner,
        at: Date.now(),
        targets: [],
        done: [],
        failed: [],
        drafts: [],
        status: "done",
        kind: "extract",
        raw: "",
      };
    for (const source of j.src.filter(
      (s) => s.index >= start && s.index <= end,
    )) {
      const record = j.db.records.find(
        (r) =>
          r.valid &&
          !r.retired &&
          r.sourceId === source.id &&
          r.hash === source.hash,
      );
      if (!record) continue;
      task.targets.push({ id: source.id, hash: source.hash, index: source.index });
      try {
        const text = M.extract(source.raw, rule);
        task.drafts.push({
          recordId: record.id,
          sourceId: source.id,
          hash: source.hash,
          revision: record.revision,
          text,
          manual: !!record.manual,
        });
        task.done.push(source.id);
      } catch (e) {
        task.failed.push({ id: source.id, reason: e.message });
      }
    }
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
    if (epoch === j.epoch) {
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
    if (epoch === j.epoch) j.busy = false;
    j.onUpdate?.();
  }
}

export async function consolidate(j) {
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
