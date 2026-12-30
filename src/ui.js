import { exportDiagnosticText } from "./env-compat.js";
import { Journal } from "./journal.js";
import { listBooks, readBook, openBookChat, isSameBook } from "./library.js";
import { FloorSelection } from "./selection.js";
import { reminderItems } from "./reminders.js";
import { importantCandidates, importantWords } from "./important-dates.js";
import { bindPanelViewport } from "./viewport.js";
import { taskView } from "./task-view.js";
import { configuration } from "./configuration.js";
import { E, copyTextWithFallback, downloadJson, disclosure } from "./ui-dom.js";
import { paginateChunks } from "./ui-range.js";
import { exportPrecheck, completeExport, importConflicts } from "./transfer.js";
import { createLazyLoader } from "./lazy-loader.js";
import { resolveFloorToEntries } from "./jump-resolver.js";

const loadLazyModule = (spec) => {
  switch (spec) {
    case "./context-explain.js": return import("./context-explain.js");
    case "./diagnostics-export.js": return import("./diagnostics-export.js");
    case "./dom-probe-adapter.js": return import("./dom-probe-adapter.js");
    case "./third-party-probe.js": return import("./third-party-probe.js");
    case "./recovery-v2.js": return import("./recovery-v2.js");
    case "./e2e-runner.js": return import("./e2e-runner.js");
    case "./host-probe.js": return import("./host-probe.js");
    case "./runtime-self-check.js": return import("./runtime-self-check.js");
    case "./journal-markdown.js": return import("./journal-markdown.js");
    default: return Promise.reject(Error("Unknown lazy module: " + spec));
  }
};
import { renderShelf, cancelShelf } from "./ui-shelf.js";
import {
  renderMemories,
  renderMemoryRows,
  renderRecordCard,
  renderArchiveCard,
  renderSourceReader,
  renderDraftBox,
} from "./ui-memories.js";
import { renderHandbook } from "./ui-handbook.js";
import { APP_VERSION } from "./version.js";
import * as M from "./model.js";

export class JournalUI {
  constructor(j) {
    this.j = j;
    this.lazy = createLazyLoader({
      importer: loadLazyModule,
      getChatEpoch: () => this.j.epoch,
    });
    this.recentPovIds = [];
    this.povMoreOpen = false;
    this.povSearchQuery = "";
    this.memQuickFilter = { actor: null, location: null, onlyImportant: false, onlyOpenLoop: false };
    this.j.onAnnotationJump = this.onJump = ({ recordId, floor }) => {
      if (this.destroyed) return;
      this.view = "memories";
      let targetId = recordId;
      if (!targetId && Number.isInteger(floor) && this.j.db) {
        const hits = resolveFloorToEntries(this.j.db.records ?? [], floor);
        targetId = hits[0]?.id ?? null;
      }
      this.showPanel();
      this.render();
      if (targetId) {
        const el = this.root.querySelector(`[data-record-id="${targetId}"], [data-sj-record-id="${targetId}"]`);
        el?.scrollIntoView?.({ behavior: "smooth", block: "center" });
      }
    };
    this.liveJournal = j;
    this.selection = new FloorSelection(this);
    this.books = [];
    this.notices = new Set();
    this.drafts = new Map();
    this.openEditors = new Set();
    this.observers = [];
    this.renderEpoch = j.epoch;
    this.query = "";
    this.shelfQuery = "";
    this.view = "shelf";
    this.hasOpened = false;
    this.lastLiveOwner = null;
    this.userChoseShelf = false;
    this.selectedBatches = new Set();
    this.floorDrafts = new Map();
    this.openTaskDetails = new Set();
    this.confirmDeleteKey = "";
    this.promptSaveStatus = "";
    this.v2ImportPreview = null;
    this.v2ImportDecisions = new Map();
    this.cleanSaveStatus = "";
    this.rangeStateKey = "";
    this.rangeStartInput = "";
    this.rangeEndInput = "";
    this.exportPrecheckData = null;
    this.exportStatusText = "";
    this.turnFilter = "all";
    this.turnPage = 1;
    this.turnRangeMode = "floor";
    this.turnRangeFrom = "";
    this.turnRangeTo = "";
    this._savedScrollTop = 0;
    this._savedView = "";
    this._savedDisclosures = new Set();
    this.root = E("dialog", undefined, "sj-book");
    this.root.id = "sj-journal";
    this.panelGeneration = 0;
    this.onCompositionStart = () => { this.composing = true; };
    this.onCompositionEnd = () => {
      this.composing = false;
      const panel = this.viewport;
      if (this.pendingRender) queueMicrotask(() => {
        if (panel === this.viewport && this.pendingRender && this.root.open) this.render();
      });
    };
    j.onUpdate = this.onUpdate = () => {
      if (this.destroyed) return;
      if (this.j === j) {
        this.notifyDates();
        this.notifyReminders();
      }
      if (this.root.open) this.render();
    };
  }

  showPanel() {
    if (this.destroyed || this.root.open) return;
    // Native close events may still be queued when the user reopens.
    this.viewport?.dispose();
    document.body.append(this.root);
    try {
      this.root.showModal();
    } catch (error) {
      this.releasePanel();
      throw error;
    }
    this.root.addEventListener("compositionstart", this.onCompositionStart);
    this.root.addEventListener("compositionend", this.onCompositionEnd);
    this.viewport = bindPanelViewport(this.root, () => ({}), window, () => this.releasePanel());
    this.viewport.update();
  }

  disconnectObservers() {
    for (const observer of this.observers.splice(0)) observer.disconnect();
  }

  releasePanel() {
    this.panelGeneration++;
    this.viewport = null;
    this.loadingShelf = this.pendingRender = this.composing = false;
    cancelShelf(this);
    this.root.removeEventListener?.("compositionstart", this.onCompositionStart);
    this.root.removeEventListener?.("compositionend", this.onCompositionEnd);
    this.disconnectObservers();
    this.root.replaceChildren();
    this.root.remove();
  }

  close() {
    if (this.root.open) this.root.close();
    this.viewport?.dispose();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.liveJournal.onUpdate === this.onUpdate) this.liveJournal.onUpdate = undefined;
    if (this.liveJournal.onAnnotationJump === this.onJump) this.liveJournal.onAnnotationJump = undefined;
    this.lazy.clear();
    if (this.viewport) this.close();
    else this.releasePanel();
  }

  isReadonly() {
    return this.j.isReadOnly();
  }

  notifyDates() {
    if (!this.j.db || this.isReadonly() || this.j.isPluginDisabled?.()) return;
    const candidates = importantCandidates(this.j.db);
    const key = this.j.owner + ":" + candidates.map((x) => x.id).join(",");
    if (!candidates.length || this.dateNoticeKey === key) return;
    this.dateNoticeKey = key;
    if (!this.root.open) {
      globalThis.toastr?.info(
        "发现可能值得记录的重要日期，点此到手账确认。",
        "今日说法",
        {
          onclick: () =>
            this.run(async () => {
              this.showPanel();
              const generation = this.panelGeneration;
              await this.openCurrent();
              if (generation !== this.panelGeneration) return;
              this.view = "handbook";
              this.render();
            }),
          timeOut: 8000,
        },
      );
    }
  }

  notifyReminders() {
    if (!this.j.db || this.isReadonly() || !this.j.hasChat) return;
    for (const item of reminderItems(this.j)) {
      const key = this.j.owner + ":" + item.key;
      if (this.notices.has(key)) continue;
      this.notices.add(key);
      globalThis.toastr?.info(item.text, "今日说法", {
        timeOut: 7000,
        onclick: () =>
          this.run(async () => {
            this.showPanel();
            const generation = this.panelGeneration;
            if (this.view === "shelf" && this.liveJournal.hasActiveChat()) {
              await this.openCurrent();
            }
            if (generation !== this.panelGeneration) return;
            this.view = item.view;
            this.render();
          }),
      });
    }
  }

  button(parent, text, fn) {
    const b = E("button", text);
    b.type = "button";
    b.onclick = () => {
      if (text === "取消") {
        const scope =
          parent.closest("[data-record-id]")?.dataset.recordId ?? "";
        for (const key of this.drafts.keys())
          if (key.startsWith(this.view + ":" + scope + ":"))
            this.drafts.delete(key);
      }
      return this.run(fn);
    };
    parent.append(b);
    return b;
  }

  async run(fn) {
    if (this.destroyed) return;
    const generation = this.panelGeneration;
    const source = this.j, epoch = source.epoch, owner = source.owner;
    const stale = () => this.destroyed || generation !== this.panelGeneration ||
      (this.j === source && source.epoch !== epoch && source.owner !== owner);
    const startView = this.view,
      startRevision = this.j.db?.revision;
    let success = false;
    const snapshotState = () =>
      [
        this.j.db?.revision,
        this.j.db?.bookId,
        this.j.db?.records?.length,
        this.j.db?.tasks?.length,
        this.j.busy,
        this.j.paused,
        this.j.isMainGenerating?.() ?? this.j.generation,
        this.j.taskState?.outcome,
        this.j.taskState?.updatedAt,
        this.j.db?.activeBranchId,
        this.j.db?.branchAlert?.kind,
        this.j.isPluginDisabled?.(),
        this.j.remoteStale,
        this.floorDrafts.size,
        [...this.floorDrafts.entries()]
          .map(([k, d]) => `${k}:${d?.text?.length ?? 0}`)
          .join(","),
        this.confirmDeleteKey,
        this.promptSaveStatus,
        this.cleanSaveStatus,
        this.view,
        this.query,
        this.error,
        this.calendarMode,
        this.calendarMonth,
        this.calendarYear,
        this.calendarFilter,
        this.calendarDay,
        this.calendarCollapsed,
        this.loadingShelf,
      ].join("|");
    const state = snapshotState();
    try {
      await fn();
      success = true;
    } catch (e) {
      if (stale()) return;
      this.error = e.message;
      if (this.j.db) M.log(this.j.db, "错误", e.message);
    }
    if (stale()) return;
    if (success && startView !== "settings" && this.j.db?.revision !== startRevision) {
      for (const key of this.drafts.keys())
        if (key.startsWith(startView + ":")) this.drafts.delete(key);
    }
    this.syncHost?.();
    if (state !== snapshotState()) this.render();
  }

  async open() {
    if (this.destroyed) return;
    this.showPanel();
    const panel = this.viewport;
    const currentOwner = this.liveJournal.identity();
    const hasChat = this.liveJournal.hasActiveChat();
    if (!this.liveJournal.db || this.liveJournal.owner !== currentOwner) {
      await this.liveJournal.load();
      if (panel !== this.viewport) return;
    }
    // Reconcile host generation signal immediately on open so stale generation flags never lock buttons.
    this.liveJournal.isMainGenerating?.();

    const sameLiveChat =
      this.hasOpened && this.lastLiveOwner === currentOwner;
    this.lastLiveOwner = currentOwner;
    this.hasOpened = true;

    // 1) Reopen with unchanged host chat: preserve the user's last view / book state.
    if (sameLiveChat) {
      if (this.view !== "shelf" && this.j?.db) {
        if (this.j === this.liveJournal && hasChat && !this.j.busy) {
          await this.j.refresh();
          if (panel !== this.viewport) return;
        }
        this.render();
        return;
      }
      if (this.view === "shelf" && (!hasChat || this.userChoseShelf)) {
        this.render();
        await this.refreshShelf();
        return;
      }
    }

    // 2) First open or host chat switched: land directly in active chat if open, else shelf.
    this.j = this.liveJournal;
    this.activeBook = null;
    this.userChoseShelf = false;
    this.error = "";
    this.promptSaveStatus = "";
    this.cleanSaveStatus = "";
    this.floorDrafts.clear();
    this.openTaskDetails.clear();
    this.confirmDeleteKey = "";
    this.selectedBatches.clear();
    this.rangeStateKey = "";
    this.resetCalendarState();

    if (hasChat) {
      this.view = "memories";
      if (!this.j.busy) await this.j.refresh();
      if (panel !== this.viewport) return;
      this.render();
    } else {
      this.view = "shelf";
      this.render();
      await this.refreshShelf();
    }
  }

  resetCalendarState() {
    this.calendarMode = undefined;
    this.calendarMonth = undefined;
    this.calendarYear = undefined;
    this.calendarFilter = "";
    this.calendarDay = "";
    this.calendarCollapsed = false;
  }

  async refreshShelf() {
    const generation = this.panelGeneration;
    this.loadingShelf = true;
    this.render();
    try {
      const books = await listBooks(this.liveJournal.context());
      if (generation === this.panelGeneration) this.books = books;
    } catch (e) {
      if (generation !== this.panelGeneration) return;
      this.error = "书架暂时未能读取：" + e.message;
      this.books = [];
    } finally {
      if (generation === this.panelGeneration) {
        this.loadingShelf = false;
        this.render();
      }
    }
  }

  async openBook(book) {
    const current = this.liveJournal.context();
    const generation = this.panelGeneration;
    let journal = this.liveJournal;
    if (isSameBook(current, book)) {
      if (!journal.db || journal.identity() !== journal.owner) await journal.load();
      if (generation !== this.panelGeneration) return;
      await journal.refresh();
    } else {
      const roContext = await readBook(current, book);
      if (generation !== this.panelGeneration) return;
      journal = new Journal(() => roContext);
      await journal.load();
    }
    if (generation !== this.panelGeneration) return;
    this.j = journal;
    this.activeBook = book;
    this.view = "memories";
    this.userChoseShelf = false;
    this.query = "";
    this.resetCalendarState();
    this.selection.selected.clear();
    this.render();
  }

  async openCurrent() {
    const generation = this.panelGeneration;
    const j = this.liveJournal;
    if (!j.db || j.identity() !== j.owner) await j.load();
    if (generation !== this.panelGeneration) return;
    if (!j.hasActiveChat()) throw Error("当前未打开聊天，请先从书架选择一本存档");
    if (!j.busy) await j.refresh();
    if (generation !== this.panelGeneration) return;
    this.j = j;
    this.activeBook = null;
    this.userChoseShelf = false;
    this.view = "memories";
    this.query = "";
    this.resetCalendarState();
    this.selection.selected.clear();
    this.render();
  }

  async activateBook() {
    if (!this.activeBook) return;
    await openBookChat(this.liveJournal.context(), this.activeBook);
    await this.liveJournal.load();
    await this.openCurrent();
  }

  selectSources(parent) {
    this.selection.picker(parent);
  }

  field(parent, label, value, type = "text") {
    const l = E("label", label),
      i = E(type === "textarea" ? "textarea" : "input");
    if (type !== "textarea") i.type = type;
    if (type === "checkbox") {
      i.checked = !!value;
      l.className = "sj-check-row";
      i.setAttribute("role", "switch");
      i.setAttribute("aria-checked", String(!!value));
      i.addEventListener("change", () =>
        i.setAttribute("aria-checked", String(!!i.checked)),
      );
    } else {
      i.value = value ?? "";
    }
    const scope = parent.closest("[data-record-id]")?.dataset.recordId ?? "",
      key = this.view + ":" + scope + ":" + label;
    if (type !== "file") i.dataset.sjField = key;
    if (type !== "file" && this.drafts.has(key)) {
      if (type === "checkbox") {
        i.checked = !!this.drafts.get(key);
        i.setAttribute("aria-checked", String(!!i.checked));
      } else {
        i.value = this.drafts.get(key);
      }
    }
    if (type !== "file") {
      i.addEventListener("input", () =>
        this.drafts.set(key, type === "checkbox" ? i.checked : i.value),
      );
    }
    l.append(i);
    parent.append(l);
    return i;
  }

  select(parent, label, value, choices) {
    const l = E("label", label),
      s = E("select");
    for (const [v, t] of choices) {
      const o = E("option", t);
      o.value = v;
      s.append(o);
    }
    const scope = parent.closest("[data-record-id]")?.dataset.recordId ?? "",
      key = this.view + ":" + scope + ":" + label;
    s.dataset.sjField = key;
    s.value = this.drafts.has(key) ? this.drafts.get(key) : value;
    s.addEventListener("change", () => this.drafts.set(key, s.value));
    l.append(s);
    parent.append(l);
    return s;
  }

  seedImportant(record, event) {
    this.anniversarySeed = {
      name:
        event?.title ?? record?.text?.match(importantWords)?.[0] ?? "重要日期",
      date: event?.date?.value ?? record?.date?.value ?? "",
      sources: event?.sources ?? record?.sources ?? (record?.id ? [record.id] : []),
      eventId: event?.id ?? "",
    };
    this.view = "handbook";
    this.render();
  }

  // Thin delegation helpers kept for component compatibility
  rows(p, rows) {
    return renderMemoryRows(this, p, rows);
  }
  record(p, r) {
    return renderRecordCard(this, p, r);
  }
  archiveCard(p, a) {
    return renderArchiveCard(this, p, a);
  }
  source(p, r) {
    return renderSourceReader(this, p, r);
  }
  draft(p, text, accept) {
    return renderDraftBox(this, p, text, accept);
  }
  download(name, value) {
    return downloadJson(name, value);
  }
  copyText(text, parent) {
    return copyTextWithFallback(this, text, parent);
  }

  transfer(p) {
    const j = this.j;
    const exportRow = E("div", undefined, "sj-inline-row");
    const precheckBtn = this.button(exportRow, "导出前检查与导出", async () => {
      await j.refresh();
      this.exportPrecheckData = exportPrecheck(j);
      this.exportStatusText = "";
      this.render();
    });
    precheckBtn.className = "sj-btn-accent";
    this.button(exportRow, "直接导出已有手账", () =>
      this.download("story-journal.json", M.exportBook(j.db)),
    );
    this.button(exportRow, "导出 Markdown 手账", async () => {
      this.lazy ??= createLazyLoader({ importer: loadLazyModule, getChatEpoch: () => this.j.epoch });
      const loaded = await this.lazy.load("./journal-markdown.js");
      if (!loaded.ok || loaded.stale) return;
      const md = loaded.mod.exportJournalMarkdown(j.db, {
        title: j.context?.()?.name2 || "今日说法",
        exportedAt: new Date().toISOString().slice(0, 10),
        includeQuotes: true,
      });
      const url = URL.createObjectURL(new Blob([md], { type: "text/markdown;charset=utf-8" }));
      const a = E("a");
      a.href = url;
      a.download = "story-journal.md";
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
    p.append(exportRow);

    if (this.exportPrecheckData) {
      const pre = this.exportPrecheckData;
      const box = E("section", undefined, "sj-precheck-card");
      box.append(
        E("h3", "导出预检查结果"),
        E("p", pre.summaryText),
        E(
          "small",
          `当前有效摘要：${pre.totalValidRecords} 条 · 待补摘要回合：${pre.pendingTurns.length} · 待更新阶段：${pre.stalePeriods.length} · 最少预计 API 调用：${pre.estimatedCalls} 次`,
          "sj-help",
        ),
      );
      const actRow = E("div", undefined, "sj-inline-row");
      this.button(actRow, "不补全，直接导出当前已有", () => {
        this.download("story-journal.json", M.exportBook(j.db));
        this.exportStatusText = "✓ 已导出当前已有有效手账（未发起 API 调用）。";
        this.exportPrecheckData = null;
        this.render();
      });
      if (pre.pendingTurns.length || pre.stalePeriods.length) {
        const compBtn = this.button(actRow, "确认按快照分批补全并导出", async () => {
          const res = await completeExport(j, { precheck: pre });
          if (res.status === "done" && res.pack) {
            this.download("story-journal.json", res.pack);
            this.exportStatusText = `✓ 已按快照补全并导出手账${res.draftIds?.length ? `（另有 ${res.draftIds.length} 份阶段总结草稿保留在「整理」待审阅）` : ""}。`;
            this.exportPrecheckData = null;
          } else {
            this.exportStatusText = `导出补全已暂停（快照 ${res.snapshotId}），可随时点击下方续传继续，不重复消耗额度。`;
          }
          this.render();
        });
        compBtn.className = "sj-btn-accent";
        compBtn.disabled = j.busy || !j.isPluginEnabled?.();
      }
      this.button(actRow, "关闭检查", () => {
        this.exportPrecheckData = null;
        this.render();
      });
      box.append(actRow);
      p.append(box);
    }

    // Resumable unfinished export snapshots
    const snapshots = (j.db?.exportSnapshots ?? []).filter(
      (x) => x && x.status !== "done",
    );
    if (snapshots.length) {
      const snapBox = E("section", undefined, "sj-precheck-card");
      snapBox.append(E("h3", "待续传的导出快照"));
      for (const snap of snapshots.slice(-3).reverse()) {
        const row = E("div", undefined, "sj-date-row");
        row.append(
          E(
            "span",
            `快照 ${snap.id.slice(0, 8)} · 状态：${snap.status} · 目标 ${snap.targets?.length ?? 0} 回合 / 阶段 ${snap.donePeriods?.length ?? 0}/${snap.periods?.length ?? 0}`,
          ),
        );
        const resumeBtn = this.button(row, "继续补全并导出", async () => {
          const res = await completeExport(j, { snapshotId: snap.id });
          if (res.status === "done" && res.pack) {
            this.download("story-journal.json", res.pack);
            this.exportStatusText = "✓ 已从断点完成快照补全并导出。";
          } else {
            this.exportStatusText = `快照 ${res.snapshotId} 已暂停，可稍后继续。`;
          }
          this.render();
        });
        resumeBtn.className = "sj-btn-accent";
        resumeBtn.disabled = j.busy || !j.isPluginEnabled?.();
        snapBox.append(row);
      }
      p.append(snapBox);
    }

    if (this.exportStatusText) {
      p.append(E("small", this.exportStatusText, "sj-save-ok"));
    }

    const file = this.field(p, "手账 JSON 文件", "", "file");
    file.accept = ".json";
    this.button(p, "核验导入文件", async () => {
      const f = file.files?.[0];
      if (!f) throw Error("请先选择要导入的 JSON 文件");
      if (f.size > 20_000_000) throw Error("文件超过 20MB");
      const pack = JSON.parse(await f.text());
      const isV2Import =
        Number(pack?.schemaVersion ?? 0) >= 2 ||
        pack?.sourceFormat === "wi_projection" ||
        (pack?.format !== "story-journal" && Array.isArray(pack?.summaries));
      if (isV2Import) {
        this.lazy ??= createLazyLoader({ importer: loadLazyModule, getChatEpoch: () => this.j.epoch });
        const recMod = await this.lazy.load("./recovery-v2.js");
        if (!recMod.ok || recMod.stale) return;
        const preview = recMod.mod.previewImportDiff(j.db, pack, j.context().chat ?? []);
        if (preview.blocked) {
          this.v2ImportPreview = null;
          this.v2ImportDecisions = new Map();
          this.exportStatusText = `高版本存档（v${preview.version}），已只读拦截，拒绝降级覆盖。`;
          this.render();
          return;
        }
        this.v2ImportPreview = preview;
        this.v2ImportDecisions = new Map(
          preview.items.map((item) => [item.key, item.defaultDecision]),
        );
        this.render();
        return;
      }
      const conflicts = importConflicts(j.db, pack);
      if (conflicts.length) {
        const cBox = E("section", undefined, "sj-conflict-list");
        cBox.append(
          E("h3", `检测到 ${conflicts.length} 处历史记录冲突（已中止，未写入任何数据）`),
        );
        const list = E("div");
        cBox.append(list);
        const show = page => {
          const batch = paginateChunks(conflicts, page, 20);
          list.replaceChildren();
          for (const item of batch.items) {
            list.append(E("small",
              `[${item.collection}] 来源 ${item.origin} · 冲突字段：${(item.fields ?? []).join("、")}`,
              "sj-help"));
          }
          if (page > 1) this.button(list, "上一页", () => show(page - 1));
          if (page < batch.totalPages) this.button(list, "下一页", () => show(page + 1));
        };
        show(1);
        p.append(cBox);
        return;
      }
      const test = M.clone(j.db);
      const counts = M.importBook(test, pack);
      const d = E("section", undefined, "sj-precheck-card");
      d.append(
        E(
          "p",
          `核验通过（0 冲突）：将隔离导入 ${counts.records} 条往期摘要、${counts.archives} 份阶段总结、${counts.events} 条事件与 ${counts.anniversaries} 个重要日期至「往期历史记忆」，绝不进入新聊天待摘要队列。`,
        ),
      );
      const okBtn = this.button(d, "确认隔离导入", () =>
        j.change((db) => M.importBook(db, pack), "隔离导入往期历史记忆"),
      );
      okBtn.className = "sj-btn-accent";
      p.append(d);
    });

    if (this.v2ImportPreview) {
      const preview = this.v2ImportPreview;
      const addCount = preview.items.filter((x) => x.status === "add").length;
      const conflictCount = preview.items.filter((x) => x.status === "conflict").length;
      const missingCount = preview.items.filter((x) => x.sourceState === "source_missing").length;

      const sheet = E("section", undefined, "sj-sheet");
      sheet.dataset.sjView = "import-preview";
      sheet.setAttribute("aria-label", "导入冲突");

      const bar = E("div", undefined, "sj-bar");
      bar.append(
        E("span", "导入预览", "sj-title"),
        E("span", `${addCount} 新增 · ${conflictCount} 冲突 · ${missingCount} 缺原文`, "sj-badge"),
      );
      const closeBtn = E("button", "×", "sj-icon-btn");
      closeBtn.type = "button";
      closeBtn.dataset.sjAct = "close";
      bar.append(closeBtn);
      sheet.append(bar);

      const list = E("ul", undefined, "sj-diff-list");
      list.dataset.sjList = "diffs";
      for (const item of preview.items) {
        const li = E("li", undefined, "sj-diff-card");
        li.dataset.key = item.key;

        const row = E("div", undefined, "sj-row");
        const floor = item.incoming?.floor ?? item.local?.floor;
        const dateLabel = item.incoming?.occurredDate ?? item.incoming?.toldDate ?? "";
        const keyText = [floor != null ? `#${floor}` : item.key, dateLabel === "unknown" ? "" : dateLabel].filter(Boolean).join(" · ");
        row.append(E("span", keyText, "sj-key"));
        if (item.local?.locked || item.local?.protected) {
          const lockedTag = E("span", "已锁", "sj-tag sj-tag--warn");
          lockedTag.dataset.tag = "locked";
          row.append(lockedTag);
        }
        if (item.sourceState === "source_missing") {
          const missTag = E("span", "缺原文", "sj-tag sj-tag--muted");
          missTag.dataset.tag = "source_missing";
          row.append(missTag);
        }
        li.append(row);

        if (item.fieldDiffs?.length) {
          const diffBox = E("div", undefined, "sj-field-diff");
          for (const d of item.fieldDiffs) {
            diffBox.append(
              E("span", d.local === "unknown" ? "—" : String(d.local ?? ""), "sj-val sj-val--local"),
              E("span", d.incoming === "unknown" ? "—" : String(d.incoming ?? ""), "sj-val sj-val--import"),
            );
          }
          li.append(diffBox);
        }

        const seg = E("div", undefined, "sj-seg");
        seg.setAttribute("role", "radiogroup");
        const currentDec = this.v2ImportDecisions.get(item.key) ?? item.defaultDecision;
        for (const [dec, label] of [
          ["keep_local", "保留本地"],
          ["take_import", "采用导入"],
          ["archive_history", "归入往期"],
        ]) {
          const b = E("button", label);
          b.type = "button";
          b.setAttribute("role", "radio");
          b.dataset.dec = dec;
          b.setAttribute("aria-checked", String(currentDec === dec));
          seg.append(b);
        }
        li.append(seg);
        list.append(li);
      }
      sheet.append(list);

      const foot = E("div", undefined, "sj-bar sj-bar--sticky");
      const cancelBtn = E("button", "取消", "sj-btn");
      cancelBtn.type = "button";
      cancelBtn.dataset.sjAct = "cancel";
      const commitBtn = E("button", "应用合并", "sj-btn sj-btn-accent");
      commitBtn.type = "button";
      commitBtn.dataset.sjAct = "commit";
      foot.append(cancelBtn, commitBtn);
      sheet.append(foot);

      sheet.addEventListener("click", async (ev) => {
        const segBtn = ev.target?.closest?.("[data-dec]");
        if (segBtn) {
          const card = segBtn.closest("[data-key]");
          const key = card?.dataset?.key;
          if (!key) return;
          this.v2ImportDecisions.set(key, segBtn.dataset.dec);
          for (const b of card.querySelectorAll?.("[data-dec]") ?? []) {
            b.setAttribute("aria-checked", String(b === segBtn));
          }
          return;
        }
        if (ev.target?.closest?.('[data-sj-act="close"], [data-sj-act="cancel"]')) {
          this.v2ImportPreview = null;
          this.v2ImportDecisions = new Map();
          this.render();
          return;
        }
        if (ev.target?.closest?.('[data-sj-act="commit"]')) {
          commitBtn.disabled = true;
          const res = await j.commitV2Import(preview, this.v2ImportDecisions);
          commitBtn.disabled = false;
          if (!res?.ok) {
            this.exportStatusText =
              res?.error === "STALE_PREVIEW"
                ? "存档已变更，请重新预览"
                : res?.status === "rollback_verified"
                  ? "导入失败，已核验恢复"
                  : res?.status === "rollback_local_only"
                    ? "导入失败，仅恢复本地状态"
                    : `恢复失败，服务端状态待核验，已暂停自动操作（${res?.error ?? "ERROR"}）`;
          } else {
            this.v2ImportPreview = null;
            this.v2ImportDecisions = new Map();
            this.exportStatusText = `已应用 ${res.appliedCount ?? res.committedCount} 项合并`;
          }
          this.render();
        }
      });

      p.append(sheet);
    }
  }

  diagnostics(p) {
    p.append(
      E("h3", "健康检查"),
      E(
        "pre",
        JSON.stringify(
          { 版本: APP_VERSION, ...M.health(this.j.db, this.j.src) },
          null,
          2,
        ),
      ),
    );
    const bar = E("div", undefined, "sj-inline-row");
    this.button(bar, "重新核验", () => this.j.refresh());
    this.button(bar, "核验保存", () => this.j.save());
    this.button(bar, "更新注入预览", () => this.j.inject());
    const selfCheckOut = E("pre", "", "sj-self-check-out");
    selfCheckOut.hidden = true;
    this.button(bar, "注入原因", async () => {
      const j = this.j, epoch = j.epoch;
      const [result, { handoff }] = await Promise.all([
        this.lazy.load("./context-explain.js"), import("./handoff.js"),
      ]);
      if (!result.ok || result.stale || j !== this.j || epoch !== j.epoch) return;
      const { explainContextSelection, summarizeExplanation, REASON_LABELS, selectedPrequels } = result.mod;
      const plan = await handoff(j, null, null, "dry_run", { explainPrequels: selectedPrequels });
      if (!plan || j !== this.j || epoch !== j.epoch) return;
      const entries = explainContextSelection(j.db, j.src, plan, { redactEpistemic: true });
      const totals = Object.entries(summarizeExplanation(entries))
        .map(([code, count]) => REASON_LABELS[code] + " " + count).join(" · ");
      selfCheckOut.textContent = [totals || "暂无候选记忆", ...entries.map(e => {
        const floor = e.floorStart == null ? "—" : e.floorStart === e.floorEnd
          ? e.floorStart : e.floorStart + "–" + e.floorEnd;
        const cost = e.tokens != null ? " ≈" + e.tokens : e.neededExtraTokens ? " 约缺 " + e.neededExtraTokens : "";
        return "#" + floor + " " + REASON_LABELS[e.reasonCode] + cost;
      })].join("\n");
      selfCheckOut.hidden = false;
      copyCheckBtn.hidden = true;
    });
    const copyCheckBtn = this.button(bar, "复制自检", () =>
      selfCheckOut.textContent ? exportDiagnosticText(selfCheckOut.textContent) : undefined,
    );
    copyCheckBtn.hidden = true;
    this.button(bar, "运行自检", async () => {
      const panelRect = p.closest?.("dialog, .sj-panel")?.getBoundingClientRect?.() ?? p.getBoundingClientRect?.();
      const vv = globalThis.visualViewport;
      const visualViewport = vv
        ? { offsetLeft: vv.offsetLeft ?? 0, offsetTop: vv.offsetTop ?? 0, width: vv.width, height: vv.height }
        : null;
      this.lazy ??= createLazyLoader({ importer: loadLazyModule, getChatEpoch: () => this.j.epoch });
      const [probeMod, thirdMod] = await Promise.all([
        this.lazy.load("./dom-probe-adapter.js"),
        this.lazy.load("./third-party-probe.js"),
      ]);
      if (!probeMod.ok || probeMod.stale || !thirdMod.ok || thirdMod.stale) return;
      const domDescriptors = probeMod.mod.collectThirdPartyDomDescriptors(globalThis.document, globalThis.window)
        .map((row) => ({ ...row, id: row.idSignature ?? row.classSignatures[0] }));
      const widgetOverlap = thirdMod.mod.classifyThirdPartyMounts(domDescriptors, panelRect).some(
        (m) => m.owner !== "story-journal" && m.overlaps,
      );
      const report = await this.j.collectRuntimeSelfCheck({
        panelRect,
        visualViewport,
        widgetOverlap,
      });
      selfCheckOut.textContent = JSON.stringify(report, null, 2);
      selfCheckOut.hidden = false;
      copyCheckBtn.hidden = false;
    });
    this.button(bar, "宿主契约体检", async () => {
      this.lazy ??= createLazyLoader({ importer: loadLazyModule, getChatEpoch: () => this.j.epoch });
      const [probeMod, checkMod] = await Promise.all([
        this.lazy.load("./host-probe.js"),
        this.lazy.load("./runtime-self-check.js"),
      ]);
      if (!probeMod.ok || probeMod.stale || !checkMod.ok || checkMod.stale) return;
      const report = await probeMod.mod.runHostContractProbe({
        getContext: () => this.j.context?.(),
        doc: globalThis.document,
        idb: globalThis.indexedDB,
        perf: globalThis.performance,
        win: globalThis,
      });
      const summary = checkMod.mod.summarizeHostProbe(report);
      this._lastHostProbe = report;
      selfCheckOut.textContent = JSON.stringify({ summary, report }, null, 2);
      selfCheckOut.hidden = false;
      copyCheckBtn.hidden = false;
    });
    const acceptance = this.button(bar, "真机验收", async () => {
      if (acceptance.disabled) return;
      acceptance.disabled = true;
      const epoch = this.j.epoch;
      let timer;
      try {
        this.lazy ??= createLazyLoader({ importer: loadLazyModule, getChatEpoch: () => this.j.epoch });
        const loaded = await Promise.race([
          this.lazy.load("./e2e-runner.js"),
          new Promise(resolve => { timer = setTimeout(() => resolve(null), 10000); }),
        ]);
        if (loaded?.stale) return;
        if (!loaded?.ok) throw Error();
        const { report, oneLineMd } = await loaded.mod.runE2EAcceptance({ getContext: () => this.j.context?.() });
        if (this.destroyed || this.j.epoch !== epoch) return;
        selfCheckOut.textContent = oneLineMd + "\n\n" + JSON.stringify(report, null, 2);
        selfCheckOut.hidden = false;
        copyCheckBtn.hidden = false;
      } catch {
        selfCheckOut.textContent = "[FAIL] 真机验收未完成，请重试";
        selfCheckOut.hidden = false;
        copyCheckBtn.hidden = true;
      } finally {
        clearTimeout(timer);
        acceptance.disabled = false;
      }
    });
    this.button(bar, "导出脱敏诊断", async () => {
      const ctx = this.j.context?.() ?? {};
      const ownRows = this.j.hiddenOwnership?.() ?? [];
      const hiddenAudit = {
        pluginHidden: ownRows.filter((x) => x.owner === "storyJournalHidden").length,
        externalHidden: ownRows.filter((x) => x.owner === "external").length,
        systemFloors: (this.j.src ?? []).filter((x) => x.isTrueSystem).length,
        visibleFloors: ownRows.filter((x) => x.owner === "visible").length,
      };
      const persistedBytes = new TextEncoder().encode(JSON.stringify(this.j.db ?? {})).byteLength;
      this.lazy ??= createLazyLoader({ importer: loadLazyModule, getChatEpoch: () => this.j.epoch });
      const [probeMod, diagMod] = await Promise.all([
        this.lazy.load("./dom-probe-adapter.js"),
        this.lazy.load("./diagnostics-export.js"),
      ]);
      if (!probeMod.ok || probeMod.stale || !diagMod.ok || diagMod.stale) return;
      const domDescriptors = probeMod.mod.collectThirdPartyDomDescriptors(globalThis.document, globalThis.window)
        .map(row => ({ ...row, id: row.idSignature ?? row.classSignatures[0] }));
      const res = diagMod.mod.buildSanitizedDiagnosticReport(
        this.j.db,
        {
          pluginVersion: APP_VERSION,
          isSecureContext: Boolean(globalThis.isSecureContext),
          lockBackend: this.j.tabCoord?.mode === "web-locks" ? "web_locks" : "local_storage_lease",
          isGroup: Boolean(ctx.groupId),
          viewportWidth: globalThis.innerWidth ?? 0,
          chatFloors: Array.isArray(ctx.chat) ? ctx.chat.length : 0,
          entityNames: (this.j.db?.entityRegistry?.items ?? []).map((e) => e?.name).filter(Boolean),
        },
        {
          domDescriptors,
          journalRect: p.closest?.("dialog, .sj-panel")?.getBoundingClientRect?.() ?? p.getBoundingClientRect?.(),
          persistedBytes,
          hiddenAudit,
          recentHandoffMs: this.j.preview?.elapsedMs != null ? [this.j.preview.elapsedMs] : [],
          recentErrors: [],
          ...(this._lastHostProbe ? { hostProbe: this._lastHostProbe } : {}),
        },
      );
      if (!res.ok) throw Error(`诊断报告已阻断（${res.blockedReason}）`);
      if (!probeMod.mod.assertNoSensitiveLeak(res.json)) throw Error("诊断报告未通过敏感信息检查");
      await exportDiagnosticText(res.json);
    });
    p.append(bar, selfCheckOut);

    // Read-only hidden floor ownership inspection (#1)
    if (typeof this.j.hiddenOwnership === "function") {
      const items = this.j.hiddenOwnership();
      const ownedCount = items.filter((x) => x.owner === "storyJournalHidden").length;
      const extCount = items.filter((x) => x.owner === "external").length;
      const ownBox = disclosure(
        p,
        `楼层隐藏归属排查（只读 · 手账负责 ${ownedCount} / 非手账隐藏 ${extCount}）`,
        false,
        "sj-ownership-list",
        "diag:hidden-ownership",
      );
      ownBox.append(
        E("small", "只读排查，不触碰非手账隐藏楼层。", "sj-help"),
      );
      const hiddenRows = items.filter((x) => x.hidden);
      if (!hiddenRows.length) {
        ownBox.append(E("small", "暂无隐藏楼层", "sj-help"));
      } else {
        for (const row of hiddenRows.slice(0, 60)) {
          const badge =
            row.owner === "storyJournalHidden"
              ? "手账负责隐藏"
              : "非手账隐藏（酒馆/其他扩展）";
          ownBox.append(
            E(
              "small",
              `第 ${row.index} 楼${row.userinput ? "（userinput）" : ""} · ${badge}${row.archived ? " · 已归档" : ""}`,
              "sj-help",
            ),
          );
        }
      }
    }

    p.append(
      E("h3", "最近保存读回状态"),
      E(
        "pre",
        JSON.stringify(
          this.j.lastSave ?? { 说明: "本次打开尚未执行保存读回" },
          null,
          2,
        ),
      ),
      E("h3", "最近上下文选材预览"),
      ...(this.j.preview?.emptyReason
        ? [E("small", `当前未注入原因：${this.j.preview.emptyReason}`, "sj-save-ok")]
        : []),
      E(
        "pre",
        JSON.stringify(
          this.j.preview ?? { 说明: "尚未生成上下文预览" },
          null,
          2,
        ),
      ),
      E(
        "small",
        "以上预览仅表示插件选材结果，不等同模型或服务端实际收到的完整请求。",
        "sj-help",
      ),
    );

    const filter = this.field(p, "日志筛选", "");
    const list = E("pre");
    const update = () => {
      list.textContent = (this.j.db.logs ?? [])
        .filter(
          (x) =>
            !filter.value ||
            x.type.includes(filter.value) ||
            x.text.includes(filter.value),
        )
        .map((x) => `${new Date(x.at).toLocaleString()} [${x.type}] ${x.text}`)
        .join("\n");
    };
    filter.oninput = update;
    update();
    p.append(list);
    const logRow = E("div", undefined, "sj-inline-row");
    this.button(logRow, "复制日志", () => this.copyText(list.textContent, p));
    this.button(logRow, "导出日志", () =>
      this.download("journal-log.json", this.j.db.logs),
    );
    this.button(logRow, "清理日志", () =>
      this.j.change((db) => (db.logs = []), "清理日志"),
    );
    p.append(logRow);
  }

  render() {
    if (this.destroyed || (this.panelGeneration && !this.root.open)) return;
    this.syncHost?.();
    const r = this.root;
    const prevMain = r.querySelector?.("main");
    const sameContext =
      this.renderBook === this.j.db?.bookId &&
      this.renderEpoch === this.j.epoch &&
      this._savedView === this.view;
    if (sameContext && this.composing && !this.j.isPluginDisabled?.()) {
      this.pendingRender = true;
      return;
    }
    this.pendingRender = this.composing = false;
    this.disconnectObservers();
    const active = document.activeElement;
    const focusKey = sameContext && prevMain?.contains?.(active) && active?.dataset?.sjField;
    if (sameContext && prevMain) {
      this._savedScrollTop = prevMain.scrollTop || 0;
      const openKeys = new Set();
      r.querySelectorAll?.("details[data-sj-disclosure-key]").forEach?.((d) => {
        if (d.open) openKeys.add(d.dataset.sjDisclosureKey);
      });
      this._savedDisclosures = openKeys;
    } else {
      this._savedScrollTop = 0;
      this._savedDisclosures = new Set();
    }
    if (
      this.renderBook !== this.j.db?.bookId ||
      this.renderEpoch !== this.j.epoch
    ) {
      this.drafts.clear();
      this.openEditors.clear();
      this.floorDrafts.clear();
      this.openTaskDetails.clear();
      this.confirmDeleteKey = "";
      this.rangeStateKey = "";
      this.exportPrecheckData = null;
      this.exportStatusText = "";
      this.turnPage = 1;
      this.renderBook = this.j.db?.bookId;
      this.renderEpoch = this.j.epoch;
    }
    this._savedView = this.view;
    const db = this.j.db;
    if (!db) return;
    r.dataset.view = this.view;
    r.replaceChildren();

    const head = E("header");
    const heading = E("div");
    heading.append(
      E(
        "small",
        this.view === "shelf"
          ? "今日说法"
          : this.activeBook?.characterName ??
              this.j.context().name2 ??
              "剧情存档",
      ),
      E(
        "h1",
        this.view === "shelf"
          ? "我的书架"
          : this.activeBook?.title ??
              this.j.context().chatId ??
              "剧情手账",
      ),
    );
    head.append(heading);
    if (this.view !== "shelf") {
      this.button(head, "返回书架", async () => {
        this.j = this.liveJournal;
        this.activeBook = null;
        this.userChoseShelf = true;
        this.view = "shelf";
        this.selection.selected.clear();
        await this.refreshShelf();
      });
    }
    this.button(head, "合上手账", () => this.close());
    r.append(head);

    if (this.view !== "shelf") {
      const nav = E("nav");
      for (const [view, label] of [
        ["memories", "记忆"],
        ["handbook", "手账"],
        ["tasks", "整理"],
        ["settings", "设置"],
      ]) {
        const b = this.button(nav, label, () => {
          this.view = view;
        });
        b.classList.toggle("sj-active", view === this.view);
        if (this.isReadonly() && ["tasks", "settings"].includes(view)) {
          b.disabled = true;
          b.title = "只读翻阅模式，请先打开对应聊天再整理或设置";
        }
      }
      r.append(nav);
    }

    if (this.error) {
      const a = E("aside", this.error, "sj-error");
      this.button(a, "关闭", () => {
        this.error = "";
      });
      r.append(a);
    }

    if (this.j.remoteStale === true) {
      const stale = E("aside", undefined, "sj-stale-banner");
      stale.setAttribute("role", "status");
      const btn = this.button(stale, "已更新 · 重载", async () => {
        await this.j.reloadAfterRemoteStale();
        this.render();
      });
      btn.className = "sj-btn-accent";
      r.append(stale);
    }

    if (this.view !== "shelf" && this.isReadonly()) {
      const hint = E(
        "aside",
        "当前正在只读翻阅存档，原聊天保持不变。",
        "sj-readonly",
      );
      this.button(hint, "打开聊天以整理", () => this.activateBook());
      r.append(hint);
    }

    if (this.view !== "shelf" && !this.isReadonly() && db.branchAlert) {
      const alertBox = E("aside", db.branchAlert.message, "sj-branch-banner");
      const btnRow = E("div", undefined, "sj-inline-row");
      if (db.branchAlert.kind === "rollback") {
        const forkBtn = this.button(btnRow, "新建记忆分支", () =>
          this.j.forkBranch(),
        );
        forkBtn.className = "sj-btn-accent";
        this.button(btnRow, "前往整理", () => {
          this.view = "tasks";
        });
      } else {
        this.button(btnRow, "知道了", () => {
          db.branchAlert = null;
          this.render();
        });
      }
      alertBox.append(btnRow);
      r.append(alertBox);
    }

    if (this.view !== "shelf" && this.view !== "settings" && !this.isReadonly() && !(this.j.isPluginEnabled?.() ?? !this.j.isPluginDisabled?.())) {
      const disabledBanner = E(
        "aside",
        "当前已停用今日说法：已暂停自动摘要、手动总结、状态拦截与上下文注入，原始聊天与角色数据完全只读。",
        "sj-disabled-banner",
      );
      const enableBtn = this.button(disabledBanner, "启用今日说法", () =>
        this.j.setPluginEnabled ? this.j.setPluginEnabled(true) : this.j.setPluginDisabled(false),
      );
      enableBtn.className = "sj-btn-accent";
      r.append(disabledBanner);
    }

    if (
      this.view !== "shelf" &&
      this.view !== "tasks" &&
      (this.j.busy || this.j.taskState?.running)
    ) {
      const banner = E(
        "aside",
        this.j.taskState?.phase || "整理任务正在后台运行中…",
        "sj-task-banner",
      );
      const bRow = E("div", undefined, "sj-inline-row");
      this.button(bRow, "查看进度", () => {
        this.view = "tasks";
      });
      this.button(bRow, "取消摘要", () => {
        this.j.cancelTask();
      });
      banner.append(bRow);
      r.append(banner);
    }

    const main = E("main");
    r.append(main);
    if (this.view === "shelf") renderShelf(this, main);
    else if (this.view === "memories") renderMemories(this, main);
    else if (this.view === "handbook") renderHandbook(this, main);
    else if (this.view === "tasks") taskView(this, main);
    else if (this.view === "settings") configuration(this, main);

    const footerText =
      this.view === "shelf"
        ? `v${APP_VERSION} · 共 ${this.books.length} 本存档`
        : this.isReadonly()
          ? `v${APP_VERSION} · 只读翻阅 · 来源可追溯`
          : this.j.saved
            ? `v${APP_VERSION} · 已保存并完成读回核验`
            : `v${APP_VERSION} · 原文保持完整 · 保存状态见诊断`;
    r.append(E("footer", footerText));
    if (sameContext && this._savedDisclosures?.size) {
      r.querySelectorAll?.("details[data-sj-disclosure-key]").forEach?.((d) => {
        if (this._savedDisclosures.has(d.dataset.sjDisclosureKey)) d.open = true;
      });
    }
    if (sameContext && this._savedScrollTop > 0) {
      main.scrollTop = this._savedScrollTop;
    }
    this.viewport?.update();
    this.selection.paint();
    if (focusKey) {
      const field = [...main.querySelectorAll("[data-sj-field]")].find(el => el.dataset.sjField === focusKey);
      if (field) {
        field.focus({preventScroll:true});
        if (active.selectionStart != null) field.setSelectionRange(active.selectionStart, active.selectionEnd);
        if (window.visualViewport) field.scrollIntoView?.({block:"nearest"});
      }
    }
  }
}
