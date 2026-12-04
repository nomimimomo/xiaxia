import {Journal} from './journal.js';
import {listBooks,readBook,openBookChat} from './library.js';
import {memoryRows,searchMemories} from './reading.js';
import {FloorSelection} from './selection.js';
import {reminderItems} from './reminders.js';
import {countdownDates} from './important-dates.js';
import {growthProfiles} from './growth.js';
import {taskView} from "./task-view.js";
import {sourceDates} from "./new-date.js";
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
    this.j = j;this.liveJournal=j;this.selection=new FloorSelection(this);this.books=[];this.notices=new Set();
    this.drafts = new Map();
    this.openEditors = new Set();
    this.renderEpoch = j.epoch;
    this.limit = 80;
    this.query = "";
    this.view = "shelf";
    this.root = E("dialog", undefined, "sj-book");
    this.root.id = "sj-journal";
    document.body.append(this.root);
    this.viewport = bindPanelViewport(this.root, () => ({}));
    j.onUpdate = () => {
      if(this.j===j){this.notifyDates();this.notifyReminders();}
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
  isReadonly(){return !!this.j.context().readOnly;}
  async open(){
    this.j=this.liveJournal;this.view='shelf';this.calendarFilter='';this.calendarDay='';this.calendarMonth=undefined;this.error='';
    if(!this.root.open)this.root.showModal();
    if(!this.j.db||this.j.identity()!==this.j.owner)await this.j.load();
    this.render();await this.refreshShelf();
  }
  async refreshShelf(){
    this.loadingShelf=true;this.render();
    try{this.books=await listBooks(this.liveJournal.context());}
    catch(e){this.error='书架暂时未能读取：'+e.message;this.books=[];}
    finally{this.loadingShelf=false;this.render();}
  }
  async openBook(book){
    const current=this.liveJournal.context();this.activeBook=book;
    const same=current.chatId===book.chatId&&(book.kind==='group'?String(current.groupId)===String(book.groupId):current.characters?.[current.characterId]?.avatar===book.avatar);
    if(same){this.j=this.liveJournal;if(this.j.identity()!==this.j.owner)await this.j.load();await this.j.refresh();}
    else {const context=await readBook(current,book);this.j=new Journal(()=>context);await this.j.load();}
    this.view='memories';this.query='';this.calendarMonth=undefined;this.calendarFilter='';this.calendarDay='';this.selection.selected.clear();this.render();
  }
  async openCurrent(){const j=this.liveJournal;if(!j.db||j.identity()!==j.owner)await j.load();if(!j.context().chatId)throw Error('请先选择一本存档');await j.refresh();this.j=j;this.activeBook=null;this.view='memories';this.render();}
  async activateBook(){await openBookChat(this.liveJournal.context(),this.activeBook);await this.liveJournal.load();await this.openCurrent();}
  notifyReminders(){if(!this.j.db||this.isReadonly())return;for(const item of reminderItems(this.j)){const key=this.j.owner+':'+item.key;if(this.notices.has(key))continue;this.notices.add(key);globalThis.toastr?.info(item.text,'往事手账',{timeOut:7000,onclick:()=>this.run(async()=>{if(!this.root.open)this.root.showModal();this.view=item.view;this.render();})});}}
  selectSources(p){this.selection.picker(p);}
  field(parent, label, value, type = "text") {
    const l = E("label", label),
      i = E(type === "textarea" ? "textarea" : "input");
    if (type !== "textarea") i.type = type;
    if (type === "checkbox") {i.checked=!!value;l.className="sj-check-row";i.setAttribute("role","switch");}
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
  render(){
    this.observer?.disconnect();
    if(this.renderBook!==this.j.db?.bookId||this.renderEpoch!==this.j.epoch){this.drafts.clear();this.openEditors.clear();this.renderBook=this.j.db?.bookId;this.renderEpoch=this.j.epoch;}
    const db=this.j.db;if(!db)return;const r=this.root;r.dataset.view=this.view;r.replaceChildren();
    const head=E('header');
    const heading=E('div');heading.append(E('small',this.view==='shelf'?'故事都在这里':this.activeBook?.characterName??this.j.context().name2??'剧情存档'),E('h1',this.view==='shelf'?'我的书架':this.activeBook?.title??this.j.context().chatId??'往事手账'));head.append(heading);
    if(this.view!=='shelf')this.button(head,'返回书架',async()=>{this.j=this.liveJournal;this.view='shelf';await this.refreshShelf();});
    this.button(head,'合上手账',()=>r.close());r.append(head);
    if(this.view!=='shelf'){
      const nav=E('nav');for(const [view,label]of [['memories','记忆'],['handbook','手账'],['tasks','整理'],['settings','设置']]){const b=this.button(nav,label,()=>{this.view=view;});b.classList.toggle('sj-active',view===this.view);if(this.isReadonly()&&['tasks','settings'].includes(view))b.disabled=true;}r.append(nav);
    }
    if(this.error){const a=E('aside',this.error,'sj-error');this.button(a,'关闭',()=>{this.error='';});r.append(a);}
    if(this.isReadonly()){const hint=E('aside','正在翻阅存档，原聊天保持不变。','sj-readonly');this.button(hint,'打开聊天以整理',()=>this.activateBook());r.append(hint);}
    const main=E('main');r.append(main);
    if(this.view==='shelf')this.shelf(main);else this[this.view](main);
    r.append(E('footer',this.view==='shelf'?this.books.length+' 本存档':this.isReadonly()?'存档阅读 · 来源可追溯':this.j.saved?'已保存并核验':'来源保持完整 · 保存状态见诊断'));
    this.viewport.update();this.selection.paint();
  }
  shelf(p){
    const bar=E('div',undefined,'sj-shelf-bar');const query=this.field(bar,'查找存档',this.shelfQuery??'');query.onchange=()=>{this.shelfQuery=query.value;this.render();};this.button(bar,'刷新书架',()=>this.refreshShelf());p.append(bar);
    if(this.loadingShelf)p.append(E('p','正在读取存档…','sj-empty'));
    const list=E('div',undefined,'sj-shelf');p.append(list);
    for(const book of this.books.filter(b=>[b.title,b.characterName].join(' ').includes(this.shelfQuery??''))){const card=E('button',undefined,'sj-book-card');card.type='button';card.setAttribute('aria-label','翻开 '+book.title);const cover=E('div',undefined,'sj-cover');if(book.avatar){const img=E('img');img.src='/characters/'+encodeURIComponent(book.avatar);img.alt='';img.loading='lazy';img.onerror=()=>img.remove();cover.append(img);}cover.append(E('span',book.characterName||'剧情存档'));card.append(cover,E('strong',book.title),E('small',book.kind==='group'?'群组存档':book.characterName??'聊天存档'));card.onclick=()=>this.run(()=>this.openBook(book));list.append(card);}
    if(!this.loadingShelf&&!this.books.length)p.append(E('p','暂未找到存档。已有聊天仍可从下方进入；也可以刷新重试。','sj-empty'));
    if(this.liveJournal.context().chatId)this.button(p,'进入当前存档',()=>this.openCurrent());
  }
  rows(p,rows){
    let index=0;const render=()=>{for(const item of rows.slice(index,index+60)){if(item.kind==='record')this.record(p,item.value);else this.archiveCard(p,item.value);}index+=60;};render();
    if(index>=rows.length)return;const sentinel=E('div','继续向前翻阅…','sj-loading');p.append(sentinel);
    if(globalThis.IntersectionObserver){this.observer=new IntersectionObserver(entries=>{if(!entries.some(e=>e.isIntersecting))return;sentinel.remove();render();if(index<rows.length)p.append(sentinel);else this.observer.disconnect();},{root:this.root.querySelector('main'),rootMargin:'400px'});this.observer.observe(sentinel);}
    else this.button(sentinel,'继续翻阅',()=>{sentinel.remove();render();if(index<rows.length)p.append(sentinel);});
  }
  memories(p){
    const rows=memoryRows(this.j.db);p.append(E('h2','最近的故事'));
    if(rows.length)this.rows(p,rows);else{p.append(E('p','这本存档还没有整理过记忆，可在「手账」按日期重温原文。','sj-empty'));if(!this.isReadonly())this.button(p,'开始整理',()=>{this.view='tasks';});}
  }
  handbook(p){
    const db=this.j.db;calendar(this,p);
    const reading=E('section',undefined,'sj-day-memories');p.append(reading);
    if(this.calendarFilter){reading.append(E('h2',this.calendarDay||(this.calendarFilter==='unknown'?'日期待确认':this.calendarFilter)));
      const rows=db.records.filter(r=>r.valid&&calendarMatch(this,r)).sort((a,b)=>b.index-a.index);for(const rec of rows)this.record(reading,rec);
      for(const source of sourceDates(db,this.j.src).filter(s=>calendarMatch(this,s)&&!rows.some(r=>r.sourceId===s.id))){const c=E('article',undefined,'sj-entry');c.append(E('small',(source.date.value||'日期待确认')+' · 第 '+source.index+' 楼'),E('p',source.raw.replace(/<[^>]+>/g,' ').slice(0,180),'sj-narrative'));this.button(c,'阅读原文',()=>this.source(c,{sourceId:source.id,hash:source.hash,index:source.index}));reading.append(c);}
    }
    const search=E('section');search.append(E('h2','搜索记忆'));const input=this.field(search,'人物、地点、物品或经历',this.query);this.button(search,'搜索',()=>{this.query=input.value;this.render();});p.append(search);
    if(this.query){const found=E('div');p.append(found);const result=searchMemories(db,this.query);found.append(E('small',result.length+' 条相关记忆'));this.rows(found,result);}
    const dates=E('section');dates.id='sj-important-dates';dates.append(E('h2','重要日期'));p.append(dates);
    const now=M.currentStoryDate(db,this.j.src);const countdowns=countdownDates(db,now);
    for(const a of countdowns.slice(0,12)){const item=E('article',undefined,'sj-date-row');item.append(E('strong',a.name),E('span',a.label??(a.daysLeft===null?'剧情日期待确认':a.daysLeft===0?'就在今天':a.daysLeft>0?'离'+a.name+'还有'+a.daysLeft+'天':'已经过去'+Math.abs(a.daysLeft)+'天')));dates.append(item);}
    this.anniversary(dates);
    const profiles=growthProfiles(db,this.j.src,this.j.context());if(profiles.length){const growth=E('details');growth.append(E('summary','人物与成长'));for(const profile of profiles){growth.append(E('p',profile.name+' · '+(profile.currentAge===null?'年龄待确认':profile.currentAge+' 岁')));for(const change of profile.changes??[])growth.append(E('small',typeof change==='string'?change:change.text??change.label??''));}p.append(growth);}
    if(!this.isReadonly()){const candidates=importantCandidates(db);if(candidates.length){const d=E('details');d.append(E('summary',candidates.length+' 条重要日期线索待确认'));for(const candidate of candidates){d.append(E('p',candidate.date.value+' · '+candidate.text));this.button(d,'收录这条日期',()=>this.seedImportant(candidate));}p.append(d);}}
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
          this.limit += 80;
        });
      if (!rows.length)
        p.append(E("p", "暂无未归档摘要，可到「整理」提取或生成。"));
    } else {
      p.append(E("h2", this.calendarDay || (this.calendarFilter==="unknown"?"日期待确认":this.calendarFilter)));
      const rows = db.records
        .filter((r) => r.valid && calendarMatch(this, r))
        .sort((a, b) => a.index - b.index);
      for (const r of rows.slice(0, this.limit)) this.record(p, r);
      if (rows.length > this.limit)
        this.button(p, "继续翻阅", () => {
          this.limit += 80;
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
    this.view = "handbook";
    this.render();
  }
  archiveCard(p, period) {
    const a = typeof period==="object"?period:this.j.db.archives.find((x) => x.period === period);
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
    card.prepend(E("h3",a.period));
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
    if(this.isReadonly())return;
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
    if(!this.isReadonly()&&!r.imported)this.selection.attach(c,r.sourceId);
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
    if(!this.isReadonly()){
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
    }
    if(this.isReadonly())this.button(c,"原文来源",()=>this.source(c,r));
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
      if(this.isReadonly()){c.append(d);continue;}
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
    const narrative=c.querySelector(".sj-narrative");if(narrative){narrative.tabIndex=0;narrative.setAttribute("role","button");narrative.title="阅读对应原文";narrative.onclick=()=>this.run(()=>this.source(c,r));narrative.onkeydown=e=>{if(e.key==="Enter")this.run(()=>this.source(c,r));};}
    p.append(c);
  }
  async source(p, r) {
    p.querySelector("[data-source-reader]")?.remove();
    const source = await this.j.readSource(r);
    if (!source) {
      p.append(E("p", "原文不可用：导入历史或来源已删除。"));
      return;
    }
    const d = E("details");
    d.open = true;d.dataset.sourceReader="1";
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
    if(!this.isReadonly())this.button(d, "跳转正文", async () => {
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
    if (source.owned&&!this.isReadonly())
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
  tasks(p){taskView(this,p);}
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
    if(this.isReadonly())return;
    this.button(p, "新增重要日期", () => editor());
    if (this.anniversarySeed) editor(null, this.anniversarySeed);
    for (const a of db.anniversaries) {
      const d = E("article");
      d.append(E("small",a.name+" · "+a.date));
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
      E(
        "p",
        "导出不包括淘汰正文、密钥和任务缓存。待摘要可到「整理」补齐，导出不会自动调用 API。导入以往期历史追加，不覆盖当前记录。",
      ),
    );
    this.button(p, "导出当前有效手账", () =>
      this.download("story-journal.json", M.exportBook(this.j.db)),
    );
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
