import * as M from "./model.js";

export async function organize(
  j,
  start = 0,
  end = j.src.length - 1,
  redo = false,
) {
  j.assertWritable();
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
  j.onUpdate?.();
}

export async function consolidate(j) {
  j.assertWritable();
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
  for (const period of periods) {
    if (epoch !== j.epoch) throw Error("聊天已切换，停止整理");
    const old = db.archives.find((a) => a.period === period);
    if (old?.manual || old?.protected) continue;
    if (old?.valid && !old.needsUpdate) continue;
    const draft = await j.archive(period);
    if (epoch !== j.epoch) throw Error("聊天已切换");
    db.archiveDrafts ??= [];
    db.archiveDrafts = db.archiveDrafts
      .filter((x) => x.id !== draft.id)
      .slice(-19);
    db.archiveDrafts.push(draft);
    await j.save();
    j.onUpdate?.();
  }
}
