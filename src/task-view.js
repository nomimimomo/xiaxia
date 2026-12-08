import * as M from "./model.js";
import { formatDateLabel } from "./time.js";
import { organize, consolidate } from "./organize.js";
import { E, disclosure } from "./ui-dom.js";

export function taskView(ui, p) {
  const j = ui.j,
    db = j.db,
    s = db.settings;

  const pendingCount = M.pending(db, j.src).length;
  const summarySection = E("section");
  summarySection.append(
    E("h2", "日常整理"),
    E(
      "p",
      pendingCount
        ? `当前有 ${pendingCount} 楼待整理${j.busy ? " · 正在处理…" : ""}`
        : `全部有效楼层均已整理${j.busy ? " · 正在处理…" : ""}`,
    ),
    E(
      "small",
      s.summaryMode === "extract"
        ? "当前为「正文提取」：整理摘要不调用模型，整理成总结会调用所选连接。摘要核验保存成功后自动隐藏近期窗口外的旧楼层，原文始终保留。"
        : "整理摘要和整理成总结会使用「设置」中所选连接；已有有效摘要默认不重复生成。保存核验成功后自动隐藏近期窗口外旧楼层，原文始终保留。",
      "sj-help",
    ),
  );

  const actions = E("div", undefined, "sj-primary-actions");
  const locked = j.busy || j.generation;
  ui.button(actions, "整理摘要", () => organize(j, 0, j.src.length - 1)).disabled =
    locked || !j.src.length;
  ui.button(actions, "整理成总结", () => consolidate(j)).disabled =
    locked || !db.records.some((r) => r.valid);
  summarySection.append(actions);

  const ts = j.taskState;
  if (j.generation && !j.busy) {
    const genBox = E("div", undefined, "sj-task-status");
    genBox.dataset.outcome = "running";
    genBox.append(
      E("p", "当前检测到酒馆正文正在生成中，整理按钮已暂停。若正文已结束但按钮仍被锁定，可点击下方解除等待状态。"),
    );
    ui.button(genBox, "解除等待状态", () => j.forceUnlockTask());
    summarySection.append(genBox);
  } else if (ts && ts.outcome !== "idle" && ts.message) {
    const statusBox = E("div", undefined, "sj-task-status");
    statusBox.dataset.outcome = ts.outcome;
    const title =
      ts.outcome === "running"
        ? ts.phase || "正在执行整理…"
        : ts.outcome === "success"
          ? "整理已完成"
          : ts.outcome === "partial"
            ? "部分完成"
            : ts.outcome === "empty"
              ? "本次未新增摘要"
              : ts.outcome === "stopped"
                ? "任务已停止"
                : "整理遇到问题";
    statusBox.append(E("strong", title), E("p", ts.message));
    const ctrlRow = E("div", undefined, "sj-inline-row");
    if (j.busy) {
      const stopBtn = ui.button(ctrlRow, "停止整理", () => {
        j.stopped = true;
        j.setTaskState({
          phase: "正在停止，等待当前请求结束…",
          message: "已发出停止指令；若连接长时间无响应，可点击「强制解除锁定」。",
        });
      });
      stopBtn.className = "sj-btn-accent";
      if (j.stopped) {
        ui.button(ctrlRow, "强制解除锁定", () => j.forceUnlockTask());
      }
    } else {
      ui.button(ctrlRow, "知道了", () => j.clearTaskFeedback());
    }
    statusBox.append(ctrlRow);
    summarySection.append(statusBox);
  } else if (j.busy) {
    const stopRow = E("div", undefined, "sj-inline-row");
    const stopBtn = ui.button(stopRow, "停止整理", () => {
      j.stopped = true;
    });
    stopBtn.className = "sj-btn-accent";
    ui.button(stopRow, "强制解除锁定", () => j.forceUnlockTask());
    summarySection.append(stopRow);
  }
  p.append(summarySection);

  // 摘要方式三选一（无“界面显示多少层摘要”）
  const modeBox = disclosure(p, "摘要方式（三选一）");
  const mode = ui.select(modeBox, "摘要方式", s.summaryMode ?? "extract", [
    ["extract", "正文提取（读取正文已有摘要，不调用 API）"],
    ["auto", "自动摘要（正文正常完成后调用所选 API）"],
    ["manual", "手动摘要（仅在点击整理按钮时调用 API）"],
  ]);
  modeBox.append(
    E(
      "small",
      "三种方式共用同一套手账记录，切换方式不清除已有摘要；正文提取失败不会自动转付费 API。",
      "sj-help",
    ),
  );
  ui.button(modeBox, "保存摘要方式", () =>
    j.change(() => {
      s.summaryMode = mode.value;
      s.autoExtract = mode.value === "extract";
    }, "切换摘要方式"),
  );

  // 辅助操作（折叠收起，不与主按钮平铺）
  const rangeBox = disclosure(p, "指定楼层范围与重做");
  const from = ui.field(rangeBox, "起始楼层", 0, "number");
  const to = ui.field(
    rangeBox,
    "结束楼层",
    Math.max(0, j.src.length - 1),
    "number",
  );
  from.min = "0";
  to.min = "0";
  const rangeRow = E("div", undefined, "sj-inline-row");
  ui.button(rangeRow, "整理指定范围", () =>
    organize(j, Number(from.value), Number(to.value), false),
  ).disabled = j.busy || !j.src.length;
  ui.button(rangeRow, "重做范围已有摘要", () =>
    organize(j, Number(from.value), Number(to.value), true),
  ).disabled = j.busy || !j.src.length;
  rangeBox.append(
    rangeRow,
    E(
      "small",
      "重做会先存成草稿，由你确认采用后再替换旧摘要，不直接覆盖人工编辑内容。",
      "sj-help",
    ),
  );

  const pickBox = disclosure(p, "批量选择参与整理的楼层");
  pickBox.append(
    E(
      "small",
      "除在「记忆」页长按楼层多选外，也可在此批量排除或恢复指定楼层参与整理（不删除原始聊天）。",
      "sj-help",
    ),
  );
  ui.button(pickBox, "打开楼层选择器", () => ui.selectSources(pickBox));

  // 总结草稿审核区
  for (const draft of db.archiveDrafts ?? []) {
    const card = E("section", undefined, "sj-draft");
    card.append(E("h3", `${formatDateLabel(draft.period)} · 总结草稿`));
    ui.draft(card, draft.text, () => j.adoptArchive(draft));
    ui.button(card, "丢弃草稿", () =>
      j.change(() => {
        db.archiveDrafts = (db.archiveDrafts ?? []).filter(
          (x) => x.id !== draft.id,
        );
      }, "丢弃总结草稿"),
    );
    p.append(card);
  }

  // 最近整理任务进度、重试与重做草稿
  if (db.tasks?.length) {
    const tasksSection = E("section");
    tasksSection.append(E("h2", "整理任务记录"));
    for (const task of [...db.tasks].reverse()) {
      const statusText =
        task.status === "done"
          ? "已完成"
          : task.status === "running"
            ? "整理中"
            : task.status === "stopped"
              ? "已停止"
              : "待继续";
      const d = disclosure(
        tasksSection,
        `${statusText} · ${task.done.length}/${task.targets.length}${task.failed.length ? ` · ${task.failed.length} 项失败` : ""}`,
        task.status !== "done" || (task.drafts ?? []).some((x) => !x.accepted),
      );
      if (task.failed.length) {
        d.append(
          E(
            "p",
            task.failed.map((f) => f.reason).join("；"),
            "sj-help",
          ),
        );
      }
      if (task.status !== "done" && task.kind !== "extract" && !j.busy) {
        ui.button(
          d,
          task.failed.length ? "重试未完成项" : "继续整理",
          () => j.resumeTask(task.id, true),
        );
      }
      for (const draft of (task.drafts ?? []).filter((x) => !x.accepted)) {
        const card = E("article", undefined, "sj-entry");
        card.append(E("p", draft.text, "sj-narrative"));
        ui.button(card, "采用这条重做摘要", () =>
          j.adoptSummaryDraft(task.id, draft.sourceId),
        );
        d.append(card);
      }
      const logBox = disclosure(d, "查看处理详情");
      logBox.append(E("pre", task.raw || "没有额外模型返回内容"));
    }
    p.append(tasksSection);
  }

  const recovery = disclosure(p, "恢复插件隐藏的正文");
  recovery.append(
    E(
      "small",
      "仅恢复由往事手账自动隐藏的楼层，不改变你自己在酒馆中手动隐藏的消息。",
      "sj-help",
    ),
  );
  ui.button(recovery, "恢复全部插件隐藏的正文", () => j.restoreAllHidden());
}
