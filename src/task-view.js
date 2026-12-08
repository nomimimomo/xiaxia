import * as M from "./model.js";
import { formatDateLabel } from "./time.js";
import { unarchivedRecords } from "./important-dates.js";
import { organize, consolidate } from "./organize.js";
import { computeBatchChunks, formatTaskDetails } from "./tasks.js";
import { renderDraftBox } from "./ui-memories.js";
import { E, disclosure } from "./ui-dom.js";

function formatItemFloorLabel(item) {
  if (item.isOpening || item.index === 0) return "开场白 · 第 0 楼";
  if (
    Array.isArray(item.floorRange) &&
    item.floorRange[0] != null &&
    item.floorRange[1] != null
  ) {
    return item.floorRange[0] === item.floorRange[1]
      ? `第 ${item.floorRange[0]} 楼`
      : `第 ${item.floorRange[0]}–${item.floorRange[1]} 楼（1 回合）`;
  }
  return item.index !== null && item.index !== undefined
    ? `第 ${item.index} 楼`
    : "目标回合";
}

function renderStructuredDetails(ui, parent, task, db) {
  const items = formatTaskDetails(task, db);
  if (!items.length) {
    parent.append(E("p", "本次任务暂无可展示的处理记录。", "sj-help"));
    return;
  }
  const j = ui.j;
  const disabled = j.isPluginDisabled?.();
  const list = E("div", undefined, "sj-detail-list");
  for (const item of items) {
    const card = E("article", undefined, "sj-detail-card");
    const floorLabel = formatItemFloorLabel(item);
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
      if (item.rawOutput) {
        const rawBox = E("details", undefined, "sj-raw-output");
        rawBox.append(E("summary", "查看模型原始返回"), E("pre", item.rawOutput));
        card.append(rawBox);
      }
    } else if (item.status === "deleted") {
      card.append(
        E(
          "p",
          "该回合的插件摘要已删除（酒馆原楼层完整保留），已恢复为未整理状态，可直接重新生成。",
          "sj-help",
        ),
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

      if (item.rawOutput) {
        const rawBox = E("details", undefined, "sj-raw-output");
        rawBox.append(E("summary", "查看模型原始返回"), E("pre", item.rawOutput));
        card.append(rawBox);
      }

      if (!ui.isReadonly() && item.hasActiveRecord && item.recordId) {
        const actRow = E("div", undefined, "sj-inline-row");
        const redoBtn = ui.button(actRow, "重新摘", async () => {
          ui.openTaskDetails?.add(task.id);
          const draft = await j.generateFloorDraft(item.recordId);
          if (draft) {
            ui.floorDrafts.set(item.recordId, draft);
            ui.render();
          }
        });
        redoBtn.disabled = j.busy || disabled;

        const delKey = `detail:${task.id}:${item.recordId}`;
        const delBtn = ui.button(actRow, "删除摘要", () => {
          ui.openTaskDetails?.add(task.id);
          ui.confirmDeleteKey = delKey;
          ui.render();
        });
        delBtn.className = "sj-btn-danger";
        delBtn.disabled = j.busy;
        card.append(actRow);

        if (ui.confirmDeleteKey === delKey) {
          const confirmBox = E("div", undefined, "sj-confirm-box");
          confirmBox.append(
            E(
              "p",
              "确认删除该回合已保存的摘要？（仅移除插件摘要并将对应回合标回未整理，严禁触碰酒馆原始聊天楼层）",
            ),
          );
          const cRow = E("div", undefined, "sj-inline-row");
          const okBtn = ui.button(cRow, "确认删除摘要", async () => {
            await j.deleteRecord(item.recordId);
            ui.floorDrafts.delete(item.recordId);
            ui.confirmDeleteKey = "";
          });
          okBtn.className = "sj-btn-danger";
          ui.button(cRow, "取消", () => {
            ui.confirmDeleteKey = "";
            ui.render();
          });
          confirmBox.append(cRow);
          card.append(confirmBox);
        }

        const pendingDraft = ui.floorDrafts?.get(item.recordId);
        if (pendingDraft) {
          renderDraftBox(
            ui,
            card,
            pendingDraft,
            async () => {
              await j.adoptFloorDraft(pendingDraft);
              ui.floorDrafts.delete(item.recordId);
            },
            () => {
              ui.floorDrafts.delete(item.recordId);
              ui.render();
            },
          );
        }
      }
    }
    list.append(card);
  }
  parent.append(list);
}

export function taskView(ui, p) {
  const j = ui.j,
    db = j.db,
    s = db.settings;

  const disabled = j.isPluginDisabled?.();
  const winState = j.windowState();
  const pendingCount = winState.defaultRange.pendingCount;
  const thresholdM = Math.max(1, Number(s.consolidateThreshold ?? 20));
  const unarchivedCount = unarchivedRecords(db).length;
  const generating = j.isMainGenerating();
  const activeBranch = (db.branches ?? []).find(
    (b) => b.id === M.activeBranchId(db),
  );

  // 1. 日常整理主操作区（回合制统计 + 触发分流说明 + 取消/释锁）
  const summarySection = E("section");
  summarySection.append(
    E("h2", "日常整理"),
    E(
      "p",
      disabled
        ? "当前已停用（不启用插件）：自动摘要、手动总结与上下文注入均已暂停，原始聊天完全只读。"
        : pendingCount
          ? `当前有 ${pendingCount} 个回合待整理（共 ${winState.turns.length} 个完整回合；窗口保留最近 ${winState.windowSize} 回合，滑出窗口待自动摘要 ${winState.slidOutPendingTurns.length} 回合）${j.busy ? " · 正在处理…" : ""}`
          : `全部 ${winState.turns.length} 个完整回合均已整理（窗口保留最近 ${winState.windowSize} 回合）${j.busy ? " · 正在处理…" : ""}`,
    ),
    E(
      "small",
      `已归档回合记录 ${unarchivedCount}/${thresholdM} 条（达到 M=${thresholdM} 建议整理成阶段总结）${activeBranch ? ` · 当前记忆分支：${activeBranch.name}` : ""}`,
      "sj-help",
    ),
    E(
      "small",
      "按 RP 回合计量（第 0 楼开场白单算，其余「前一条 userinput + 紧随其后的 char」为 1 回合，跳过手动插入的总结楼层，不因楼层隐藏漏摘）。已取消多回合打包切分：自动推进逐回合走「摘要」链路，手动选范围/多选统一逐回合顺序走「总结」链路，累计达到 M 条单回合摘要后再进入阶段大总结。",
      "sj-help",
    ),
  );

  const actions = E("div", undefined, "sj-primary-actions");
  const locked = j.busy || generating || disabled;
  ui.button(actions, "整理摘要", () => organize(j, 0, j.src.length - 1)).disabled =
    locked || !j.src.length;
  ui.button(actions, "整理成总结", () => consolidate(j)).disabled =
    locked || !db.records.some((r) => r.valid);
  if (disabled) {
    const reenable = ui.button(actions, "重新启用插件", () =>
      j.setPluginDisabled(false),
    );
    reenable.className = "sj-btn-accent";
  }
  summarySection.append(actions);

  const ts = j.taskState;
  const latestBranchTask = (db.tasks ?? [])
    .slice()
    .reverse()
    .find((t) => (t.branchId ?? M.DEFAULT_BRANCH_ID) === M.activeBranchId(db));

  if (generating && !j.busy && !disabled) {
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
                  ? "任务已取消/停止"
                  : "整理遇到问题";
    statusBox.append(E("strong", title), E("p", ts.message));
    const ctrlRow = E("div", undefined, "sj-inline-row");
    if (j.busy) {
      const pauseBtn = ui.button(ctrlRow, "暂停批量任务", () => j.pauseTask());
      pauseBtn.disabled = !!j.paused;
      const cancelBtn = ui.button(ctrlRow, "取消摘要", () => j.cancelTask());
      cancelBtn.className = "sj-btn-danger";
    } else {
      if (
        !disabled &&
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
    const cancelBtn = ui.button(stopRow, "取消摘要", () => j.cancelTask());
    cancelBtn.className = "sj-btn-danger";
    summarySection.append(stopRow);
  } else if (
    !disabled &&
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
        `上次进度：已完成 ${latestBranchTask.done.length}/${latestBranchTask.targets.length} 回合${latestBranchTask.failed?.length ? `，失败 ${latestBranchTask.failed.length} 项` : ""}。继续执行将跳过已完成批次，不重复消耗额度。`,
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

  // 2. 逐回合整理列表（取消每批打包切分，逐回合独立列出与顺序执行，隐藏楼层不漏摘）
  const chunks = computeBatchChunks(db, j.src, 1, latestBranchTask);
  if (chunks.length) {
    ui.selectedBatches ??= new Set();
    const validChunkIds = new Set(chunks.map((c) => c.chunkId));
    for (const id of [...ui.selectedBatches]) {
      if (!validChunkIds.has(id)) ui.selectedBatches.delete(id);
    }

    const batchBox = disclosure(
      p,
      `逐回合整理列表（共 ${chunks.length} 回合 · 顺序逐回合执行）`,
      chunks.length > 0 && (chunks.some((c) => c.status === "failed") || chunks.length <= 20),
    );
    batchBox.append(
      E(
        "small",
        "已取消多回合打包切分：每个完整 RP 回合独立列出（楼层号与酒馆一致，自第 0 楼起算，不会因隐藏楼层漏摘）；勾选多个回合后将按顺序逐回合依次执行「总结」，每完成 1 回合立即保存核验。",
        "sj-help",
      ),
    );

    const toolbar = E("div", undefined, "sj-inline-row");
    ui.button(toolbar, "全选待整理回合", () => {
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
    const runSelectedBtn = ui.button(toolbar, "顺序总结已选回合", () => {
      const selected = chunks
        .filter((c) => ui.selectedBatches.has(c.chunkId))
        .map((c) => ({ start: c.startIndex, end: c.endIndex }));
      if (!selected.length) throw Error("请先勾选至少一个回合");
      return organize(j, selected[0].start, selected.at(-1).end, false, {
        ranges: selected,
        single: true,
        batchSize: 1,
      });
    });
    runSelectedBtn.className = "sj-btn-accent";
    runSelectedBtn.disabled = locked;

    const redoSelectedBtn = ui.button(toolbar, "顺序重新摘已选（草稿）", () => {
      const selected = chunks
        .filter((c) => ui.selectedBatches.has(c.chunkId))
        .map((c) => ({ start: c.startIndex, end: c.endIndex }));
      if (!selected.length) throw Error("请先勾选至少一个回合");
      return organize(j, selected[0].start, selected.at(-1).end, true, {
        ranges: selected,
        single: true,
        batchSize: 1,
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
        E("strong", chunk.displayRange),
        E(
          "small",
          chunk.error
            ? `失败：${chunk.error}`
            : chunk.status === "done"
              ? "已归档单回合摘要"
              : "待整理单回合",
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
          chunk.status === "failed" ? "重试此回合" : "总结此回合",
          () =>
            organize(j, chunk.startIndex, chunk.endIndex, false, {
              ranges: [{ start: chunk.startIndex, end: chunk.endIndex }],
              single: true,
              batchSize: 1,
            }),
        );
        singleBtn.disabled = locked;
      } else if (chunk.archivedCount > 0) {
        const redoBtn = ui.button(right, "重新摘", async () => {
          if (chunk.hasActiveRecord && chunk.recordId) {
            const draft = await j.generateFloorDraft(chunk.recordId);
            if (draft) {
              ui.floorDrafts.set(chunk.recordId, draft);
              ui.render();
            }
          } else {
            await organize(j, chunk.startIndex, chunk.endIndex, true, {
              ranges: [{ start: chunk.startIndex, end: chunk.endIndex }],
              single: true,
              batchSize: 1,
            });
          }
        });
        redoBtn.disabled = locked;
        if (chunk.hasActiveRecord && chunk.recordId) {
          const delKey = `turn:${chunk.recordId}`;
          const delBtn = ui.button(right, "删除摘要", () => {
            ui.confirmDeleteKey = delKey;
            ui.render();
          });
          delBtn.className = "sj-btn-danger";
          delBtn.disabled = j.busy;
        }
      }

      row.append(left, right);
      list.append(row);

      if (
        chunk.hasActiveRecord &&
        chunk.recordId &&
        ui.confirmDeleteKey === `turn:${chunk.recordId}`
      ) {
        const confirmBox = E("div", undefined, "sj-confirm-box");
        confirmBox.append(
          E(
            "p",
            `确认删除「${chunk.displayRange}」的插件摘要？（仅删插件记录并恢复为待整理，严禁触碰酒馆原始聊天楼层）`,
          ),
        );
        const cRow = E("div", undefined, "sj-inline-row");
        const okBtn = ui.button(cRow, "确认删除摘要", async () => {
          await j.deleteRecord(chunk.recordId);
          ui.floorDrafts.delete(chunk.recordId);
          ui.confirmDeleteKey = "";
        });
        okBtn.className = "sj-btn-danger";
        ui.button(cRow, "取消", () => {
          ui.confirmDeleteKey = "";
          ui.render();
        });
        confirmBox.append(cRow);
        list.append(confirmBox);
      }

      const pendingTurnDraft =
        chunk.hasActiveRecord && chunk.recordId
          ? ui.floorDrafts?.get(chunk.recordId)
          : null;
      if (pendingTurnDraft) {
        renderDraftBox(
          ui,
          list,
          pendingTurnDraft,
          async () => {
            await j.adoptFloorDraft(pendingTurnDraft);
            ui.floorDrafts.delete(chunk.recordId);
          },
          () => {
            ui.floorDrafts.delete(chunk.recordId);
            ui.render();
          },
        );
      }
    }
    batchBox.append(list);
  }

  // 3. 摘要方式（含「不启用插件」）
  const modeBox = disclosure(p, "运行模式与摘要方式");
  const currentModeValue = disabled ? "disabled" : (s.summaryMode ?? "extract");
  const mode = ui.select(modeBox, "运行模式", currentModeValue, [
    ["disabled", "不启用插件（暂停自动摘要、手动整理与上下文注入，保持完全只读）"],
    ["extract", "正文提取（自动读取正文已有摘要标签，不调用 API）"],
    ["auto", "自动摘要（滑动窗口滑出旧回合时逐回合走摘要链路）"],
    ["manual", "手动总结（不自动触发，仅在手动整理/选范围时走总结链路）"],
  ]);
  modeBox.append(
    E(
      "small",
      "切换方式不会删除已有摘要与原文；选择「不启用插件」时完全不干预正常对话与上下文。",
      "sj-help",
    ),
  );
  const modeRow = E("div", undefined, "sj-inline-row");
  ui.button(modeRow, "保存运行模式", async () => {
    if (mode.value === "disabled") {
      await j.setPluginDisabled(true);
    } else {
      await j.change(() => {
        s.pluginDisabled = false;
        s.summaryMode = mode.value;
        s.autoExtract = mode.value === "extract";
      }, "切换摘要方式");
    }
  });
  if (!disabled) {
    const extBtn = ui.button(modeRow, "仅从正文提取已有标签", () =>
      organize(j, 0, j.src.length - 1, false, { extractOnly: true }),
    );
    extBtn.disabled = locked || !j.src.length;
  }
  modeBox.append(modeRow);

  // 4. 指定楼层范围与重新摘（楼层号严格 0-based，自动顺延且不卡旧草稿 0）
  const rangeBox = disclosure(p, "指定楼层范围与重新摘");
  const defaultStart = winState.defaultRange.start;
  const defaultEnd = winState.defaultRange.end;
  const nextRangeKey = `${j.db.revision}:${defaultStart}:${defaultEnd}:${j.src.length}`;
  if (ui.rangeStateKey !== nextRangeKey) {
    ui.rangeStateKey = nextRangeKey;
    ui.rangeStartInput = String(defaultStart);
    ui.rangeEndInput = String(defaultEnd);
  }
  rangeBox.append(
    E(
      "small",
      winState.defaultRange.hasPending
        ? `已自动定位未整理起点：第 ${defaultStart}–${defaultEnd} 楼（酒馆楼层编号 0–${Math.max(0, j.src.length - 1)}，隐藏楼层也会正常纳入对应回合）。`
        : `当前分支 0–${Math.max(0, j.src.length - 1)} 楼对应的完整回合均已整理，如需更新可使用「重新摘范围已有摘要」。`,
      "sj-help",
    ),
  );
  const makeRangeInput = (labelText, value, onChange) => {
    const wrap = E("label", labelText);
    const input = E("input");
    input.type = "number";
    input.min = "0";
    input.value = value;
    input.oninput = () => onChange(input.value);
    wrap.append(input);
    rangeBox.append(wrap);
    return input;
  };
  const from = makeRangeInput("起始楼层（自 0 起）", ui.rangeStartInput, (v) => {
    ui.rangeStartInput = v;
  });
  const to = makeRangeInput("结束楼层", ui.rangeEndInput, (v) => {
    ui.rangeEndInput = v;
  });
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
  ui.button(rangeRow, "重新摘范围已有摘要", () => {
    const [a, b] = parseRange();
    return organize(j, a, b, true);
  }).disabled = locked || !j.src.length;
  rangeBox.append(
    rangeRow,
    E(
      "small",
      "指定范围与重新摘均统一走「总结」链路；重新摘会先保存草稿，由你审阅确认采用后再替换旧摘要。",
      "sj-help",
    ),
  );

  // 5. 记忆分支版本管理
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

  // 最近整理任务进度、断点续跑、重摘草稿与可读化处理详情（支持单条删除摘要/重新摘）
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
                ? "已取消/停止"
                : "待继续";
      const batchSummary = task.batches?.length
        ? ` · ${task.batches.filter((b) => b.status === "done").length}/${task.batches.length} 批`
        : "";
      const d = disclosure(
        tasksSection,
        `${statusText}${batchSummary} · ${task.done.length}/${task.targets.length} 回合${task.failed.length ? ` · ${task.failed.length} 项失败` : ""}`,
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
      if (!disabled && task.status !== "done" && task.kind !== "extract" && !j.busy) {
        const resumeRow = E("div", undefined, "sj-inline-row");
        ui.button(
          resumeRow,
          task.failed.length ? "从失败批次继续" : "从断点继续整理",
          () => j.resumeTask(task.id, false),
        );
        ui.button(resumeRow, "逐回合补齐未完成项", () =>
          j.resumeTask(task.id, true),
        );
        d.append(resumeRow);
      }
      for (const draft of (task.drafts ?? []).filter((x) => !x.accepted)) {
        const card = E("article", undefined, "sj-entry sj-draft");
        const floorText =
          Array.isArray(draft.floorRange) && draft.floorRange[0] !== draft.floorRange[1]
            ? `第 ${draft.floorRange[0]}–${draft.floorRange[1]} 楼`
            : `重摘草稿`;
        card.append(E("h3", `${floorText} · 待采用草稿`));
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
        const dRow = E("div", undefined, "sj-inline-row");
        const adoptBtn = ui.button(dRow, "采用这条重做摘要", () =>
          j.adoptSummaryDraft(task.id, draft.sourceId),
        );
        adoptBtn.className = "sj-btn-accent";
        ui.button(dRow, "放弃草稿", () =>
          j.change(() => {
            draft.accepted = true;
          }, "放弃重摘草稿"),
        );
        card.append(dRow);
        d.append(card);
      }
      const hasOpenDetailState =
        ui.openTaskDetails?.has(task.id) ||
        String(ui.confirmDeleteKey ?? "").startsWith(`detail:${task.id}:`) ||
        (task.details ?? []).some(
          (item) => item.recordId && ui.floorDrafts?.has(item.recordId),
        );
      const logBox = disclosure(d, "查看处理详情", hasOpenDetailState);
      logBox.addEventListener?.("toggle", () => {
        if (logBox.open) ui.openTaskDetails?.add(task.id);
        else ui.openTaskDetails?.delete(task.id);
      });
      renderStructuredDetails(ui, logBox, task, db);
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
