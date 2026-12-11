import * as M from "./model.js";
import { formatDateLabel } from "./time.js";
import { organize, consolidate } from "./organize.js";
import { computeBatchChunks, formatTaskDetails } from "./tasks.js";
import { renderDraftBox } from "./ui-memories.js";
import { E, disclosure, inlineConfirmButton } from "./ui-dom.js";

// Single-turn actions never enter organize()/resumeTask(), including tombstoned turns.
async function summarizeTurn(ui, sourceId, recordId, redo) {
  const result = await ui.j.summarizeSingleTurn(sourceId, {
    redo,
    adoptDirectly: false,
  });
  if (redo && result) {
    ui.floorDrafts ??= new Map();
    ui.floorDrafts.set(recordId || sourceId, result);
    ui.render();
  }
  return result;
}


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
    if (item.recordId) card.dataset.sjRecordId = item.recordId;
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
          const record = db.records.find((r) => r.id === item.recordId);
          await summarizeTurn(ui, record?.sourceId || item.sourceId, item.recordId, true);
        });
        redoBtn.disabled = j.busy || j.isMainGenerating() || disabled;

        const delBtn = inlineConfirmButton(
          ui,
          actRow,
          "删除摘要",
          "再次点击确认删摘",
          async () => {
            ui.openTaskDetails?.add(task.id);
            await j.deleteRecord(item.recordId);
            ui.floorDrafts.delete(item.recordId);
          },
          {
            title: "仅移除插件侧已保存摘要并将对应回合恢复为待整理，绝不触碰酒馆原始聊天楼层",
          },
        );
        delBtn.disabled = j.busy;
        card.append(actRow);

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

  const enabled = j.isPluginEnabled?.() ?? !j.isPluginDisabled?.();
  const disabled = !enabled;
  const branchId = M.activeBranchId(db);
  const winState = j.windowState();
  const pendingChunks = computeBatchChunks(db, j.src, 1).filter((chunk) => chunk.pendingCount > 0);
  const pendingCount = pendingChunks.length;
  const generating = j.isMainGenerating();
  const locked = j.busy || generating || disabled || ui.isReadonly();
  const maxFloor = Math.max(0, j.src.length - 1);

  const activeRecords = (db.records ?? [])
    .filter((r) => r.valid && !r.retired && !r.imported && (r.branchId ?? M.DEFAULT_BRANCH_ID) === branchId)
    .slice()
    .sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

  // =========================================================================
  // 板块 1：楼层 → 整理成摘要（仅处理原始聊天楼层，不平铺千楼列表）
  // =========================================================================
  const floorSection = E("section", undefined, "sj-task-block");
  const defaultStart = pendingChunks[0]?.startIndex ?? winState.defaultRange.start;
  const defaultEnd = pendingChunks.at(-1)?.endIndex ?? winState.defaultRange.end;
  const nextRangeKey = `${j.db.revision}:${defaultStart}:${defaultEnd}:${j.src.length}`;
  if (ui.rangeStateKey !== nextRangeKey) {
    ui.rangeStateKey = nextRangeKey;
    ui.rangeStartInput = String(defaultStart);
    ui.rangeEndInput = String(defaultEnd);
  }

  floorSection.append(
    E("h2", "一、楼层整理摘要"),
    E(
      "p",
      disabled
        ? "当前已停用往事手账，启用后可整理楼层摘要。"
        : pendingCount > 0
          ? `共 ${j.src.length} 楼 · 待整理 ${pendingCount} 回合（建议范围：第 ${defaultStart}–${defaultEnd} 楼） · 已生成 ${activeRecords.length} 条摘要`
          : `共 ${j.src.length} 楼 · 全部回合均已整理（已生成 ${activeRecords.length} 条摘要），可在下方按楼层范围重摘。`,
      "sj-help",
    ),
  );

  const rangeInline = E("div", undefined, "sj-floor-range-inline");
  const fromWrap = E("label", "起始楼层", "sj-inline-num-label");
  const fromInp = E("input");
  fromInp.type = "number";
  fromInp.min = "0";
  fromInp.max = String(maxFloor);
  fromInp.className = "sj-range-num";
  fromInp.setAttribute("aria-label", "起始楼层（自 0 起）");
  fromInp.value = ui.rangeStartInput;
  fromInp.oninput = () => {
    ui.rangeStartInput = fromInp.value;
  };
  fromWrap.append(fromInp);
  const toWrap = E("label", "结束楼层", "sj-inline-num-label");
  const toInp = E("input");
  toInp.type = "number";
  toInp.min = "0";
  toInp.max = String(maxFloor);
  toInp.className = "sj-range-num";
  toInp.setAttribute("aria-label", "结束楼层");
  toInp.value = ui.rangeEndInput;
  toInp.oninput = () => {
    ui.rangeEndInput = toInp.value;
  };
  toWrap.append(toInp);
  rangeInline.append(fromWrap, E("span", "–"), toWrap, E("small", `（共 0–${maxFloor} 楼）`, "sj-help"));
  floorSection.append(rangeInline);

  const parseRange = () => {
    const rawFrom = String(fromInp.value ?? "").trim();
    const rawTo = String(toInp.value ?? "").trim();
    if (rawFrom === "" || rawTo === "")
      throw Error("请填写完整的起始楼层与结束楼层");
    const a = Number.parseInt(rawFrom, 10);
    const b = Number.parseInt(rawTo, 10);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a || b >= j.src.length)
      throw Error(`楼层范围无效，请输入 0 至 ${maxFloor} 之间的整数且起始不大于结束`);
    return [a, b];
  };

  const runFloorRange = async (redo) => {
    const [a, b] = parseRange();
    const turns = M.buildRpTurns(db, j.src).filter((t) => t.endIndex >= a && t.startIndex <= b);
    const targets = redo
      ? turns.filter((t) => {
          const rec = M.findTurnRecord(db, t, branchId);
          return !!rec && !rec.retired;
        })
      : turns.filter((t) => !M.isTurnArchived(db, t, branchId) && !M.isTurnTombstoned(db, t, branchId));
    if (targets.length === 1 && typeof j.summarizeSingleTurn === "function") {
      const res = await j.summarizeSingleTurn(targets[0].compositeKey, {
        redo,
        adoptDirectly: !redo,
      });
      if (redo && res?.draft?.recordId) {
        ui.floorDrafts.set(res.draft.recordId, res.draft);
        ui.render();
      }
      return res;
    }
    return organize(j, a, b, redo);
  };

  const floorActions = E("div", undefined, "sj-primary-actions");
  const rangeBtn = ui.button(floorActions, "整理该范围楼层", () => runFloorRange(false));
  rangeBtn.className = "sj-btn-accent";
  rangeBtn.disabled = locked || !j.src.length;

  const allPendingBtn = ui.button(floorActions, `整理全部待整理 (${pendingCount})`, () =>
    organize(j, 0, maxFloor),
  );
  allPendingBtn.disabled = locked || !pendingCount;

  const redoRangeBtn = ui.button(floorActions, "重摘该范围已有摘要", () => runFloorRange(true));
  redoRangeBtn.disabled = locked || !activeRecords.length;

  if (disabled) {
    const reenable = ui.button(floorActions, "启用往事手账", () =>
      j.setPluginEnabled ? j.setPluginEnabled(true) : j.setPluginDisabled(false),
    );
    reenable.className = "sj-btn-accent";
  }
  floorSection.append(floorActions);

  const ts = j.taskState;
  const latestBranchTask = (db.tasks ?? [])
    .slice()
    .reverse()
    .find((t) => (t.branchId ?? M.DEFAULT_BRANCH_ID) === branchId);

  if (generating && !j.busy && !disabled) {
    const genBox = E("div", undefined, "sj-task-status");
    genBox.dataset.outcome = "running";
    genBox.append(
      E("strong", "酒馆正文正在生成中"),
      E("p", "为避免与正文生成冲突，整理按钮已暂停。若正文已结束但按钮仍被锁定，可点击下方解除等待状态。"),
    );
    ui.button(genBox, "解除等待状态", () => j.forceUnlockTask());
    floorSection.append(genBox);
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
        ["paused", "partial", "stopped", "interrupted"].includes(latestBranchTask.status) &&
        latestBranchTask.kind !== "extract"
      ) {
        const resumeBtn = ui.button(
          ctrlRow,
          latestBranchTask.failed?.length ? "从失败批次继续" : "从断点继续整理",
          () => j.resumeTask(latestBranchTask.id, false),
        );
        resumeBtn.className = "sj-btn-accent";
      }
      ui.button(ctrlRow, "知道了", () => j.clearTaskFeedback());
    }
    statusBox.append(ctrlRow);
    floorSection.append(statusBox);
  } else if (j.busy) {
    const stopRow = E("div", undefined, "sj-inline-row");
    ui.button(stopRow, "暂停批量任务", () => j.pauseTask());
    const cancelBtn = ui.button(stopRow, "取消摘要", () => j.cancelTask());
    cancelBtn.className = "sj-btn-danger";
    floorSection.append(stopRow);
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
    floorSection.append(resumeBox);
  }
  p.append(floorSection);

  // =========================================================================
  // 板块 2：已有摘要 → 合并成总结（独立分区，支持勾选与连选，分页防千楼卡顿）
  // =========================================================================
  const consolidateSection = E("section", undefined, "sj-task-block sj-consolidate-block");
  ui.selectedSummaryIds ??= new Set();
  const validRecIdSet = new Set(activeRecords.map((r) => r.id));
  for (const id of [...ui.selectedSummaryIds]) {
    if (!validRecIdSet.has(id)) ui.selectedSummaryIds.delete(id);
  }

  consolidateSection.append(
    E("h2", "二、已有摘要合并总结"),
    E(
      "p",
      activeRecords.length
        ? `当前有 ${activeRecords.length} 条有效楼层摘要。可按月份自动总结，或勾选/连选多条摘要合并为 1 份阶段总结。`
        : "还没有已生成的楼层摘要；请先在上方将楼层整理成摘要，再在此合并总结。",
      "sj-help",
    ),
  );

  const selectedRecords = activeRecords.filter((r) => ui.selectedSummaryIds.has(r.id));
  const sumActions = E("div", undefined, "sj-primary-actions");
  const mergeSelectedBtn = ui.button(
    sumActions,
    `将已选摘要合并成总结 (${selectedRecords.length})`,
    async () => {
      if (!selectedRecords.length) throw Error("请先勾选或连选至少一条已有摘要");
      const turnIds = selectedRecords.map((r) => r.sourceId).filter(Boolean);
      const startFloor = Math.min(...selectedRecords.map((r) => r.floorRange?.[0] ?? r.index ?? 0));
      const endFloor = Math.max(...selectedRecords.map((r) => r.floorRange?.[1] ?? r.index ?? 0));
      await j.consolidateRange({
        turnIds: turnIds.length ? turnIds : undefined,
        startIndex: turnIds.length ? undefined : startFloor,
        endIndex: turnIds.length ? undefined : endFloor,
        label: `第 ${startFloor}–${endFloor} 楼总结（${selectedRecords.length} 条摘要）`,
      });
      ui.selectedSummaryIds.clear();
      ui.summaryRangeAnchor = null;
    },
  );
  mergeSelectedBtn.className = "sj-btn-accent";
  mergeSelectedBtn.disabled = locked || !selectedRecords.length;

  const autoMonthBtn = ui.button(sumActions, "按月份自动整理成总结", () => consolidate(j));
  autoMonthBtn.disabled = locked || !activeRecords.length;
  consolidateSection.append(sumActions);

  if (activeRecords.length) {
    ui.summaryFilterMonth ??= "all";
    ui.summaryPickerPage ??= 1;
    ui.summaryRangeMode ??= false;
    ui.summaryRangeAnchor ??= null;

    const months = [...new Set(activeRecords.map((r) => (r.date?.value ? r.date.value.slice(0, 7) : "undated")))].sort();
    const filteredRecords = activeRecords.filter((r) => {
      if (ui.summaryFilterMonth === "all") return true;
      const m = r.date?.value ? r.date.value.slice(0, 7) : "undated";
      return m === ui.summaryFilterMonth;
    });
    const PAGE_SIZE = 20;
    const totalPages = Math.max(1, Math.ceil(filteredRecords.length / PAGE_SIZE));
    ui.summaryPickerPage = Math.max(1, Math.min(totalPages, ui.summaryPickerPage));
    const pageStart = (ui.summaryPickerPage - 1) * PAGE_SIZE;
    const pageRecords = filteredRecords.slice(pageStart, pageStart + PAGE_SIZE);

    const picker = disclosure(
      consolidateSection,
      `选择要总结的摘要（已选 ${selectedRecords.length} / 共 ${activeRecords.length} 条）`,
      activeRecords.length <= 20 || selectedRecords.length > 0 || !!ui.summaryRangeMode,
      "sj-summary-picker",
      "tasks:summary-picker",
    );

    const pickerTools = E("div", undefined, "sj-inline-row sj-picker-tools");
    if (months.length > 1) {
      const mSel = E("select");
      mSel.setAttribute("aria-label", "按月份筛选摘要");
      const allOpt = E("option", `全部月份 (${activeRecords.length})`);
      allOpt.value = "all";
      mSel.append(allOpt);
      for (const m of months) {
        const opt = E("option", m === "undated" ? "日期待确认" : m);
        opt.value = m;
        mSel.append(opt);
      }
      mSel.value = ui.summaryFilterMonth;
      mSel.onchange = () => {
        ui.summaryFilterMonth = mSel.value;
        ui.summaryPickerPage = 1;
        ui.summaryRangeAnchor = null;
        ui.render();
      };
      pickerTools.append(mSel);
    }

    const rangeToggle = ui.button(
      pickerTools,
      ui.summaryRangeMode ? "连选模式：开启" : "连选模式",
      () => {
        ui.summaryRangeMode = !ui.summaryRangeMode;
        ui.summaryRangeAnchor = null;
        ui.render();
      },
    );
    if (ui.summaryRangeMode) rangeToggle.className = "sj-btn-accent";
    rangeToggle.title = "开启后先点起点、再点终点，自动勾选中间全部摘要（桌面端也可直接 Shift+点击连选）";

    ui.button(pickerTools, "全选本页", () => {
      for (const r of pageRecords) ui.selectedSummaryIds.add(r.id);
      ui.render();
    });
    ui.button(pickerTools, "清空已选", () => {
      ui.selectedSummaryIds.clear();
      ui.summaryRangeAnchor = null;
      ui.render();
    });
    picker.append(pickerTools);

    if (ui.summaryRangeMode) {
      picker.append(
        E(
          "small",
          ui.summaryRangeAnchor
            ? "已设起点，请点击另一条摘要作为终点完成连选。"
            : "连选模式已开启：请点击第一条摘要作为起点（桌面端也支持直接 Shift+点击）。",
          "sj-help",
        ),
      );
    }

    const list = E("div", undefined, "sj-summary-select-list");
    for (let i = 0; i < pageRecords.length; i++) {
      const rec = pageRecords[i];
      const globalIdx = pageStart + i;
      const checked = ui.selectedSummaryIds.has(rec.id);
      const isAnchor = ui.summaryRangeAnchor === rec.id;
      const row = E(
        "button",
        undefined,
        `sj-summary-select-row${checked ? " is-selected" : ""}${isAnchor ? " is-anchor" : ""}`,
      );
      row.type = "button";
      row.dataset.sjRecordId = rec.id;
      row.setAttribute("aria-pressed", String(checked));

      const floorTag =
        Array.isArray(rec.floorRange) && rec.floorRange[0] !== rec.floorRange[1]
          ? `#${rec.floorRange[0]}–${rec.floorRange[1]}`
          : `#${rec.index ?? 0}`;
      const dateTag = rec.date?.value ? formatDateLabel(rec.date) : "";
      const snippet = String(rec.text ?? "").replace(/\s+/g, " ").trim().slice(0, 48);

      row.append(
        E("span", checked ? "✓" : "", "sj-check-box"),
        E("strong", floorTag, "sj-floor-tag"),
        dateTag ? E("small", dateTag, "sj-date-tag") : "",
        E("span", snippet + (String(rec.text ?? "").trim().length > 48 ? "…" : ""), "sj-snippet"),
      );

      row.onclick = (ev) => {
        const useRange = ev.shiftKey || ui.summaryRangeMode;
        if (useRange && ui.summaryRangeAnchor) {
          const anchorIdx = filteredRecords.findIndex((x) => x.id === ui.summaryRangeAnchor);
          if (anchorIdx >= 0) {
            const lo = Math.min(anchorIdx, globalIdx);
            const hi = Math.max(anchorIdx, globalIdx);
            for (let k = lo; k <= hi; k++) ui.selectedSummaryIds.add(filteredRecords[k].id);
            ui.summaryRangeAnchor = ui.summaryRangeMode ? null : rec.id;
            ui.render();
            return;
          }
        }
        if (ui.summaryRangeMode) {
          ui.selectedSummaryIds.add(rec.id);
          ui.summaryRangeAnchor = rec.id;
        } else {
          if (checked) ui.selectedSummaryIds.delete(rec.id);
          else ui.selectedSummaryIds.add(rec.id);
          ui.summaryRangeAnchor = rec.id;
        }
        ui.render();
      };
      list.append(row);
    }
    picker.append(list);

    if (totalPages > 1) {
      const pager = E("div", undefined, "sj-pager");
      const prevBtn = ui.button(pager, "上一页", () => {
        ui.summaryPickerPage = Math.max(1, ui.summaryPickerPage - 1);
        ui.render();
      });
      prevBtn.disabled = ui.summaryPickerPage <= 1;
      pager.append(E("small", `第 ${ui.summaryPickerPage} / ${totalPages} 页 · 共 ${filteredRecords.length} 条`));
      const nextBtn = ui.button(pager, "下一页", () => {
        ui.summaryPickerPage = Math.min(totalPages, ui.summaryPickerPage + 1);
        ui.render();
      });
      nextBtn.disabled = ui.summaryPickerPage >= totalPages;
      picker.append(pager);
    }
  }
  p.append(consolidateSection);

  // 3. 运行模式与摘要方式
  const modeBox = disclosure(p, "运行模式与摘要方式", false, "", "tasks:mode");
  const currentModeValue = disabled ? "disabled" : (s.summaryMode ?? "manual");
  const mode = ui.select(modeBox, "运行模式", currentModeValue, [
    ["manual", "手动总结（不自动触发，仅在手动整理/选范围时走总结链路）"],
    ["auto", "自动摘要（滑动窗口滑出旧回合时逐回合走摘要链路）"],
    ["extract", "正文提取（自动读取正文已有摘要标签，不调用 API）"],
    ["disabled", "停用插件（暂停自动摘要、手动整理与上下文注入，保持完全只读）"],
  ]);
  modeBox.append(
    E(
      "small",
      "切换方式不会删除已有摘要与原文；停用插件时完全不干预正常对话与上下文。",
      "sj-help",
    ),
  );
  const modeRow = E("div", undefined, "sj-inline-row");
  ui.button(modeRow, "保存运行模式", async () => {
    if (mode.value === "disabled") {
      await (j.setPluginEnabled ? j.setPluginEnabled(false) : j.setPluginDisabled(true));
    } else {
      if (disabled) {
        await (j.setPluginEnabled ? j.setPluginEnabled(true) : j.setPluginDisabled(false));
      }
      await j.change(() => {
        s.pluginDisabled = false;
        s.summaryMode = mode.value;
        s.autoExtract = mode.value === "extract";
      }, "切换摘要方式");
    }
  });
  if (!disabled) {
    const extBtn = ui.button(modeRow, "仅从正文提取已有标签", () =>
      organize(j, 0, maxFloor, false, { extractOnly: true }),
    );
    extBtn.disabled = locked || !j.src.length;
  }
  modeBox.append(modeRow);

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

  // 总结草稿审核区（兼容年月阶段总结与手动范围总结）
  for (const draft of db.archiveDrafts ?? []) {
    const card = E("section", undefined, "sj-draft");
    const draftTitle =
      draft.kind === "range"
        ? `${draft.label || `第 ${draft.rangeStart ?? 0}–${draft.rangeEnd ?? 0} 楼范围总结`} · 范围总结草稿（来源 ${draft.sources?.length ?? 0} 条）`
        : `${formatDateLabel(draft.period)} · 总结草稿`;
    card.append(E("h3", draftTitle));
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

  // 最近整理任务进度、清理、保留上限、断点续跑与可读化处理详情
  if (db.tasks?.length || !ui.isReadonly()) {
    const tasksSection = E("section");
    tasksSection.append(E("h2", `整理任务记录${db.tasks?.length ? `（${db.tasks.length} 条）` : ""}`));

    if (!ui.isReadonly()) {
      const cleanupBar = E("div", undefined, "sj-task-cleanup-bar");
      const cleanupBtns = E("div", undefined, "sj-inline-row");
      inlineConfirmButton(
        ui,
        cleanupBtns,
        "清理已完成",
        "确认清理已完成任务？",
        () => j.clearTasks({ scope: "done" }),
        { className: "", title: "仅清理已完成任务记录，不删除摘要与原楼层" },
      ).disabled = !(db.tasks ?? []).some((t) => t.status === "done");

      inlineConfirmButton(
        ui,
        cleanupBtns,
        "清理失败/待继续",
        "确认清理失败/待继续任务？",
        () => j.clearTasks({ scope: "failed" }),
        { className: "", title: "仅清理失败/暂停/停止任务记录，运行中自动跳过" },
      ).disabled = !(db.tasks ?? []).some((t) =>
        ["failed", "partial", "paused", "stopped", "interrupted"].includes(t.status),
      );

      inlineConfirmButton(
        ui,
        cleanupBtns,
        "一键清空记录",
        "再次点击确认清空全部任务记录",
        () => j.clearTasks({ scope: "all" }),
        { title: "仅清空非运行中任务记录，绝不删除已归档摘要与原楼层" },
      ).disabled = !(db.tasks ?? []).some((t) => t.status !== "running");

      const retRow = E("div", undefined, "sj-retention-row");
      const retInput = E("input");
      retInput.type = "number";
      retInput.min = "0";
      retInput.className = "sj-range-num";
      retInput.setAttribute("aria-label", "已完成任务保留上限");
      retInput.value = String(s.taskRetention ?? 20);
      retRow.append(E("small", "自动保留已完成上限"), retInput);
      ui.button(retRow, "保存上限", () =>
        j.change(() => {
          const val = Number.parseInt(String(retInput.value ?? "").trim(), 10);
          if (!Number.isSafeInteger(val) || val < 0)
            throw Error("任务保留上限须为非负整数");
          s.taskRetention = val;
        }, "保存任务记录保留上限"),
      );
      cleanupBar.append(cleanupBtns, retRow);
      tasksSection.append(cleanupBar);
    }

    if (!db.tasks?.length) {
      tasksSection.append(E("small", "暂无整理任务记录。", "sj-help"));
    }

    for (const task of [...(db.tasks ?? [])].reverse()) {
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
        "",
        `task:${task.id}`,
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
      const taskCtrlRow = E("div", undefined, "sj-inline-row");
      if (!disabled && task.status !== "done" && task.kind !== "extract" && !j.busy) {
        ui.button(
          taskCtrlRow,
          task.failed.length ? "从失败批次继续" : "从断点继续整理",
          () => j.resumeTask(task.id, false),
        );
        ui.button(taskCtrlRow, "逐回合补齐未完成项", () =>
          j.resumeTask(task.id, true),
        );
      }
      if (!ui.isReadonly()) {
        const delTaskBtn = inlineConfirmButton(
          ui,
          taskCtrlRow,
          "删除此记录",
          "确认删除此记录？",
          () => j.deleteTask(task.id),
          { title: "仅删除此条任务日志，不影响已归档摘要与原楼层" },
        );
        delTaskBtn.disabled = task.status === "running";
      }
      if (taskCtrlRow.children.length) d.append(taskCtrlRow);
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
