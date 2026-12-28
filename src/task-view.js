import { adoptReviewedBatch, isolationFloors, patchQuarantinedFloor, retryQuarantinedBatch, skipQuarantinedBatch, previewBackfill } from "./tasks.js";
import { estimateBackfillCost } from "./backfill-planner.js";
import { activeBranchId, DEFAULT_BRANCH_ID, pendingTurns } from "./model.js";
import { isSkippedTarget } from "./batch-resilience.js";
import { formatDateLabel } from "./time.js";
import * as Organize from "./organize.js";
import { formatExternalHiddenNotice } from "./external-hidden.js";
import { E, disclosure } from "./ui-dom.js";

function clearNode(node) {
  if (typeof node.replaceChildren === "function") node.replaceChildren();
  else node.children.length = 0;
}

function currentGaps(j) {
  const { scope, gapSourceIds } = j.preview ?? {};
  if (!gapSourceIds?.length) return [];
  if (scope && (scope.owner !== j.owner || scope.epoch !== j.epoch ||
      scope.bookId !== j.db.bookId || scope.branchId !== activeBranchId(j.db) ||
      scope.revision !== j.db.revision || scope.window !== j.db.settings.window)) return [];
  const ids = new Set(gapSourceIds);
  return j.hiddenOwnership()
    .filter(row => row.hidden && row.owner === "storyJournalHidden" && ids.has(row.sourceId))
    .map(row => row.sourceId);
}

function renderDrafts(ui, parent, action) {
  const j = ui.j, db = j.db, branch = activeBranchId(db);
  const local = item => !item.imported && (!item.owner || item.owner === j.owner) &&
    (item.branchId ?? DEFAULT_BRANCH_ID) === branch;

  function review(title, draft, accept, discard) {
    const card = E("article", undefined, "sj-draft sj-task-draft");
    card.append(E("h3", title), E("p", draft.text, "sj-narrative"));
    const row = E("div", undefined, "sj-inline-row");
    action(row, "确认采用", accept).className = "sj-btn-accent";
    action(row, "放弃草稿", discard);
    card.append(row);
    parent.append(card);
  }

  for (const draft of db.archiveDrafts ?? []) {
    if (!local(draft) || draft.valid === false) continue;
    const label = draft.kind === "range" ? draft.label || "范围" : formatDateLabel(draft.period);
    review(label + " · 总结草稿", draft, () => j.adoptArchive(draft),
      () => j.change(book => {
        book.archiveDrafts = book.archiveDrafts.filter(item => item !== draft);
      }, "放弃总结草稿"));
  }
  for (const task of db.tasks ?? []) {
    if (!local(task)) continue;
    for (const item of [...(task.quarantinedDrafts ?? []), ...(task.uncertainBatches ?? [])]) {
      const uncertain = task.uncertainBatches?.includes(item);
      const row = E("div", undefined, "sj-inline-row");
      row.append(E("small", uncertain ? "在途未知" : item.review ? "待复核" : "缺复核", "sj-help"),
        E("span", [...new Set(item.floorRange)].join("–") + " 楼"));
      if (item.review && !task.regenerate) action(row, "采用", () => adoptReviewedBatch(j, task, item));
      let timer, deadline = 0;
      const retry = action(row, "重发", async () => {
        clearTimeout(timer);
        if (uncertain && Date.now() >= deadline) {
          deadline = Date.now() + 3000;
          retry.textContent = "确认重发";
          timer = setTimeout(() => { deadline = 0; retry.textContent = "重发"; }, 3000);
          timer.unref?.();
          return;
        }
        deadline = 0;
        retry.textContent = "重发";
        retry.disabled = true;
        try { await retryQuarantinedBatch(j, task, item); }
        finally { retry.disabled = false; }
      });
      action(row, "跳过", () => skipQuarantinedBatch(j, task, item));
      let editor;
      action(row, "补录", () => {
        if (editor) { editor.hidden = !editor.hidden; return; }
        const floor = isolationFloors(j, task, item)
          .find(i => !item.patchedFloors?.includes(i));
        if (floor == null) return;
        editor = E("div", undefined, "sj-inline-row");
        const input = E("input");
        input.placeholder = floor + " 楼摘要";
        input.setAttribute?.("aria-label", input.placeholder);
        editor.append(input);
        action(editor, "保存", () => patchQuarantinedFloor(j, task, item, floor, input.value));
        row.append(editor);
        input.focus?.();
      });
      parent.append(row);
    }
    for (const draft of task.drafts ?? []) {
      if (draft.accepted || (draft.branchId && draft.branchId !== branch)) continue;
      const floors = [...new Set(draft.floorRange ?? [])].join("–");
      review((floors ? "第 " + floors + " 楼 · " : "") + "摘要草稿（采用后替换旧摘要）",
        draft, () => j.adoptSummaryDraft(task.id, draft.sourceId),
        () => j.change(() => { draft.accepted = true; }, "放弃摘要草稿"));
    }
  }
}

export function taskView(ui, parent) {
  const j = ui.j, db = j.db, epoch = j.epoch, branch = activeBranchId(db);
  const current = () => ui.j === j && j.db === db && j.epoch === epoch &&
    activeBranchId(db) === branch;
  const enabled = () => j.isPluginEnabled?.() ?? !j.isPluginDisabled?.();
  const running = () => j.busy || j.taskState?.running;
  const locked = () => !current() || ui.isReadonly() || !enabled() ||
    running() || j.isMainGenerating() || j.generation;

  if (running()) {
    const state = j.taskState ?? {};
    const status = E("div", undefined, "sj-task-status sj-task-running");
    status.append(E("strong", state.phase || "正在整理"));
    if (state.total) status.append(E("span", ` 已完成 ${state.done ?? 0}/${state.total} `));
    if (!ui.isReadonly()) {
      ui.button(status, "停止整理", () => {
        if (current() && running() && !ui.isReadonly()) j.cancelTask();
      }).className = "sj-btn-danger";
    }
    parent.append(status);
  }
  if (!enabled() || ui.isReadonly()) return;

  function action(row, label, fn) {
    const button = ui.button(row, label, () => {
      if (!button.disabled && !locked()) return fn();
    });
    button.disabled = !!locked();
    return button;
  }

  const pending = pendingTurns(db, j.src).filter(t => !isSkippedTarget(db, branch, t)).length;
  const actions = E("div", undefined, "sj-inline-row sj-task-actions");
  const confirmHost = E("div");
  const clearAudit = () => {
    if (ui._extHiddenAudit?.owner === j.owner && ui._extHiddenAudit?.epoch === epoch) {
      ui._extHiddenAudit = null;
    }
    clearNode(confirmHost);
  };
  const renderConfirm = (audit, backfill) => {
    clearNode(confirmHost);
    if (!audit?.externalHiddenIds?.length) {
      clearAudit();
      return;
    }
    ui._extHiddenAudit = { owner: j.owner, epoch, branch, audit, backfill };
    const extCount = audit.externalHiddenIds.length;
    const skipCount = Number.isInteger(audit.skipCount)
      ? audit.skipCount
      : (audit.visibleIds?.length ?? 0) + (audit.sjHiddenIds?.length ?? 0);
    const allCount = Number.isInteger(audit.allCount)
      ? audit.allCount
      : skipCount + extCount;

    const bar = E("aside", undefined, "sj-ext-hidden-confirm");
    bar.setAttribute?.("role", "region");
    bar.append(E("span", formatExternalHiddenNotice(audit)));
    const row = E("div", undefined, "sj-inline-row");
    const runWithChoice = async (includeExternalHidden) => {
      try {
        clearAudit();
        await Organize.organize(j, 0, j.src.length - 1, false, {
          ...backfill,
          includeExternalHidden,
          externalHiddenFingerprint: audit.fingerprint,
        });
      } catch (err) {
        if (err?.code === "SCOPE_DRIFT" && typeof Organize.auditOrganizeRange === "function") {
          const fresh = await Organize.auditOrganizeRange(j, 0, j.src.length - 1);
          if (current() && fresh?.externalHiddenIds?.length) {
            renderConfirm(fresh, backfill);
            return;
          }
        }
        throw err;
      }
    };
    const skipBtn = action(row, backfill ? "跳过外部隐藏并补整理" : `跳过外部隐藏（整理 ${skipCount} 条）`, () => runWithChoice(false));
    skipBtn.className = "sj-btn-accent";
    if (!backfill) action(row, `包含外部隐藏（整理 ${allCount} 条）`, () => runWithChoice(true));
    bar.append(row);
    confirmHost.append(bar);
    skipBtn.focus?.();
  };

  const summarize = action(actions, "整理摘要", async () => {
    if (typeof Organize.auditOrganizeRange === "function") {
      const audit = await Organize.auditOrganizeRange(j, 0, j.src.length - 1);
      if (current() && audit?.externalHiddenIds?.length) {
        renderConfirm(audit);
        return;
      }
    }
    clearAudit();
    return Organize.organize(j);
  });
  summarize.disabled ||= !pending;
  summarize.className = "sj-task-summarize";
  // Keep the pair together when the first action wraps on narrow screens.
  const pair = E("div", undefined, "sj-primary-actions sj-task-pair");
  action(pair, "整理成总结", () => Organize.consolidate(j)).className = "sj-task-consolidate";
  action(pair, "恢复隐藏", async () => {
    const count = await j.restoreAllHidden();
    if (current()) globalThis.toastr?.success(
      `已恢复 ${count} 层，当前聊天的自动隐藏已关闭。`, "今日说法");
  }).className = "sj-task-restore";
  actions.append(pair);
  parent.append(actions);
  const plan = previewBackfill(j);
  if (plan.totalPendingTurns) {
    const bar = E("div", undefined, "sj-inline-row sj-backfill-bar");
    const cost = estimateBackfillCost(plan.waves);
    const tok = n => n < 1000 ? n : Math.ceil(n / 1000) + "k";
    bar.append(E("span", `待整理 ${cost.turns} · ${cost.waves} 波 · ~${tok(cost.minTokens)}–${tok(cost.maxTokens)} tok` +
      (plan.externalHiddenCount ? ` · 外部隐藏 ${plan.externalHiddenCount}` : "")));
    let recent = true, cap = 5;
    const order = action(bar, "近期优先", () => {
      clearAudit();
      recent = !recent;
      order.textContent = recent ? "近期优先" : "顺序";
    });
    const budget = action(bar, "5 次", () => {
      clearAudit();
      cap = cap === 20 ? 5 : cap * 2;
      budget.textContent = cap + " 次";
    });
    action(bar, "补整理", async () => {
      const options = { backfillOrder: recent ? "recent_first" : "chronological", maxCallsPerRun: cap,
        resumeBackfill: true };
      const audit = Organize.auditOrganizeRange(j, 0, j.src.length - 1);
      if (audit.externalHiddenIds.length) return renderConfirm(audit, options);
      clearAudit();
      return Organize.organize(j, 0, j.src.length - 1, false,
        { ...options, externalHiddenFingerprint: audit.fingerprint });
    });
    parent.append(bar);
  }
  parent.append(confirmHost);
  if (
    ui._extHiddenAudit?.owner === j.owner &&
    ui._extHiddenAudit?.epoch === epoch &&
    ui._extHiddenAudit?.branch === branch &&
    ui._extHiddenAudit?.audit?.externalHiddenIds?.length
  ) {
    renderConfirm(ui._extHiddenAudit.audit, ui._extHiddenAudit.backfill);
  }

  const gaps = currentGaps(j);
  if (gaps.length) {
    const notice = E("aside", undefined, "sj-task-gap");
    notice.append(E("span", `${gaps.length} 层隐藏正文缺少有效替代。`));
    action(notice, "仅恢复缺口", () => {
      const latest = new Set(currentGaps(j));
      const ids = gaps.filter(id => latest.has(id));
      if (ids.length) return j.restoreGaps(ids);
    });
    parent.append(notice);
  }
  if (!running() && j.taskState?.outcome === "empty")
    parent.append(E("p", j.taskState.message, "sj-help"));

  renderDrafts(ui, parent, action);
  const box = disclosure(parent, "摘要方式", false, "sj-task-mode", "tasks:mode");
  const mode = ui.select(box, "运行模式", db.settings.summaryMode ?? "manual", [
    ["manual", "手动整理"],
    ["auto", "自动摘要"],
    ["extract", "自动提取正文标签（不调用 API）"],
  ]);
  mode.disabled = !!locked();
  const row = E("div", undefined, "sj-inline-row");
  action(row, "保存运行模式", () => j.change(book => {
    book.settings.summaryMode = mode.value;
    book.settings.autoExtract = mode.value === "extract";
  }, "切换摘要方式"));
  action(row, "仅从正文提取已有标签", () =>
    Organize.organize(j, 0, j.src.length - 1, false, { extractOnly: true })).disabled ||= !j.src.length;
  box.append(row);
}
