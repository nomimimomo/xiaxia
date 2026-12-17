import { activeBranchId, DEFAULT_BRANCH_ID, pendingTurns } from "./model.js";
import { formatDateLabel } from "./time.js";
import { organize, consolidate } from "./organize.js";
import { E, disclosure } from "./ui-dom.js";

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

  const pending = pendingTurns(db, j.src).length;
  const actions = E("div", undefined, "sj-inline-row sj-task-actions");
  const summarize = action(actions, "整理摘要", () => organize(j));
  summarize.disabled ||= !pending;
  summarize.className = "sj-task-summarize";
  // Keep the pair together when the first action wraps on narrow screens.
  const pair = E("div", undefined, "sj-primary-actions sj-task-pair");
  action(pair, "整理成总结", () => consolidate(j)).className = "sj-task-consolidate";
  action(pair, "恢复隐藏", async () => {
    const count = await j.restoreAllHidden();
    if (current()) globalThis.toastr?.success(
      `已恢复 ${count} 层，当前聊天的自动隐藏已关闭。`, "今日说法");
  }).className = "sj-task-restore";
  actions.append(pair);
  parent.append(actions, E("small",
    `待整理 ${pending} 回合。恢复隐藏仅恢复今日说法隐藏的正文，并关闭本聊天的自动隐藏。`,
    "sj-help"));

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
  const box = disclosure(parent, "运行模式与摘要方式", false, "sj-task-mode", "tasks:mode");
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
    organize(j, 0, j.src.length - 1, false, { extractOnly: true })).disabled ||= !j.src.length;
  box.append(row);
}
