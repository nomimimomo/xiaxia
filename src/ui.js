import { Journal } from "./journal.js";
import { listBooks, readBook, openBookChat, isSameBook } from "./library.js";
import { FloorSelection } from "./selection.js";
import { reminderItems } from "./reminders.js";
import { importantCandidates, importantWords } from "./important-dates.js";
import { bindPanelViewport } from "./viewport.js";
import { taskView } from "./task-view.js";
import { configuration } from "./configuration.js";
import { E, copyTextWithFallback, downloadJson } from "./ui-dom.js";
import { renderShelf } from "./ui-shelf.js";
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
    this.cleanSaveStatus = "";
    this.rangeStateKey = "";
    this.rangeStartInput = "";
    this.rangeEndInput = "";
    this.root = E("dialog", undefined, "sj-book");
    this.root.id = "sj-journal";
    document.body.append(this.root);
    this.viewport = bindPanelViewport(this.root, () => ({}));
    j.onUpdate = () => {
      if (this.j === j) {
        this.notifyDates();
        this.notifyReminders();
      }
      if (this.root.open) this.render();
    };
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
        "往事手账",
        {
          onclick: () =>
            this.run(async () => {
              await this.openCurrent();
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
      globalThis.toastr?.info(item.text, "往事手账", {
        timeOut: 7000,
        onclick: () =>
          this.run(async () => {
            if (!this.root.open) this.root.showModal();
            if (this.view === "shelf" && this.liveJournal.hasActiveChat()) {
              await this.openCurrent();
            }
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
      this.error = e.message;
      if (this.j.db) M.log(this.j.db, "错误", e.message);
    }
    if (success && this.j.db?.revision !== startRevision) {
      for (const key of this.drafts.keys())
        if (key.startsWith(startView + ":")) this.drafts.delete(key);
    }
    if (state !== snapshotState()) this.render();
  }

  async open() {
    if (!this.root.open) this.root.showModal();
    const currentOwner = this.liveJournal.identity();
    const hasChat = this.liveJournal.hasActiveChat();
    if (!this.liveJournal.db || this.liveJournal.owner !== currentOwner) {
      await this.liveJournal.load();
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
    this.loadingShelf = true;
    this.render();
    try {
      this.books = await listBooks(this.liveJournal.context());
    } catch (e) {
      this.error = "书架暂时未能读取：" + e.message;
      this.books = [];
    } finally {
      this.loadingShelf = false;
      this.render();
    }
  }

  async openBook(book) {
    const current = this.liveJournal.context();
    this.activeBook = book;
    if (isSameBook(current, book)) {
      this.j = this.liveJournal;
      if (!this.j.db || this.j.identity() !== this.j.owner) await this.j.load();
      await this.j.refresh();
    } else {
      const roContext = await readBook(current, book);
      this.j = new Journal(() => roContext);
      await this.j.load();
    }
    this.view = "memories";
    this.userChoseShelf = false;
    this.query = "";
    this.resetCalendarState();
    this.selection.selected.clear();
    this.render();
  }

  async openCurrent() {
    const j = this.liveJournal;
    if (!j.db || j.identity() !== j.owner) await j.load();
    if (!j.hasActiveChat()) throw Error("当前未打开聊天，请先从书架选择一本存档");
    if (!j.busy) await j.refresh();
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
    p.append(
      E(
        "p",
        "导出包含当前有效的摘要、总结、事件与重要日期，不包含密钥和临时任务缓存。导入以往期历史追加，不覆盖现有记录。",
        "sj-help",
      ),
    );
    const exportRow = E("div", undefined, "sj-inline-row");
    this.button(exportRow, "导出当前有效手账", () =>
      this.download("story-journal.json", M.exportBook(this.j.db)),
    );
    p.append(exportRow);
    const file = this.field(p, "选择手账 JSON 文件", "", "file");
    file.accept = ".json";
    this.button(p, "核验导入文件", async () => {
      const f = file.files?.[0];
      if (!f) throw Error("请先选择要导入的 JSON 文件");
      if (f.size > 20_000_000) throw Error("文件超过 20MB");
      const pack = JSON.parse(await f.text()),
        test = M.clone(this.j.db);
      M.importBook(test, pack);
      const d = E("section");
      d.append(
        E(
          "p",
          `核验通过：${pack.records.length} 条往期记录，追加后共 ${test.records.length} 条。`,
        ),
      );
      this.button(d, "确认追加导入", () =>
        this.j.change((db) => M.importBook(db, pack), "导入历史"),
      );
      p.append(d);
    });
  }

  diagnostics(p) {
    p.append(
      E("h3", `健康检查（只读 · v${APP_VERSION}）`),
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
    p.append(bar);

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
    for (const obs of this.observers) obs.disconnect();
    this.observers = [];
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
      this.renderBook = this.j.db?.bookId;
      this.renderEpoch = this.j.epoch;
    }
    const db = this.j.db;
    if (!db) return;
    const r = this.root;
    r.dataset.view = this.view;
    r.replaceChildren();

    const head = E("header");
    const heading = E("div");
    heading.append(
      E(
        "small",
        this.view === "shelf"
          ? "往事手账"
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
    this.button(head, "合上手账", () => r.close());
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

    if (this.view !== "shelf" && !this.isReadonly() && this.j.isPluginDisabled?.()) {
      const disabledBanner = E(
        "aside",
        "当前已启用「不启用插件」：已暂停自动摘要、手动总结、状态拦截与上下文注入，原始聊天与角色数据完全只读。",
        "sj-disabled-banner",
      );
      const enableBtn = this.button(disabledBanner, "重新启用插件", () =>
        this.j.setPluginDisabled(false),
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
    this.viewport.update();
    this.selection.paint();
  }
}
