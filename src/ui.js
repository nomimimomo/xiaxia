import { configuration, summaryConfiguration } from "./configuration.js";
import {
  importantCandidates,
  unarchivedRecords,
  bindLongPress,
  importantWords,
  datesOn,
  holidaysOn,
} from "./important-dates.js";
import { validDate } from "./time.js";
import { bindPanelViewport } from "./viewport.js";
import { calendar, calendarMatch } from "./calendar.js";
import { mirrorWorld, mirrorNote, worldBackup, removeNote } from "./mirrors.js";
import * as M from "./model.js";
const E = (tag, text, cls) => {
  const n = document.createElement(tag);
  if (text !== undefined) n.textContent = text;
  if (cls) n.className = cls;
  return n;
};
export class JournalUI {
  constructor(j) {
    this.j = j;
    this.drafts = new Map();
    this.openEditors = new Set();
    this.renderEpoch = j.epoch;
    this.limit = 80;
    this.query = "";
    this.view = "timeline";
    this.root = E("dialog", undefined, "sj-book");
    this.root.id = "sj-journal";
    document.body.append(this.root);
    this.viewport = bindPanelViewport(this.root, () => ({}));
    j.onUpdate = () => {
      this.notifyDates();
      if (this.root.open) this.render();
    };
  }
  notifyDates() {
    const candidates = importantCandidates(this.j.db);
    const key = this.j.owner + ":" + candidates.map((x) => x.id).join(",");
    if (!candidates.length || this.dateNoticeKey === key) return;
    this.dateNoticeKey = key;
    if (!this.root.open)
      globalThis.toastr?.info(
        "发现可能值得记录的重要日期，点此到手账确认。",
        "往事手账",
        { onclick: () => this.run(() => this.open()), timeOut: 8000 },
      );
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
    const state = [
      this.j.db?.revision,
      this.view,
      this.query,
      this.limit,
      this.error,
      this.calendarMonth,
      this.calendarFilter,
      this.calendarDay,
    ].join("|");
    try {
      await fn();
      success = true;
    } catch (e) {
      this.error = e.message;
      if (this.j.db) M.log(this.j.db, "错误", e.message);
    }
    if (success && this.j.db?.revision !== startRevision)
      for (const key of this.drafts.keys())
        if (key.startsWith(startView + ":")) this.drafts.delete(key);
    if (
      state !==
      [
        this.j.db?.revision,
        this.view,
        this.query,
        this.limit,
        this.error,
        this.calendarMonth,
        this.calendarFilter,
        this.calendarDay,
      ].join("|")
    )
      this.render();
  }
  async open() {
    this.view = "timeline";
    this.calendarFilter = "";
    this.calendarDay = "";
    this.calendarCollapsed = false;
    if (!this.j.db) await this.j.load();
    await this.j.refresh();
    if (!this.root.open) this.root.showModal();
    this.render();
    this.viewport.update();
  }
  field(parent, label, value, type = "text") {
    const l = E("label", label),
      i = E(type === "textarea" ? "textarea" : "input");
    if (type !== "textarea") i.type = type;
    if (type === "checkbox") i.checked = !!value;
    else i.value = value ?? "";
    const scope = parent.closest("[data-record-id]")?.dataset.recordId ?? "",
      key = this.view + ":" + scope + ":" + label;
    if (type !== "file" && this.drafts.has(key)) {
      if (type === "checkbox") i.checked = this.drafts.get(key);
      else i.value = this.drafts.get(key);
    }
    if (type !== "file")
      i.addEventListener("input", () =>
        this.drafts.set(key, type === "checkbox" ? i.checked : i.value),
      );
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
  render() {
    if (this.renderEpoch !== this.j.epoch) {
      this.drafts.clear();
      this.openEditors.clear();
      this.renderEpoch = this.j.epoch;
      this.calendarMonth = undefined;
      this.calendarFilter = "";
      this.calendarDay = "";
      this.query = "";
      this.archiveDrafts = [];
      this.anniversarySeed = null;
      this.anniversaryEvent = "";
      this.dateNoticeKey = "";
    }
    const { db } = this.j;
    if (this.view === "timeline" && this.limit === 80)
      this.limit = db?.settings.displayCount ?? 30;
    if (!db) return;
    const r = this.root,
      focus = r.querySelector(":focus")?.dataset.focus;
    r.replaceChildren();
    const head = E("header");
    head.append(
      E("span", "STORY JOURNAL · 剧情档案", "sj-eyebrow"),
      E("h1", "往事手账"),
      E("p", "把走过的故事，留在时间里。", "sj-tagline"),
    );
    this.button(head, "合上手账", () => r.close());
    r.append(head);
    const nav = E("nav");
    for (const [v, t] of [
      ["timeline", "手账"],
      ["tasks", "整理"],
      ["search", "回看与查找"],
      ["anniversary", "重要日期"],
      ["settings", "连接与保存"],
    ])
      this.button(nav, t, () => {
        this.view = v;
        this.limit = 80;
      }).classList.toggle("sj-active", v === this.view);
    r.append(nav);
    if (this.error) {
      const e = E("aside", this.error, "sj-error");
      this.button(e, "关闭", () => (this.error = ""));
      r.append(e);
    }
    const main = E("main");
    r.append(main);
    if (!this.j.context().chatId) {
      main.append(E("p", "请先打开已保存的聊天，手账将随存档保存。"));
      return;
    }
    this[this.view](main);
    const foot = E(
      "footer",
      `当前存档独立保存 · ${this.j.saved ? "最近写入已服务端读回确认" : "有待保存或尚未核验"} · 楼层从 0 编号`,
    );
    r.append(foot);
    this.viewport.update();
  }
  timeline(p) {
    const db = this.j.db;
    calendar(this, p);
    if (this.calendarDay) {
      const names = [
        ...datesOn(db, this.calendarDay).map((a) => a.name),
        ...holidaysOn(this.calendarDay),
      ];
      if (names.length) p.append(E("aside", names.join(" · ")));
    }
    const candidates = importantCandidates(db);
    if (candidates.length) {
      const notice = E("details");
      notice.append(
        E(
          "summary",
          candidates.length + " 条剧情可能值得记为重要日期，是否收录？",
        ),
      );
      for (const r of candidates.slice(0, 10)) {
        const row = E("article");
        row.append(E("p", r.date.value + " · " + r.text));
        this.button(row, "加入重要日期", () => this.seedImportant(r));
        this.button(row, "不再询问这条", () =>
          this.j.change(() => {
            db.settings.dismissedDates ??= [];
            db.settings.dismissedDates.push(r.id);
          }, "略过日期候选"),
        );
        notice.append(row);
      }
      p.append(notice);
    }
    if (!this.calendarFilter) {
      p.append(E("h2", "尚未归档的剧情"));
      const rows = unarchivedRecords(db);
      for (const r of rows.slice(-this.limit)) this.record(p, r);
      if (rows.length > this.limit)
        this.button(p, "多看一些摘要", () => {
          this.limit += db.settings.displayCount;
        });
      if (!rows.length)
        p.append(E("p", "暂无未归档摘要，可到「整理」提取或生成。"));
    } else {
      p.append(E("h2", this.calendarDay || this.calendarFilter));
      const rows = db.records
        .filter((r) => r.valid && calendarMatch(this, r))
        .sort((a, b) => a.index - b.index);
      for (const r of rows.slice(0, this.limit)) this.record(p, r);
      if (rows.length > this.limit)
        this.button(p, "继续翻阅", () => {
          this.limit += db.settings.displayCount;
        });
    }
    const archives = db.archives
      .filter(
        (a) =>
          a.valid &&
          (!this.calendarFilter ||
            a.period.startsWith(this.calendarMonth?.slice(0, 4) ?? "")),
      )
      .sort((a, b) => a.period.localeCompare(b.period));
    if (archives.length) {
      const d = E("details");
      d.open = !!this.calendarFilter;
      d.append(E("summary", "按月与按年整理的往事"));
      for (const a of archives) {
        d.append(E("h3", a.period));
        this.archiveCard(d, a.period);
      }
      p.append(d);
    }
  }
  search(p) {
    const input = this.field(p, "查找剧情、日期、人物或物品", this.query);
    this.button(p, "查找", () => {
      this.query = input.value;
      this.render();
    });
    const matches = this.j.db.records
      .filter(
        (r) =>
          r.valid &&
          (r.text.includes(this.query) ||
            r.date.value.includes(this.query) ||
            this.j.db.events.some(
              (e) =>
                e.sources.includes(r.id) &&
                (e.title + e.text + e.keywords).includes(this.query),
            )),
      )
      .sort((a, b) => a.index - b.index);
    for (const r of matches.slice(0, this.limit)) this.record(p, r);
    for (const a of this.j.db.archives.filter(
      (a) =>
        a.valid &&
        (a.text.includes(this.query) || a.period.includes(this.query)),
    )) {
      p.append(E("h3", a.period));
      this.archiveCard(p, a.period);
    }
    if (matches.length > this.limit)
      this.button(p, "继续查阅", () => {
        this.limit += 80;
      });
    this.button(p, "撤销上次编辑", () => this.j.undo());
  }
  seedImportant(record, event) {
    this.anniversarySeed = {
      name:
        event?.title ?? record?.text.match(importantWords)?.[0] ?? "重要日期",
      date: event?.date?.value ?? record?.date.value ?? "",
      sources: event?.sources ?? record.sources ?? [record.id],
      eventId: event?.id ?? "",
    };
    this.anniversaryEvent = event?.id ?? "";
    this.view = "anniversary";
    this.render();
  }
  archiveCard(p, period) {
    const a = this.j.db.archives.find((x) => x.period === period);
    if (!a) return;
    const card = E("article", undefined, "sj-archive");
    card.dataset.recordId = a.id;
    card.append(
      E(
        "small",
        a.valid
          ? a.needsUpdate
            ? "整理后的往事 · 有新增来源待更新"
            : "整理后的往事"
          : "来源已变化 · 暂不注入",
      ),
    );
    this.editable(card, a, "archives");
    this.button(card, "阅读关联剧情", async () => {
      for (const source of a.sources) {
        const r = this.j.db.records.find((r) => r.id === source.id);
        if (r) await this.source(card, r);
      }
    });
    p.append(card);
  }
  editable(p, rec, collection) {
    const text = E("div", rec.text, "sj-narrative");
    p.append(text);
    const edit = () => {
      this.openEditors.add(rec.id);
      text.replaceChildren();
      const input = this.field(text, "叙事正文", rec.text, "textarea");
      this.button(text, "保存", async () => {
        if (!input.value.trim()) throw Error("记录不能为空");
        await this.j.change(() => {
          rec.text = input.value.trim();
          rec.manual = true;
          rec.protected = true;
          rec.revision = (rec.revision ?? 0) + 1;
        }, "人工编辑");
        this.openEditors.delete(rec.id);
      });
      this.button(text, "取消", () => {
        this.openEditors.delete(rec.id);
        this.render();
      });
    };
    this.button(p, "编辑记录", edit);
    this.button(p, rec.protected ? "解除保护" : "保护", () =>
      this.j.change(() => (rec.protected = !rec.protected)),
    );
    if (this.openEditors.has(rec.id)) edit();
  }
  record(p, r) {
    const c = E("article", undefined, "sj-entry");
    c.dataset.recordId = r.id;
    c.append(
      E(
        "small",
        `${r.date.value || "日期未知"}${r.date.season || ""} · ${r.imported ? "往期历史" : "第 " + r.index + " 楼"}${r.valid ? "" : " · 来源失效，停止注入"}${r.date.conflict || r.date.anchorInvalid ? " · 日期依据待核对" : ""}`,
      ),
    );
    if (r.retired)
      c.append(
        E(
          "p",
          "普通细节已经并入长期归档，仍可沿来源重温原文。",
          "sj-narrative",
        ),
      );
    else this.editable(c, r, "records");
    this.button(c, "校正日期", () => {
      const d = this.field(
        c,
        "剧情时间（YYYY / YYYY-MM / YYYY-MM-DD）",
        r.date.value,
      );
      this.button(c, "采用日期", () =>
        this.j.change(() => {
          if (d.value && !/^\d{4}(-\d{2}){0,2}$/.test(d.value))
            throw Error("日期格式无效");
          const date = M.dateInfo(d.value);
          if (d.value && date.value !== d.value) throw Error("日期不合法");
          r.date = { ...date, manual: true, conflict: false };
          r.revision++;
        }),
      );
    });
    this.button(c, "原文来源", () => this.source(c, r));
    this.button(c, "重新生成草稿", async () => {
      const draft = await this.j.generateFloorDraft(r.id);
      this.draft(c, draft.text, () => this.j.adoptFloorDraft(draft));
    });
    this.button(c, "关联事件", () => this.eventEditor(c, r));
    this.button(c, "加入重要日期", () => this.seedImportant(r));
    for (const e of this.j.db.events.filter((e) => e.sources.includes(r.id))) {
      const d = E("details");
      d.dataset.recordId = e.id;
      d.append(
        E(
          "summary",
          `${e.title} · ${["", "Ⅰ", "Ⅱ", "Ⅲ", "Ⅳ"][e.importance]}${e.valid ? "" : " · 失效"}`,
        ),
      );
      this.editable(d, e, "events");
      this.button(d, "修改关联与重要性", () => this.eventEditor(d, r, e));
      this.button(d, "加入重要日期", () => this.seedImportant(r, e));
      if (e.importance >= 3)
        bindLongPress(d, () => this.run(() => this.seedImportant(r, e)));
      this.button(d, "拆分事件", () => this.splitEvent(d, e));
      this.button(d, "删除事件", () =>
        this.j.change((db) => {
          db.events = db.events.filter((x) => x.id !== e.id);
        }, "删除事件"),
      );
      c.append(d);
    }
    const actions = E("div", undefined, "sj-entry-actions"),
      more = E("details", undefined, "sj-entry-more");
    more.append(E("summary", "更多操作"));
    for (const button of [...c.children].filter(
      (x) => x.tagName === "BUTTON",
    )) {
      if (["编辑记录", "原文来源"].includes(button.textContent))
        actions.append(button);
      else more.append(button);
    }
    actions.append(more);
    c.append(actions);
    p.append(c);
  }
  async source(p, r) {
    const source = await this.j.readSource(r);
    if (!source) {
      p.append(E("p", "原文不可用：导入历史或来源已删除。"));
      return;
    }
    const d = E("details");
    d.open = true;
    d.append(
      E(
        "summary",
        source.matches
          ? source.oldSwipe
            ? "原始 Swipe 版本 · 不改变当前选择"
            : "原始聊天 · 保持现有隐藏状态"
          : "当前楼层已是另一版本，以下不是这条旧记忆的原始依据",
      ),
      E("pre", source.raw),
    );
    this.button(d, "跳转正文", async () => {
      await this.j.refresh();
      const now = this.j.src.find((x) => x.id === r.sourceId);
      if (!now) throw Error("原楼层已删除");
      await this.j.navigate?.(now.index);
      const target = document.querySelector(`#chat .mes[mesid="${now.index}"]`);
      if (!target) throw Error("原楼层尚未渲染，仍可在手账里阅读");
      if (!target.getClientRects().length)
        throw Error("原楼层仍隐藏，请在手账中阅读，或主动恢复该楼层显示");
      this.root.close();
      target.scrollIntoView({ block: "center", behavior: "smooth" });
    });
    if (source.owned)
      this.button(d, "恢复此楼层显示", async () => {
        await this.j.restoreSource(source.id);
        const target = document.querySelector(
          `#chat .mes[mesid="${source.index}"]`,
        );
        target?.setAttribute("is_system", "false");
      });
    p.append(d);
  }
  eventEditor(p, r, e) {
    const form = E("section");
    const existing = this.select(
      form,
      "加入已有事件（合并来源）",
      e?.id ?? "",
      [["", "建立新事件"], ...this.j.db.events.map((x) => [x.id, x.title])],
    );
    const title = this.field(form, "事件名称", e?.title ?? ""),
      text = this.field(
        form,
        "事件经过与有意义的细节",
        e?.text ?? r.text,
        "textarea",
      ),
      date = this.field(
        form,
        "事件实际日期（回忆请填历史日期）",
        e?.date?.value ?? r.date.value,
      ),
      level = this.select(form, "重要性", String(e?.importance ?? 1), [
        ["1", "Ⅰ 日常"],
        ["2", "Ⅱ 普通经历"],
        ["3", "Ⅲ 重要经历"],
        ["4", "Ⅳ 永久记忆"],
      ]),
      keywords = this.field(
        form,
        "人物、地点、物品、关键词",
        e?.keywords ?? "",
      );
    const candidates = [
      ...(r.date.historicalCandidates ?? []),
      ...(r.date.candidates ?? []),
    ];
    if (candidates.length > 1 || r.date.historicalCandidates?.length) {
      const candidate = this.select(
        form,
        "已有日期线索（请核对事件实际发生时间）",
        "",
        [
          ["", "手动填写"],
          ...candidates
            .filter((x) => x.value)
            .map((x) => [x.value, x.value + " · " + x.basis]),
        ],
      );
      candidate.onchange = () => {
        if (candidate.value) {
          date.value = candidate.value;
          date.dispatchEvent(new Event("input", { bubbles: true }));
        }
      };
    }
    const chosen = new Set(e?.sources ?? [r.id]);
    const list = E("details");
    list.append(E("summary", "选择关联剧情来源"));
    for (const rec of this.j.db.records.filter((x) => x.valid && !x.retired)) {
      const check = this.field(
        list,
        `${rec.date.value || "时间未知"} · 第 ${rec.index} 楼 · ${rec.text.slice(0, 45)}`,
        chosen.has(rec.id),
        "checkbox",
      );
      check.onchange = () =>
        check.checked ? chosen.add(rec.id) : chosen.delete(rec.id);
    }
    form.append(list);
    existing.onchange = () => {
      const old = this.j.db.events.find((x) => x.id === existing.value);
      if (old) {
        title.value = old.title;
        text.value = old.text;
        date.value = old.date?.value ?? "";
        level.value = String(old.importance);
        old.sources.forEach((id) => chosen.add(id));
      }
    };
    this.button(form, "保存事件", () =>
      this.j.change((db) => {
        if (!title.value.trim() || !chosen.size)
          throw Error("请填写名称并选择剧情来源");
        const old = db.events.find((x) => x.id === existing.value),
          item = {
            id: old?.id ?? M.uid(),
            title: title.value,
            text: text.value,
            date: M.dateInfo(date.value),
            importance: +level.value,
            sources: [...chosen],
            keywords: keywords.value,
            protected: +level.value === 4,
            valid: true,
          };
        if (old) Object.assign(old, item);
        else db.events.push(item);
      }, "事件关联"),
    );
    this.button(form, "取消", () => this.render());
    p.append(form);
  }
  splitEvent(p, event) {
    const form = E("section"),
      title = this.field(form, "拆分出的事件名称", ""),
      text = this.field(form, "拆分出的实际经过", "", "textarea"),
      chosen = new Set();
    const retained = this.field(
      form,
      "保留在原事件中的经过（请核对来源）",
      event.text,
      "textarea",
    );
    for (const id of event.sources) {
      const r = this.j.db.records.find((x) => x.id === id);
      if (!r) continue;
      const check = this.field(
        form,
        "第 " + r.index + " 楼 · " + (r.text || "已归档来源").slice(0, 50),
        false,
        "checkbox",
      );
      check.onchange = () =>
        check.checked ? chosen.add(id) : chosen.delete(id);
    }
    this.button(form, "保存拆分", () =>
      this.j.change((db) => {
        if (
          !title.value.trim() ||
          !text.value.trim() ||
          !retained.value.trim() ||
          !chosen.size ||
          chosen.size === event.sources.length
        )
          throw Error("请填写实际经过，并将部分来源分给新事件");
        const old = db.events.find((x) => x.id === event.id);
        if (!old) throw Error("事件已变化");
        db.events.push({
          ...M.clone(old),
          id: M.uid(),
          title: title.value.trim(),
          text: text.value.trim(),
          sources: [...chosen],
          manual: true,
        });
        old.sources = old.sources.filter((id) => !chosen.has(id));
        old.text = retained.value.trim();
        old.manual = true;
      }, "拆分事件"),
    );
    p.append(form);
  }
  draft(p, text, accept) {
    const d = E("section", undefined, "sj-draft");
    d.append(E("h3", "待采用草稿"), E("p", text));
    this.button(d, "采用草稿", accept);
    this.button(d, "取消", () => d.remove());
    p.append(d);
  }
  tasks(p) {
    summaryConfiguration(this, p);
    const db = this.j.db,
      j = this.j;
    const from = this.field(p, "起始楼层", 0, "number"),
      to = this.field(p, "结束楼层", Math.max(0, j.src.length - 1), "number");
    p.append(
      E(
        "p",
        `待摘要 ${M.pending(db, j.src).length} 楼 · ${j.busy ? "正在处理" : "没有运行中任务"} · 提取失败不会自动调用 API`,
      ),
    );
    this.button(p, "提取已有摘要（不调用 API）", () =>
      j.extractRange(+from.value, +to.value),
    );
    this.button(p, "多楼独立批量生成（调用 API）", () =>
      j.batch(+from.value, +to.value),
    );
    this.button(p, "逐楼生成 / 补齐失败（调用 API）", () =>
      j.batch(+from.value, +to.value, true),
    );
    this.button(p, "应用自动隐藏规则（不调用 API）", async () => {
      await j.save();
      await j.hide();
    });
    this.button(p, "恢复全部插件隐藏（保留原有手动隐藏）", () =>
      j.restoreAllHidden(),
    );
    const estimate = E("p");
    const updateEstimate = () => {
      const count = M.pending(db, j.src, +from.value, +to.value).length;
      estimate.textContent =
        "选定范围待处理 " +
        count +
        " 楼，预计至少 " +
        Math.ceil(count / Math.max(1, db.settings.batch)) +
        " 次多楼请求；输入较长时会缩小批次。";
    };
    from.addEventListener("input", updateEstimate);
    to.addEventListener("input", updateEstimate);
    updateEstimate();
    p.append(estimate);
    this.button(p, "批量重做已有摘要草稿（调用 API）", () =>
      j.batch(+from.value, +to.value, false, true),
    );
    this.button(p, "停止后续请求", () => {
      j.stopped = true;
    });
    for (const t of db.tasks) {
      const d = E("details");
      d.append(
        E(
          "summary",
          `${t.status} · ${t.done.length}/${t.targets.length} · 失败 ${t.failed.length}`,
        ),
        E("pre", JSON.stringify(t.failed, null, 2)),
        E("pre", t.raw),
      );
      if (t.status !== "done") {
        this.button(d, "继续此任务（使用原提示词）", () => j.resumeTask(t.id));
        this.button(d, "失败项改为逐楼重试", () => j.resumeTask(t.id, true));
      }
      for (const draft of (t.drafts ?? [])
        .filter((d) => !d.accepted)
        .slice(0, 50)) {
        const card = E("section");
        card.append(E("p", draft.text));
        this.button(
          card,
          draft.manual ? "采用草稿，替换人工版本并保护" : "采用这条重做草稿",
          () => j.adoptSummaryDraft(t.id, draft.sourceId),
        );
        d.append(card);
      }
      p.append(d);
    }
    this.button(p, "按剧情年月整理总结草稿（调用 API）", async () => {
      const now = M.currentStoryDate(db, j.src),
        monthNumber = (v) =>
          Number(v.slice(0, 4)) * 12 + Number(v.slice(5, 7) || 1);
      const periods = [
        ...new Set(
          db.records
            .filter(
              (r) =>
                r.valid &&
                r.date.value.length >= 7 &&
                !r.date.conflict &&
                !r.date.anchorInvalid,
            )
            .map((r) =>
              now &&
              monthNumber(now) - monthNumber(r.date.value) >=
                db.settings.yearAge
                ? r.date.value.slice(0, 4)
                : r.date.value.slice(0, 7),
            ),
        ),
      ].sort();
      for (const value of periods) {
        const old = db.archives.find((a) => a.period === value);
        if (old?.manual || old?.protected) continue;
        const draft = await j.archive(value);
        db.archiveDrafts ??= [];
        db.archiveDrafts = db.archiveDrafts
          .filter((x) => x.id !== draft.id)
          .slice(-19);
        db.archiveDrafts.push(draft);
        await j.save();
        this.render();
      }
      if (!periods.length)
        throw Error("尚无可按年月整理的可靠剧情日期，请先生成摘要并核对日期");
    });
    const period = this.field(p, "单独整理某月或某年（可选）", "");
    this.button(p, "生成归档草稿（调用 API）", async () => {
      if (!/^\d{4}(-\d{2})?$/.test(period.value))
        throw Error("请填写月份或年份");
      const a = await j.archive(period.value);
      db.archiveDrafts ??= [];
      db.archiveDrafts = db.archiveDrafts
        .filter((x) => x.id !== a.id)
        .slice(-19);
      db.archiveDrafts.push(a);
      await j.save();
      this.render();
    });
    for (const draft of db.archiveDrafts ?? []) {
      const box = E("section");
      box.append(E("h3", draft.period));
      this.draft(box, draft.text, () => j.adoptArchive(draft));
      this.button(box, "丢弃这份总结草稿", () =>
        j.change(() => {
          db.archiveDrafts = db.archiveDrafts.filter((x) => x.id !== draft.id);
        }, "丢弃总结草稿"),
      );
      p.append(box);
    }
    const now = this.field(
      p,
      "代谢预览：当前剧情年月",
      M.currentStoryDate(db, j.src).slice(0, 7),
    );
    this.button(p, "预览意义驱动代谢", () => {
      if (!/^\d{4}-\d{2}$/.test(now.value)) throw Error("请输入当前剧情年月");
      const plan = M.metabolism(db, now.value);
      const d = E("section");
      for (const item of plan) {
        const record = db.records.find((r) => r.id === item.id);
        d.append(
          E(
            "p",
            "第 " +
              record.index +
              " 楼：" +
              { keep: "保留", compress: "由归档承接", retire: "退出普通细节" }[
                item.action
              ] +
              " · " +
              item.reason,
          ),
        );
      }
      this.button(d, "采用以上代谢结果", () =>
        j.change((db) => M.retire(db, plan), "代谢"),
      );
      p.append(d);
    });
  }
  anniversary(p) {
    const db = this.j.db;
    const editor = (a, seed = {}) => {
      const f = E("section");
      const name = this.field(f, "名称", a?.name ?? seed.name ?? ""),
        date = this.field(
          f,
          "日期（保留实际精度）",
          a?.date ?? seed.date ?? "",
        ),
        people = this.field(f, "相关人物", a?.people ?? ""),
        source = this.field(
          f,
          "来源楼层",
          a?.sources
            ?.map((id) => this.j.db.records.find((r) => r.id === id))
            .filter((r) => r && !r.imported)
            .map((r) => r.index)
            .join(",") ??
            seed.source ??
            "",
        ),
        event = this.select(
          f,
          "关联事件",
          a?.eventId ?? seed.eventId ?? this.anniversaryEvent ?? "",
          [["", "无"], ...db.events.map((e) => [e.id, e.title])],
        ),
        repeat = this.select(f, "重复方式", a?.repeat ?? "year", [
          ["year", "每年"],
          ["once", "一次"],
        ]);
      this.button(f, "保存重要日期", () =>
        this.j.change(() => {
          if (!name.value.trim() || !validDate(date.value))
            throw Error("请填写名称和合法日期，保留实际精度");
          const x = {
            id: a?.id ?? M.uid(),
            name: name.value,
            date: date.value,
            precision: M.dateInfo(date.value).precision,
            people: people.value,
            source: source.value,
            sources: source.value
              .split(",")
              .map((x) => x.trim())
              .filter(Boolean)
              .map((x) => {
                const r = db.records.find(
                  (r) => r.valid && r.index === Number(x) && !r.imported,
                );
                if (!r) throw Error("来源楼层无效：" + x);
                return r.id;
              })
              .concat(a?.sources ?? seed.sources ?? [])
              .filter((id, i, all) => all.indexOf(id) === i),
            eventId: event.value,
            repeat: repeat.value,
            valid: true,
          };
          if (a) Object.assign(a, x);
          else db.anniversaries.push(x);
          this.anniversarySeed = null;
        }),
      );
      p.append(f);
    };
    this.button(p, "新增重要日期", () => editor());
    if (this.anniversarySeed) editor(null, this.anniversarySeed);
    for (const a of db.anniversaries) {
      const d = E("article");
      d.append(
        E("h3", `${a.name} · ${a.date}${a.valid ? "" : " · 来源待核对"}`),
      );
      this.button(d, "编辑", () => editor(a));
      this.button(d, "删除", () =>
        this.j.change(
          () =>
            (db.anniversaries = db.anniversaries.filter((x) => x.id !== a.id)),
        ),
      );
      p.append(d);
    }
    this.button(p, "查找候选（不自动采用）", () => {
      for (const r of db.records.filter(
        (r) => r.valid && /生日|相识|求婚|结婚|离别|忌日/.test(r.text),
      )) {
        p.append(E("p", `${r.date.value || "日期未知"} · ${r.text}`));
        this.button(p, "确认候选并填写重要日期", () =>
          editor(null, {
            name:
              (r.text.match(/生日|相识|求婚|结婚|离别|忌日/)?.[0] ?? "往事") +
              "重要日期",
            date: r.date.value,
            source: r.imported ? "" : String(r.index),
            eventId:
              db.events.find((e) => e.valid && e.sources.includes(r.id))?.id ??
              "",
          }),
        );
      }
    });
  }
  download(name, value) {
    const url = URL.createObjectURL(
      new Blob(
        [typeof value === "string" ? value : JSON.stringify(value, null, 2)],
        { type: "application/json;charset=utf-8" },
      ),
    );
    const a = E("a");
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  transfer(p) {
    p.append(
      E("pre", JSON.stringify(M.health(this.j.db, this.j.src), null, 2)),
    );
    p.append(
      E(
        "p",
        "导出不包括淘汰正文、密钥和任务缓存。待摘要可到「整理」补齐，导出不会自动调用 API。导入以往期历史追加，不覆盖当前记录。",
      ),
    );
    this.button(p, "导出当前有效手账", () =>
      this.download("story-journal.json", M.exportBook(this.j.db)),
    );
    const world = this.field(
      p,
      "同步至 User 世界书名称（禁用的专属备份条目）",
      this.j.db.worldMirrorName ?? "",
    );
    this.button(p, "同步世界书备份", async () => {
      await mirrorWorld(this.j, world.value);
    });
    this.button(p, "移除手账注释区域（保留其他文字）", () =>
      removeNote(this.j),
    );
    this.button(p, "核验世界书备份并预览恢复", async () => {
      const entries = await worldBackup(this.j, world.value);
      if (!entries.length) throw Error("没有手账专属备份条目");
      for (const item of entries) {
        const section = E("section");
        section.append(
          E("p", item.name + " · " + item.pack.records.length + " 条往期记录"),
        );
        this.button(section, "追加恢复此备份", () =>
          this.j.change((db) => M.importBook(db, item.pack), "恢复世界书备份"),
        );
        p.append(section);
      }
    });
    const file = this.field(p, "选择手账 JSON", "", "file");
    file.accept = ".json";
    this.button(p, "核验导入文件", async () => {
      const f = file.files[0];
      if (!f) throw Error("请选择文件");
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
  settings(p) {
    configuration(this, p);
  }
  async copyText(text, parent) {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const field = document.createElement("textarea");
    field.value = text;
    field.readOnly = true;
    field.style.cssText = "position:fixed;left:-9999px";
    document.body.append(field);
    field.select();
    const copied = document.execCommand("copy");
    field.remove();
    if (!copied) {
      const manual = this.field(
        parent,
        "请长按或选择以下日志后复制",
        text,
        "textarea",
      );
      manual.focus();
      manual.select();
    }
  }
  diagnostics(p) {
    p.append(
      E("h2", "健康检查（只读）"),
      E("pre", JSON.stringify(M.health(this.j.db, this.j.src), null, 2)),
    );
    this.button(p, "重新核验", () => this.j.refresh());
    p.append(
      E(
        "pre",
        JSON.stringify(
          this.j.lastSave ?? { 说明: "尚未完成保存读回" },
          null,
          2,
        ),
      ),
    );
    this.button(p, "核验保存", () => this.j.save());
    this.button(p, "更新注入预览", () => this.j.inject());
    p.append(
      E("h3", "最近扩展注入槽"),
      E(
        "pre",
        JSON.stringify(this.j.preview ?? { 说明: "尚未提交注入槽" }, null, 2),
      ),
    );
    p.append(
      E(
        "p",
        "预览是扩展注入槽内容，未声称最终网络请求或模型已收到。Vertex AI、代理与最终注入位置仍需要实际酒馆验收。",
      ),
    );
    const filter = this.field(p, "日志筛选", "");
    const list = E("pre");
    const update = () =>
      (list.textContent = this.j.db.logs
        .filter(
          (x) =>
            !filter.value ||
            x.type.includes(filter.value) ||
            x.text.includes(filter.value),
        )
        .map((x) => `${new Date(x.at).toLocaleString()} [${x.type}] ${x.text}`)
        .join("\n"));
    filter.oninput = update;
    update();
    p.append(list);
    this.button(p, "复制日志", () => this.copyText(list.textContent, p));
    this.button(p, "导出日志", () =>
      this.download("journal-log.json", this.j.db.logs),
    );
    this.button(p, "清理日志", () => this.j.change((db) => (db.logs = [])));
  }
}
