import * as M from "./model.js";
import { formatDateLabel } from "./time.js";
import { unarchivedRecords } from "./important-dates.js";
import { organize, consolidate } from "./organize.js";
import { computeBatchChunks, formatTaskDetails } from "./tasks.js";
import { E, disclosure } from "./ui-dom.js";

function renderStructuredDetails(parent, task, db) {
  const items = formatTaskDetails(task, db);
  if (!items.length) {
    parent.append(E("p", "本次任务暂无可展示的处理记录。", "sj-help"));
    return;
  }
  const list = E("div", undefined, "sj-detail-list");
  for (const item of items) {
    const card = E("article", undefined, "sj-detail-card");
    const floorLabel =
      item.index !== null && item.index !== undefined
        ? `第 ${item.index} 楼`
        : "目标楼层";
    const head = E("div", undefined, "sj-detail-head");
    head.append(
      E("strong", floorLabel),
      E("span", item.statusLabel, "sj-badge"),
    );
    card.append(head);

    if (item.status === "failed") {
      card.append(
        E("p", `失败原因：${item.reason || "处理未完成"}`, "sj-help"),
      );
    } else {
      const grid = E("div", undefined, "sj-detail-grid");
      const addField = (label, value) => {
        const row = E("div", undefined, "sj-detail-field");
        row.append(E("small", label), E("span", value));
        grid.append(row);
      };
      addField("时间", item.time || "待确认");
      addField("地点", item.location || "未提及");
      addField(
        "人物",
        item.people?.length ? item.people.join("、") : "未提及",
      );
      card.append(grid);
      const bodyWrap = E("div", undefined, "sj-detail-body");
      bodyWrap.append(
        E("small", "摘要内容"),
        E("p", item.text || "（无摘要正文）", "sj-narrative"),
      );
      card.append(bodyWrap);
    }
    list.append(card);
  }
  parent.append(list);
}

export function taskView(ui, p) {
  const j = ui.j,
    db = j.db,
    s = db.settings;

  const winState = j.windowState();
  const pendingCount = winState.defaultRange.pendingCount;
  const thresholdM = Math.max(1, Number(s.consolidateThreshold ?? 20));
  const unarchivedCount = unarchivedRecords(db).length;
  const generating = j.isMainGenerating();
  const activeBranch = (db.branches ?? []).find(
    (b) => b.id === M.activeBranchId(db),
  );

  // 1. 日常整理主操作区（保留简洁双主按钮 + 窗口/阈值提示 + 准确运行状态）
  const summarySection = E("section");
  summarySection.append(
    E("h2", "日常整理"),
    E(
      "p",
      pendingCount
        ? `当前有 ${pendingCount} 楼待整理（窗口保留最近 ${winState.windowSize} 层，滑出窗口待摘要 ${winState.slidOutPending.length} 楼）${j.busy ? " · 正在处理…" : ""}`
        : `全部有效楼层均已整理（窗口保留最近 ${winState.windowSize} 层）${j.busy ? " · 正在处理…" : ""}`,
    ),
    E(
      "small",
      `已归档单层摘要 ${unarchivedCount}/${thresholdM} 条（达到 M=${thresholdM} 建议整理成阶段总结）${activeBranch ? ` · 当前记忆分支：${activeBranch.name}` : ""}`,
      "sj-help",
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
  const locked = j.busy || generating;
  ui.button(actions, "整理摘要", () => organize(j, 0, j.src.length - 1)).disabled =
    locked || !j.src.length;
  ui.button(actions, "整理成总结", () => consolidate(j)).disabled =
    locked || !db.records.some((r) => r.valid);
  summarySection.append(actions);

  const ts = j.taskState;
  const latestBranchTask = (db.tasks ?? [])
    .slice()
    .reverse()
    .find((t) => (t.branchId ?? M.DEFAULT_BRANCH_ID) === M.activeBranchId(db));

  if (generating && !j.busy) {
    const genBox = E("div", undefined, "sj-task-status");
    genBox.dataset.outcome = "running";
    genBox.append(
      E("strong", "酒馆正文正在生成中"),
      E(
        "p",
        "为避免与正文生成冲突，整理按钮已暂停。若正文已结束但按钮仍被锁定，可点击下方解除等待状态。",
      ),
    );
    ui.button(genBox, "解除等待状态", () => j.forceUnlockTask());
    summarySection.append(genBox);
  } else if (ts && ts.outcome !== "idle" && ts.message) {
    const statusBox = E("div", undefined, "sj-task-status");
    statusBox.dataset.outcome = ts.outcome;
    const batchBadge =
      ts.batchTotal > 0
        ? `（第 ${Math.max(1, ts.batchCurrent || 1)}/${ts.batchTotal} 批${ts.floorRange ? ` · 第 ${ts.floorRange} 楼` : ""}）`
        : "";
    const title =
      ts.outcome === "running"
        ? ts.phase || `正在执行整理${batchBadge}…`
        : ts.outcome === "success"
          ? "整理已完成并落盘"
          : ts.outcome === "paused"
            ? "批量任务已暂停"
            : ts.outcome === "partial"
              ? "部分批次完成（可断点续跑）"
              : ts.outcome === "empty"
                ? "本次未新增摘要"
                : ts.outcome === "stopped"
                  ? "任务已停止"
                  : "整理遇到问题";
    statusBox.append(E("strong", title), E("p", ts.message));
    const ctrlRow = E("div", undefined, "sj-inline-row");
    if (j.busy) {
      const pauseBtn = ui.button(ctrlRow, "暂停批量任务", () => j.pauseTask());
      pauseBtn.disabled = !!j.paused;
      const stopBtn = ui.button(ctrlRow, "停止整理", () => {
        j.stopped = true;
        j.setTaskState({
          phase: "正在停止，等待当前请求结束…",
          message: "已发出停止指令；若连接长时间无响应，可点击「强制解除锁定」。",
        });
      });
      stopBtn.className = "sj-btn-accent";
      if (j.stopped || j.paused) {
        ui.button(ctrlRow, "强制解除锁定", () => j.forceUnlockTask());
      }
    } else {
      if (
        latestBranchTask &&
        ["paused", "partial", "stopped", "interrupted"].includes(
          latestBranchTask.status,
        ) &&
        latestBranchTask.kind !== "extract"
      ) {
        const resumeBtn = ui.button(
          ctrlRow,
          latestBranchTask.failed?.length
            ? "从失败批次继续"
            : "从断点继续整理",
          () => j.resumeTask(latestBranchTask.id, false),
        );
        resumeBtn.className = "sj-btn-accent";
      }
      ui.button(ctrlRow, "知道了", () => j.clearTaskFeedback());
    }
    statusBox.append(ctrlRow);
    summarySection.append(statusBox);
  } else if (j.busy) {
    const stopRow = E("div", undefined, "sj-inline-row");
    ui.button(stopRow, "暂停批量任务", () => j.pauseTask());
    const stopBtn = ui.button(stopRow, "停止整理", () => {
      j.stopped = true;
    });
    stopBtn.className = "sj-btn-accent";
    ui.button(stopRow, "强制解除锁定", () => j.forceUnlockTask());
    summarySection.append(stopRow);
  } else if (
    latestBranchTask &&
    ["paused", "partial", "interrupted"].includes(latestBranchTask.status) &&
    latestBranchTask.kind !== "extract"
  ) {
    const resumeBox = E("div", undefined, "sj-task-status");
    resumeBox.dataset.outcome = "partial";
    resumeBox.append(
      E("strong", "存在未完成的批量整理任务"),
      E(
        "p",
        `上次进度：已完成 ${latestBranchTask.done.length}/${latestBranchTask.targets.length} 楼${latestBranchTask.failed?.length ? `，失败 ${latestBranchTask.failed.length} 项` : ""}。继续执行将跳过已完成批次，不重复消耗额度。`,
      ),
    );
    const btn = ui.button(
      resumeBox,
      latestBranchTask.failed?.length ? "从失败批次继续" : "继续未完成批次",
      () => j.resumeTask(latestBranchTask.id, false),
    );
    btn.className = "sj-btn-accent";
    summarySection.append(resumeBox);
  }
  p.append(summarySection);

  // 2. 长篇存档分批摘要（每批默认 10 层，支持多选、单批、连续、重做草稿、暂停与断点续跑）
  const chunks = computeBatchChunks(db, j.src, s.batch, latestBranchTask);
  if (chunks.length) {
    ui.selectedBatches ??= new Set();
    const validChunkIds = new Set(chunks.map((c) => c.chunkId));
    for (const id of [...ui.selectedBatches]) {
      if (!validChunkIds.has(id)) ui.selectedBatches.delete(id);
    }

    const batchBox = disclosure(
      p,
      `长篇分批摘要（共 ${chunks.length} 批 · 每批 ${Math.max(1, Number(s.batch) || 10)} 层）`,
      chunks.length > 1 || chunks.some((c) => c.status === "failed"),
    );
    batchBox.append(
      E(
        "small",
        "勾选一个或多个批次按顺序逐批调用模型；默认跳过已摘要楼层，避免重复消耗额度。已摘要批次可通过「重做」生成草稿审阅替换。",
        "sj-help",
      ),
    );

    const toolbar = E("div", undefined, "sj-inline-row");
    ui.button(toolbar, "全选待摘要批次", () => {
      ui.selectedBatches.clear();
      for (const c of chunks) {
        if (c.status === "pending" || c.status === "failed")
          ui.selectedBatches.add(c.chunkId);
      }
      ui.render();
    });
    ui.button(toolbar, "清空勾选", () => {
      ui.selectedBatches.clear();
      ui.render();
    });
    const runSelectedBtn = ui.button(toolbar, "连续摘要已选批次", () => {
      const selected = chunks
        .filter((c) => ui.selectedBatches.has(c.chunkId))
        .map((c) => ({ start: c.startIndex, end: c.endIndex }));
      if (!selected.length) throw Error("请先勾选至少一个批次");
      return organize(j, selected[0].start, selected.at(-1).end, false, {
        ranges: selected,
        batchSize: Math.max(1, Number(s.batch) || 10),
      });
    });
    runSelectedBtn.className = "sj-btn-accent";
    runSelectedBtn.disabled = locked;

    const redoSelectedBtn = ui.button(toolbar, "重做已选批次（草稿）", () => {
      const selected = chunks
        .filter((c) => ui.selectedBatches.has(c.chunkId))
        .map((c) => ({ start: c.startIndex, end: c.endIndex }));
      if (!selected.length) throw Error("请先勾选至少一个批次");
      return organize(j, selected[0].start, selected.at(-1).end, true, {
        ranges: selected,
        batchSize: Math.max(1, Number(s.batch) || 10),
      });
    });
    redoSelectedBtn.disabled = locked;
    batchBox.append(toolbar);

    const list = E("div", undefined, "sj-batch-list");
    for (const chunk of chunks) {
      const row = E("div", undefined, "sj-batch-row");
      const left = E("label", undefined, "sj-batch-check");
      const cb = E("input");
      cb.type = "checkbox";
      cb.checked = ui.selectedBatches.has(chunk.chunkId);
      cb.onchange = () => {
        if (cb.checked) ui.selectedBatches.add(chunk.chunkId);
        else ui.selectedBatches.delete(chunk.chunkId);
      };
      const labelWrap = E("div", undefined, "sj-batch-meta");
      labelWrap.append(
        E("strong", `第 ${chunk.batchNumber} 批 · ${chunk.displayRange}`),
        E(
          "small",
          `第 ${chunk.floorRange} 楼 · 已摘要 ${chunk.archivedCount}/${chunk.totalCount}${chunk.error ? ` · ${chunk.error}` : ""}`,
        ),
      );
      left.append(cb, labelWrap);

      const right = E("div", undefined, "sj-batch-actions");
      const statusBadge = E("span", chunk.statusLabel, "sj-batch-status");
      statusBadge.dataset.status = chunk.status;
      right.append(statusBadge);

      if (chunk.pendingCount > 0) {
        const singleBtn = ui.button(
          right,
          chunk.status === "failed" ? "重试此批" : "摘要此批",
          () =>
            organize(j, chunk.startIndex, chunk.endIndex, false, {
              ranges: [{ start: chunk.startIndex, end: chunk.endIndex }],
              batchSize: Math.max(1, Number(s.batch) || 10),
            }),
        );
        singleBtn.disabled = locked;
      } else if (chunk.archivedCount > 0) {
        const redoBtn = ui.button(right, "重做草稿", () =>
          organize(j, chunk.startIndex, chunk.endIndex, true, {
            ranges: [{ start: chunk.startIndex, end: chunk.endIndex }],
            batchSize: Math.max(1, Number(s.batch) || 10),
          }),
        );
        redoBtn.disabled = locked;
      }

      row.append(left, right);
      list.append(row);
    }
    batchBox.append(list);
  }

  // 3. 摘要方式三选一
  const modeBox = disclosure(p, "摘要方式（三选一）");
  const mode = ui.select(modeBox, "摘要方式", s.summaryMode ?? "extract", [
    ["extract", "正文提取（读取正文已有摘要，不调用 API）"],
    ["auto", "自动摘要（滑动窗口滑出旧正文时逐层调用所选 API）"],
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

  // 4. 指定楼层范围与重做（自动顺延至未摘要起点，修复范围传递 Bug）
  const rangeBox = disclosure(p, "指定楼层范围与重做");
  const defaultStart = winState.defaultRange.start;
  const defaultEnd = winState.defaultRange.end;
  rangeBox.append(
    E(
      "small",
      winState.defaultRange.hasPending
        ? `已自动定位未摘要起点：第 ${defaultStart}–${defaultEnd} 楼（共 ${j.src.length} 楼，编号 0–${Math.max(0, j.src.length - 1)}）。`
        : `当前分支 0–${Math.max(0, j.src.length - 1)} 楼已全部摘要，如需更新可使用「重做范围已有摘要」。`,
      "sj-help",
    ),
  );
  const from = ui.field(rangeBox, "起始楼层", defaultStart, "number");
  const to = ui.field(rangeBox, "结束楼层", defaultEnd, "number");
  from.min = "0";
  to.min = "0";
  const parseRange = () => {
    const rawFrom = String(from.value ?? "").trim();
    const rawTo = String(to.value ?? "").trim();
    if (rawFrom === "" || rawTo === "")
      throw Error("请填写完整的起始楼层与结束楼层");
    const a = Number.parseInt(rawFrom, 10);
    const b = Number.parseInt(rawTo, 10);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a || b >= j.src.length)
      throw Error(`楼层范围无效，请输入 0 至 ${Math.max(0, j.src.length - 1)} 之间的整数且起始不大于结束`);
    return [a, b];
  };
  const rangeRow = E("div", undefined, "sj-inline-row");
  ui.button(rangeRow, "整理指定范围", () => {
    const [a, b] = parseRange();
    return organize(j, a, b, false);
  }).disabled = locked || !j.src.length;
  ui.button(rangeRow, "重做范围已有摘要", () => {
    const [a, b] = parseRange();
    return organize(j, a, b, true);
  }).disabled = locked || !j.src.length;
  rangeBox.append(
    rangeRow,
    E(
      "small",
      "重做会先存成草稿，由你确认采用后再替换旧摘要，不直接覆盖人工编辑内容。",
      "sj-help",
    ),
  );

  // 5. 记忆分支版本管理（仅当存在多分支或有回退提示时展开）
  if ((db.branches?.length ?? 0) > 1 || db.branchAlert) {
    const branchBox = disclosure(
      p,
      `记忆分支版本（共 ${db.branches.length} 个分支）`,
      !!db.branchAlert,
    );
    branchBox.append(
      E(
        "small",
        "回退后产生新剧情时，系统会建立新分支并完整保留历史分支摘要，防止旧分支内容污染新时间线。",
        "sj-help",
      ),
    );
    for (const br of db.branches) {
      const isCurrent = br.id === M.activeBranchId(db);
      const count = (db.records ?? []).filter(
        (r) => !r.imported && (r.branchId ?? M.DEFAULT_BRANCH_ID) === br.id,
      ).length;
      const row = E("div", undefined, "sj-date-row");
      row.append(
        E(
          "span",
          `${br.name}${isCurrent ? "（当前）" : ""} · ${count} 条归档记录`,
        ),
      );
      if (!isCurrent) {
        ui.button(row, "切换至此分支", () => j.switchBranch(br.id));
      }
      branchBox.append(row);
    }
    ui.button(branchBox, "手动新建记忆分支", () => j.forkBranch());
  }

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

  // 最近整理任务进度、断点续跑、重做草稿与可读化处理详情
  if (db.tasks?.length) {
    const tasksSection = E("section");
    tasksSection.append(E("h2", "整理任务记录"));
    for (const task of [...db.tasks].reverse()) {
      const statusText =
        task.status === "done"
          ? "已完成"
          : task.status === "running"
            ? "整理中"
            : task.status === "paused"
              ? "已暂停"
              : task.status === "stopped"
                ? "已停止"
                : "待继续";
      const batchSummary = task.batches?.length
        ? ` · ${task.batches.filter((b) => b.status === "done").length}/${task.batches.length} 批`
        : "";
      const d = disclosure(
        tasksSection,
        `${statusText}${batchSummary} · ${task.done.length}/${task.targets.length} 楼${task.failed.length ? ` · ${task.failed.length} 项失败` : ""}`,
        task.status !== "done" || (task.drafts ?? []).some((x) => !x.accepted),
      );
      if (task.failed.length) {
        d.append(
          E(
            "p",
            [...new Set(task.failed.map((f) => f.reason))].join("；"),
            "sj-help",
          ),
        );
      }
      if (task.status !== "done" && task.kind !== "extract" && !j.busy) {
        const resumeRow = E("div", undefined, "sj-inline-row");
        ui.button(
          resumeRow,
          task.failed.length ? "从失败批次继续" : "从断点继续整理",
          () => j.resumeTask(task.id, false),
        );
        ui.button(resumeRow, "逐楼补齐未完成项", () =>
          j.resumeTask(task.id, true),
        );
        d.append(resumeRow);
      }
      for (const draft of (task.drafts ?? []).filter((x) => !x.accepted)) {
        const card = E("article", undefined, "sj-entry");
        if (draft.structured) {
          const metaParts = [];
          if (draft.structured.time) metaParts.push(`时间：${draft.structured.time}`);
          if (draft.structured.location) metaParts.push(`地点：${draft.structured.location}`);
          if (draft.structured.people?.length)
            metaParts.push(`人物：${draft.structured.people.join("、")}`);
          if (metaParts.length)
            card.append(E("small", metaParts.join(" · "), "sj-structured-meta"));
        }
        card.append(E("p", draft.text, "sj-narrative"));
        ui.button(card, "采用这条重做摘要", () =>
          j.adoptSummaryDraft(task.id, draft.sourceId),
        );
        d.append(card);
      }
      const logBox = disclosure(d, "查看处理详情");
      renderStructuredDetails(logBox, task, db);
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
