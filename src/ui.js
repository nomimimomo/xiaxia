import { Journal } from "./journal.js";
import { listBooks, readBook, openBookChat, isSameBook } from "./library.js";
import { FloorSelection } from "./selection.js";
import { reminderItems } from "./reminders.js";
import { importantCandidates, importantWords } from "./important-dates.js";
import { bindPanelViewport } from "./viewport.js";
import { taskView } from "./task-view.js";
import { configuration } from "./configuration.js";
import { E, copyTextWithFallback, downloadJson } from "./ui-dom.js";
import { createLazyLoader } from "./lazy-loader.js";
import { resolveFloorToEntries } from "./jump-resolver.js";
import { renderTransferView, renderDiagnosticsView } from "./ui-diagnostics-view.js";

const loadLazyModule = (spec) => {
  switch (spec) {
    case "./context-explain.js": return import("./context-explain.js");
    case "./diagnostics-export.js": return import("./diagnostics-export.js");
    case "./dom-probe-adapter.js": return import("./dom-probe-adapter.js");
    case "./third-party-probe.js": return import("./third-party-probe.js");
    case "./recovery-v2.js": return import("./recovery-v2.js");
    case "./e2e-runner.js": return import("./e2e-runner.js");
    case "./host-probe.js": return import("./host-probe.js");
    case "./host-tools.js": return import("./host-tools.js");
    case "./runtime-self-check.js": return import("./runtime-self-check.js");
    case "./journal-markdown.js": return import("./journal-markdown.js");
    case "./storage-health.js": return import("./storage-health.js");
    case "./stats-engine.js": return import("./stats-engine.js");
    case "./ui-stats-view.js": return import("./ui-stats-view.js");
    case "./ui-characters-view.js": return import("./ui-characters-view.js");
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

  disposeViews() {
    this.statsModule?.disposeStatsView(this);
    this.charactersModule?.disposeCharactersView(this);
    this.statsModule = this.charactersModule = null;
  }

  releasePanel() {
    this.disposeViews();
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

  ensureLazy() {
    this.lazy ??= createLazyLoader({
      importer: loadLazyModule,
      getChatEpoch: () => this.j.epoch,
    });
    return this.lazy;
  }

  transfer(p) {
    return renderTransferView(this, p);
  }

  diagnostics(p) {
    return renderDiagnosticsView(this, p);
  }

  async renderLazyView(main) {
    const { j, view, panelGeneration } = this;
    const { epoch, db } = j;
    const current = () => !this.destroyed && this.j === j && j.epoch === epoch &&
      j.db === db && this.view === view && this.panelGeneration === panelGeneration &&
      this.root.querySelector("main") === main;
    main.append(E("p", "加载中…", "sj-empty"));
    try {
      const stats = view === "stats";
      const result = await (stats ? this.lazy.load("./ui-stats-view.js")
        : this.lazy.load("./ui-characters-view.js"));
      if (!current() || result.stale) return;
      if (!result.ok) throw result.error;
      main.replaceChildren();
      if (stats) {
        this.statsModule = result.mod;
        result.mod.renderStatsView(this, main);
      } else {
        this.charactersModule = result.mod;
        result.mod.renderCharactersView(this, main);
      }
    } catch {
      if (current()) main.replaceChildren(E("p", "加载失败，请切页重试", "sj-error"));
    }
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
      this.disposeViews();
      this.drafts.clear();
      this.openEditors.clear();
      this.floorDrafts.clear();
      this.openTaskDetails.clear();
      this.confirmDeleteKey = "";
      this.rangeStateKey = "";
      this.exportPrecheckData = null;
      this.exportStatusText = "";
      this.turnPage = 1;
      this.inspectFloor = null;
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
        ["characters", "人物"],
        ["tasks", "整理"],
        ["stats", "统计"],
        ["settings", "⚙"],
      ]) {
        const b = this.button(nav, label, () => {
          this.view = view;
        });
        if (view === "settings") {
          b.className = "sj-nav-gear";
          b.setAttribute("aria-label", "设置");
          b.title = "设置";
        }
        b.classList.toggle("sj-active", view === this.view);
        if (this.isReadonly() && ["tasks", "settings"].includes(view)) {
          b.disabled = true;
          if (view === "tasks") b.title = "只读翻阅模式，请先打开对应聊天再整理";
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
    else if (this.view === "stats" || this.view === "characters") this.renderLazyView(main);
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
