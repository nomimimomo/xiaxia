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
    this.viewport = bindPanelViewport(this.root, () => j.db?.settings ?? {});
    j.onUpdate = () => this.render();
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
    }
    const { db } = this.j;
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
      ["timeline", "剧情时间线"],
      ["anniversary", "纪念日"],
      ["tasks", "摘要任务"],
      ["transfer", "导入导出"],
      ["settings", "设置"],
      ["diagnostics", "诊断与日志"],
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
    const layout = E("div", undefined, "sj-timeline-layout"),
      sidebar = E("aside", undefined, "sj-calendar-pane"),
      story = E("section", undefined, "sj-story-pane");
    layout.append(sidebar, story);
    p.append(layout);
    calendar(this, sidebar);
    p = story;
    const title = E("div", undefined, "sj-story-heading");
    title.append(
      E("span", "THE STORY SO FAR", "sj-eyebrow"),
      E(
        "h2",
        this.calendarDay
          ? this.calendarDay.replaceAll("-", " / ")
          : this.calendarFilter === "unknown"
            ? "时间未定的往事"
            : "沿着时间，重读故事",
      ),
    );
    p.append(title);
    const search = this.field(p, "查找过去的经历", this.query);
    search.dataset.focus = "search";
    search.onchange = () => {
      this.query = search.value;
      this.render();
    };
    this.button(p, "回到最近剧情", () => {
      this.query = "";
      this.limit = 80;
      p.scrollTop = 0;
    });
    this.button(p, "撤销上次编辑", () => this.j.undo());
    const rs = db.records
      .filter(
        (x) =>
          calendarMatch(this, x) &&
          (!this.query ||
            x.text.includes(this.query) ||
            x.date.value.includes(this.query) ||
            db.events.some(
              (e) =>
                e.sources.includes(x.id) &&
                (e.title.includes(this.query) ||
                  e.text.includes(this.query) ||
                  e.keywords?.includes(this.query)),
            )),
      )
      .sort(
        (a, b) => b.date.value.localeCompare(a.date.value) || b.index - a.index,
      );
    if (!rs.length)
      p.append(
        E(
          "p",
          "这本手账还没有记录。打开「摘要任务」，先提取聊天中已有的摘要，或主动生成缺失摘要。",
          "sj-empty",
        ),
      );
    const groups = new Map();
    for (const r of rs) {
      const y = r.date.value.slice(0, 4) || "未知年份";
      if (!groups.has(y)) groups.set(y, new Map());
      const m = r.date.value.slice(5, 7) || "未知月份";
      if (!groups.get(y).has(m)) groups.get(y).set(m, []);
      groups.get(y).get(m).push(r);
    }
    let shown = 0;
    for (const [year, months] of groups) {
      const yd = E("details");
      yd.open = this.query !== "" || year === [...groups.keys()][0];
      yd.append(E("summary", year === "未知年份" ? year : year + " 年"));
      this.archiveCard(yd, year);
      for (const [month, rows] of months) {
        const md = E("details");
        md.open = yd.open && month === [...months.keys()][0];
        md.append(E("summary", month === "未知月份" ? month : month + " 月"));
        const period = year + "-" + month;
        if (month !== "未知月份") this.archiveCard(md, period);
        const renderRows = () => {
          if (md.dataset.loaded) return;
          md.dataset.loaded = "1";
          for (const rec of rows.slice(0, this.limit)) {
            this.record(md, rec);
            shown++;
          }
          if (rows.length > this.limit)
            this.button(md, "继续翻阅", () => {
              this.limit += 80;
              this.render();
            });
        };
        md.ontoggle = () => {
          if (md.open) renderRows();
        };
        if (md.open) renderRows();
        yd.append(md);
      }
      p.append(yd);
    }
    if (M.pending(db, this.j.src).length >= db.settings.remind)
      p.prepend(
        E(
          "aside",
          `已有 ${M.pending(db, this.j.src).length} 楼待处理，可到摘要任务整理。`,
        ),
      );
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
    for (const e of this.j.db.events.filter((e) => e.sources.includes(r.id))) {
      const d = E("details");
      d.append(
        E(
          "summary",
          `${e.title} · ${["", "Ⅰ", "Ⅱ", "Ⅲ", "Ⅳ"][e.importance]}${e.valid ? "" : " · 失效"}`,
        ),
      );
      this.editable(d, e, "events");
      this.button(d, "修改关联与重要性", () => this.eventEditor(d, r, e));
      this.button(d, "设为纪念日", () => {
        this.view = "anniversary";
        this.anniversaryEvent = e.id;
      });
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
    const retained=this.field(form,"保留在原事件中的经过（请核对来源）",event.text,"textarea");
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
          !text.value.trim() || !retained.value.trim() ||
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
        old.sources = old.sources.filter((id) => !chosen.has(id));old.text=retained.value.trim();old.manual=true;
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
    const period = this.field(p, "整理月份或年份（YYYY-MM / YYYY）", "");
    this.button(p, "生成归档草稿（调用 API）", async () => {
      if (!/^\d{4}(-\d{2})?$/.test(period.value))
        throw Error("请填写月份或年份");
      const a = await j.archive(period.value);
      this.draft(p, a.text, () => j.adoptArchive(a));
    });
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
        source = this.field(f, "来源楼层", a?.source ?? seed.source ?? ""),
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
      this.button(f, "保存纪念日", () =>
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
              }),
            eventId: event.value,
            repeat: repeat.value,
            valid: true,
          };
          if (a) Object.assign(a, x);
          else db.anniversaries.push(x);
        }),
      );
      p.append(f);
    };
    this.button(p, "新增纪念日", () => editor());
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
        this.button(p, "确认候选并填写纪念日", () =>
          editor(null, {
            name:
              (r.text.match(/生日|相识|求婚|结婚|离别|忌日/)?.[0] ?? "往事") +
              "纪念日",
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
        "导出不包括淘汰正文、密钥和任务缓存。待摘要可到摘要任务补齐，导出不会自动调用 API。导入以往期历史追加，不覆盖当前记录。",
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
    this.button(p, "同步到作者注释专属区域", async () => {
      await this.j.inject();
      await mirrorNote(this.j);
    });
    p.append(
      E(
        "p",
        "聊天元数据为正式手账。世界书是额外备份；作者注释同步的是预算内记忆文本，会按原有注释设置参与注入，请先在设置关闭默认记忆注入以免重复。",
      ),
    );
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
    const j = this.j,
      s = j.db.settings,
      fields = {};
    p.append(E("h2", "面板显示"));
    fields.panelWidth = this.field(
      p,
      "面板宽度（可视区域百分比，50–100）",
      s.panelWidth ?? 100,
      "number",
    );
    fields.panelHeight = this.field(
      p,
      "面板高度（可视区域百分比，50–100）",
      s.panelHeight ?? 96,
      "number",
    );
    this.button(p, "恢复居中尺寸", () => {
      fields.panelWidth.value = "100";
      fields.panelHeight.value = "96";
    });
    p.append(E("h2", "摘要与正文范围"));
    for (const [key, label] of [
      ["window", "近期完整正文 N"],
      ["batch", "每批楼层上限"],
      ["inputBudget", "输入 Token 预算"],
      ["outputBudget", "摘要输出 Token 上限"],
      ["remind", "待处理提醒 M（楼层数）"],
      ["monthAge", "月份整理建议距离（月）"],
      ["yearAge", "年份整理建议距离（月）"],
    ])
      fields[key] = this.field(p, label, s[key], "number");
    for (const [key, label] of [
      [
        "autoMetabolism",
        "自动执行无需 API 的普通旧细节代谢（有有效归档才处理）",
      ],
      ["autoExtract", "自动提取已有摘要（无额外 API）"],
      ["autoHide", "成功保存后自动隐藏窗口外正文"],
      ["inject", "启用记忆注入"],
      ["injectFloors", "注入窗口外楼层摘要"],
      ["injectMonths", "注入月份归档"],
      ["injectYears", "注入年份归档"],
      ["injectEvents", "注入有意义事件细节"],
      ["anniversaryInject", "注入有效纪念日"],
    ])
      fields[key] = this.field(p, label, s[key], "checkbox");
    fields.timeTag = this.field(
      p,
      "状态栏日期标签（可选，不含尖括号）",
      s.timeTag ?? "",
    );
    fields.timePattern = this.field(
      p,
      "状态栏日期正则（可选，第一捕获组为日期文本）",
      s.timePattern ?? "",
    );
    fields.timeAnchor = this.field(
      p,
      "剧情时间锚点（仅在已知时填写 YYYY-MM-DD / YYYY-MM / YYYY）",
      s.timeAnchor ?? "",
    );
    fields.keepTag = this.field(p, "只保留正文标签（留空为全文）", s.keepTag);
    fields.excludeTags = this.field(
      p,
      "排除辅助标签（逗号分隔）",
      s.excludeTags,
    );
    const excluded = this.field(
      p,
      "排除非剧情楼层（逗号分隔）",
      s.excludedSourceIds
        ? j.src
            .filter((x) => s.excludedSourceIds.includes(x.id))
            .map((x) => x.index)
            .join(",")
        : s.excluded.join(","),
    );
    let profiles = [];
    try {
      profiles = j
        .context()
        .ConnectionManagerRequestService.getSupportedProfiles();
    } catch {}
    fields.profile = this.select(p, "摘要连接", s.profile, [
      ["", "跟随当前酒馆 API"],
      ...profiles.map((x) => [x.id, x.name]),
    ]);
    fields.promptMode = this.select(p, "提示词来源", s.promptMode, [
      ["builtin", "内置"],
      ["custom", "自定义"],
      ["follow", "跟随当前预设条目"],
      ["preset", "其他已保存预设条目"],
    ]);
    fields.presetApi = this.select(
      p,
      "独立提示词预设所属 API",
      s.presetApi ?? "",
      [
        ["", "当前 API"],
        ["openai", "Chat Completion"],
        ["textgenerationwebui", "Text Completion"],
        ["kobold", "Kobold"],
        ["novel", "NovelAI"],
      ],
    );
    fields.preset = this.field(p, "指定预设名称", s.preset);
    const ids = this.field(
      p,
      "选中提示词条目标识（逗号分隔）",
      s.promptIds.join(","),
    );
    this.button(p, "读取预设提示词列表", () => {
      const pm = j
        .context()
        .getPresetManager(fields.presetApi.value || undefined);
      const preset = pm.getCompletionPresetByName(
        fields.preset.value || pm.getSelectedPresetName(),
      );
      if (!preset?.prompts) throw Error("当前 API 预设无可读提示词列表");
      for (const item of preset.prompts) {
        const check = this.field(
          p,
          item.name || item.identifier,
          s.promptIds.includes(item.identifier),
          "checkbox",
        );
        check.onchange = () => {
          const set = new Set(ids.value.split(",").filter(Boolean));
          if (check.checked) set.add(item.identifier);
          else set.delete(item.identifier);
          ids.value = [...set].join(",");
        };
        p.append(E("small", item.content));
      }
    });
    for (const [key, label] of [
      ["prompt", "楼层摘要提示词"],
      ["monthPrompt", "月份整理提示词"],
      ["yearPrompt", "年份整理提示词"],
    ])
      fields[key] = this.field(p, label, s[key], "textarea");
    p.append(E("h2", "摘要提取规则"));
    const binding = this.field(
      p,
      "规则绑定预设名（留空为全局默认）",
      j.preset(),
    );
    const initial = j.rule(),
      controls = E("section");
    p.append(controls);
    let reference = initial.reference;
    const type = this.select(controls, "摘要格式", initial.type, [
      ["tag", "标签内容"],
      ["markers", "起止标记"],
      ["regex", "自定义或已有正则"],
    ]);
    const tag = this.field(
        controls,
        "摘要标签（不含尖括号）",
        initial.tag ?? "summary",
      ),
      start = this.field(controls, "起始标记", initial.start ?? ""),
      end = this.field(controls, "结束标记", initial.end ?? ""),
      pattern = this.field(controls, "正则表达式", initial.pattern ?? ""),
      flags = this.field(controls, "正则标志（如 i、s）", initial.flags ?? ""),
      group = this.field(controls, "捕获组序号", initial.group ?? 1, "number"),
      multiple = this.select(
        controls,
        "同一楼匹配到多份时",
        initial.multiple ?? "review",
        [
          ["review", "等待人工核对"],
          ["first", "使用第一份"],
          ["last", "使用最后一份"],
          ["join", "按原顺序合并"],
        ],
      );
    const rule = { value: "" };
    const syncRule = () => {
      rule.value = JSON.stringify({
        type: type.value,
        tag: tag.value,
        start: start.value,
        end: end.value,
        pattern: pattern.value,
        flags: flags.value,
        group: Number(group.value),
        multiple: multiple.value,
        reference,
      });
      tag.parentElement.hidden = type.value !== "tag";
      start.parentElement.hidden = end.parentElement.hidden =
        type.value !== "markers";
      pattern.parentElement.hidden =
        flags.parentElement.hidden =
        group.parentElement.hidden =
          type.value !== "regex";
    };
    for (const control of [
      type,
      tag,
      start,
      end,
      pattern,
      flags,
      group,
      multiple,
    ]) {
      control.addEventListener("input", syncRule);
      control.addEventListener("change", syncRule);
    }
    syncRule();
    this.button(p, "读取酒馆已有正则候选", async () => {
      const scripts = await j.regexScripts?.();
      if (!scripts) throw Error("正则接口不可读取");
      for (const script of scripts)
        this.button(p, "采用候选：" + script.scriptName, () => {
          const match = script.findRegex.match(/^\/(.*)\/([dgimsuvy]*)$/s);
          type.value = "regex";
          pattern.value = match ? match[1] : script.findRegex;
          flags.value = match ? match[2] : "";
          reference = script.id;
          syncRule();
        });
    });
    const testFloor = this.field(p, "测试提取的原始楼层号", 0, "number");
    this.button(p, "预览提取（不调用 API）", () => {
      const source = j.src.find((x) => x.index === Number(testFloor.value));
      if (!source) throw Error("测试楼层不存在");
      p.append(E("pre", M.extract(source.raw, JSON.parse(rule.value))));
    });
    this.button(p, "扫描聊天与预设标签候选", () => {
      const tags = new Set(),
        pm = j.context().getPresetManager(),
        preset = pm?.getCompletionPresetByName(pm.getSelectedPresetName());
      for (const raw of [
        ...j.src.slice(-30).map((x) => x.raw),
        ...(preset?.prompts ?? []).map((x) => x.content),
      ])
        for (const match of raw.matchAll(/<([\w\u4e00-\u9fff]+)>/g))
          tags.add(match[1]);
      p.append(E("p", "候选（尚未采用）：" + [...tags].join("、")));
    });
    p.append(E("h2", "上下文注入"));
    fields.injectMode = this.select(p, "注入方式", s.injectMode ?? "slot", [
      ["slot", "扩展注入槽"],
      ["macro", "仅预设宏 {{story_memory}}"],
    ]);
    for (const [key, label] of [
      ["budget", "注入 Token 预算"],
      ["anniversaryDays", "近期纪念日范围（剧情日前后天数）"],
      ["depth", "注入深度"],
    ])
      fields[key] = this.field(p, label, s[key], "number");
    fields.position = this.select(p, "位置", String(s.position), [
      ["1", "Chat History"],
      ["0", "After Story String"],
      ["2", "Before Story String"],
    ]);
    fields.role = this.select(p, "角色", String(s.role), [
      ["0", "System"],
      ["1", "User"],
      ["2", "Assistant"],
    ]);
    this.button(p, "保存设置", () =>
      j.change(() => {
        for (const [key, f] of Object.entries(fields)) {
          if (typeof s[key] === "number") {
            const n = Number(f.value);
            if (
              !Number.isInteger(n) ||
              n < 0 ||
              (["batch", "inputBudget", "outputBudget"].includes(key) &&
                n === 0)
            )
              throw Error("数值设置无效：" + key);
            s[key] = n;
          } else s[key] = f.type === "checkbox" ? f.checked : f.value;
        }
        if (s.timePattern) new RegExp(s.timePattern);
        if (s.timeAnchor && !validDate(s.timeAnchor))
          throw Error("剧情时间锚点无效");
        if (
          s.panelWidth < 50 ||
          s.panelWidth > 100 ||
          s.panelHeight < 50 ||
          s.panelHeight > 100
        )
          throw Error("面板尺寸须在 50–100 之间");
        s.batch = Math.min(s.batch, 50);
        s.excluded = excluded.value.split(",").filter(Boolean).map(Number);
        s.excludedSourceIds = s.excluded.map((index) => {
          const source = j.src.find((x) => x.index === index);
          if (!source) throw Error("排除楼层无效");
          return source.id;
        });
        s.promptIds = ids.value.split(",").filter(Boolean);
        const r = JSON.parse(rule.value);
        if (!["tag", "markers", "regex"].includes(r.type))
          throw Error("规则类型无效");
        if (r.type === "regex") new RegExp(r.pattern, r.flags ?? "");
        const ruleKey = binding.value
          ? (j.context().mainApi ?? "current") + ":" + binding.value
          : "default";
        r.version = (s.rules[ruleKey]?.version ?? 0) + 1;
        s.rules[
          binding.value
            ? (j.context().mainApi ?? "current") + ":" + binding.value
            : "default"
        ] = r;
      }, "设置"),
    );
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
