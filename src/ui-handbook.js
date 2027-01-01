import { renderAliasMergeBar } from "./ui-v32-closures.js";
import * as M from "./model.js";
import { freezePrequelRecord } from "./prequel.js";
import { journalPresence } from "./group-presence.js";
import { aggregateEntityStatus, aggregateEntityTimeline } from "./entity-status.js";
import { formatDateLabel, validDate } from "./time.js";
import { cleanPreviewSnippet } from "./new-date.js";
import { searchMemoriesStructured, timelineItems } from "./reading.js";
import { captureAnchor, restoreAnchor } from "./reading-nav.js";
import {
  growthProfiles,
  saveGrowthCorrection,
  extractCardImportantDates,
} from "./growth.js";
import { countdownDates, importantCandidates } from "./important-dates.js";
import { calendar, calendarMatch } from "./calendar.js";
import { E, disclosure } from "./ui-dom.js";
import {
  renderMemoryRows,
  renderRecordCard,
  renderReadingWindow,
  renderSourceReader,
  bindNarrativeToggle,
} from "./ui-memories.js";

const handbookSearchAnchors = new WeakMap();

export function renderHandbook(ui, parent) {
  const db = ui.j.db;
  const profiles = growthProfiles(db, ui.j.src, ui.j.context());
  ui.growthProfiles = profiles;

  // 1. 日历（含无摘要正文与仅年份浏览）
  calendar(ui, parent, profiles);

  if (ui.calendarFilter) {
    const reading = E("section", undefined, "sj-day-memories");
    const heading =
      ui.calendarDay ||
      (ui.calendarFilter === "undated"
        ? "日期待确认"
        : formatDateLabel(ui.calendarFilter));
    const head = E("div", undefined, "sj-section-head");
    head.append(E("h2", heading));
    reading.append(head);

    // timelineItems and calendarIndex share eligibility, turn deduplication and
    // undated-user filtering. Never apply a second, divergent visibility rule.
    const matchedItems = timelineItems(db, ui.j.src, "asc")
      .filter((row) => calendarMatch(ui, row.value));
    renderReadingWindow(ui, reading, matchedItems, "day:" + ui.calendarFilter, (reading, item) => {
      if (item.kind === "record") {
        renderRecordCard(ui, reading, item.value);
        return;
      }
      const source = item.value;
      const card = E("article", undefined, "sj-entry sj-entry-card");
      card.dataset.sourceId = source.id;
      card.dataset.entryId = "source:" + source.id;
      const preview = cleanPreviewSnippet(source.raw);
      const full = cleanPreviewSnippet(source.raw, Number.MAX_SAFE_INTEGER);
      const narrative = E("p", preview || "（暂无纯文本片段）", "sj-narrative");
      card.append(
        E(
          "small",
          `${formatDateLabel(source.date)} · 第 ${source.index} 楼 · 原始正文`,
          "sj-entry-meta",
        ),
        narrative,
      );
      bindNarrativeToggle(ui, card, narrative, `source:${source.id}:${source.hash}`, {
        preview: preview || "（暂无纯文本片段）",
        full: full || "（暂无纯文本片段）",
      });
      ui.button(card, "阅读原文", () =>
        renderSourceReader(ui, card, {
          sourceId: source.id,
          hash: source.hash,
          index: source.index,
        }),
      );
      reading.append(card);
    });

    if (!matchedItems.length) {
      reading.append(E("p", "暂无剧情记录", "sj-empty"));
    }
    parent.append(reading);
  }

  // 2. 搜索（直接返回带日期与来源入口的记忆，不再设独立回看页）
  const searchBox = E("section");
  searchBox.append(E("h2", "搜索记忆"));
  const searchRow = E("div", undefined, "sj-shelf-bar");
  const input = ui.field(searchRow, "关键词", ui.query);
  input.placeholder = "人物、地点、物品、日期或经历";
  const filter = ui.searchKind ?? "all";
  const search = kind => {
    ui.query = input.value.trim();
    ui.searchKind = kind;
    ui.searchOffset = 0;
    ui.render();
  };
  ui.button(searchRow, "搜索", () => search(filter));
  if (ui.query || filter !== "all") ui.button(searchRow, "清空", () => {
    input.value = "";
    search("all");
  });
  const chips = E("div", undefined, "sj-chip-bar");
  chips.style.gap = "4px";
  for (const [kind,label] of [["all","全部"],["fact","事实"],["pending","待跟进"]]) {
    const button = ui.button(chips,label,() => search(kind));
    button?.classList.add("sj-chip");
    button?.setAttribute("aria-pressed",String(kind === filter));
  }
  const health = E("div");
  ui.button(chips,"体检",async () => {
    const {issues,unchecked} = await ui.j.inspectHealth();
    const labels = {
      BROKEN_ARCHIVE_SOURCE:"归档来源失效", ORPHAN_TOMBSTONE:"孤立退役标记",
      DUPLICATE_COMPOSITE_KEY:"重复记忆", STALE_ENTITY_REGISTRY:"实体索引失效",
      OUT_OF_RANGE_DIRTY_FLOOR:"楼层越界", MISSING_PREQUEL_REF:"前传缺失",
      SUMMARY_QUALITY:"摘要待核对", STATE_CONFLICT:"状态冲突", STORAGE_EVICTION_RISK:"存储风险",
    };
    const counts = new Map();
    for (const issue of issues) {
      const delta = issue.code === "SUMMARY_QUALITY" ? (issue.flaggedCount ?? 1)
        : issue.code === "STATE_CONFLICT" || issue.code === "STORAGE_EVICTION_RISK" ? (issue.count ?? 1) : 1;
      counts.set(issue.code, (counts.get(issue.code) ?? 0) + delta);
    }
    const summary = [...counts].map(([code, n]) => (labels[code] ?? code) + " " + n);
    if (unchecked) summary.push("前传未核验");
    health.textContent = summary.join(" · ") || "未发现异常";
  });
  searchBox.append(searchRow,chips,health);
  if (ui.query || filter !== "all") {
    const context = ui.j.context();
    const groupId = context.groupId ?? db.settings?.groupId;
    const group = groupId != null && groupId !== "";
    const opts = {query:ui.query,factFilter:filter,direction:"asc",offset:ui.searchOffset ?? 0,limit:50};
    const ctx = {isGroupChat:group,activeSpeaker:context.activeSpeaker ?? db.activeSpeaker ?? db.settings?.activeSpeaker ?? (group ? null : context.name2)};
    let page = searchMemoriesStructured(db,opts,ctx);
    if (opts.offset && !page.items.length) {
      ui.searchOffset = opts.offset = 0;
      page = searchMemoriesStructured(db,opts,ctx);
    }
    const {items:result,total} = page;
    const searchKey = JSON.stringify(["search",ui.query,filter,opts.offset]);
    chips.append(E("small",total+" 条"));
    const move = delta => { ui.searchOffset = opts.offset+delta; ui.render(); };
    if (opts.offset) ui.button(searchBox,"上一页",() => move(-50));
    if (opts.offset+50 < total) ui.button(searchBox,"下一页",() => move(50));
    if (result.length) {
      const found = E("div");
      renderMemoryRows(ui, found, result, searchKey);
      searchBox.append(found);
      const main = ui.root?.querySelector?.("main");
      if (main && ui.observers) {
        let map = handbookSearchAnchors.get(ui);
        if (!map) handbookSearchAnchors.set(ui, (map = new Map()));
        const aKey = JSON.stringify([db.bookId, db.activeBranchId, searchKey]);
        const prevAnchor = map.get(aKey);
        ui.observers.push({
          disconnect() {
            if (!main.clientHeight || !main.getBoundingClientRect) return;
            const cards = found.querySelectorAll?.(".sj-entry-card");
            if (!cards?.length) return;
            const anchor = captureAnchor(main, cards);
            if (anchor?.entryId) map.set(aKey, anchor);
          },
        });
        if (prevAnchor) {
          queueMicrotask(() => {
            if (!found.isConnected || !main.clientHeight || !main.getBoundingClientRect) return;
            const cards = Array.from(found.querySelectorAll?.(".sj-entry-card") ?? []);
            if (!cards.length) return;
            restoreAnchor(main, prevAnchor, {
              findCard: (eid) => cards.find((c) => c?.dataset?.entryId === eid) ?? null,
              neighborCards: cards,
            });
          });
        }
      }
    }
  }
  parent.append(searchBox);
  renderEntityStatus(ui, searchBox);

  // 3. 重要日期（含倒计时、增删改与线索确认）
  const datesBox = E("section");
  datesBox.id = "sj-important-dates";
  datesBox.append(E("h2", "重要日期"));

  const now = M.currentStoryDate(db, ui.j.src);
  if (now) {
    datesBox.append(E("small", `按当前剧情日期 ${formatDateLabel(now)} 计算`));
  }
  const cardDates = extractCardImportantDates(ui.j.context(), profiles);
  const countdowns = countdownDates(db, now, { profiles, cardDates });
  if (countdowns.length) {
    for (const item of countdowns.slice(0, 16)) {
      const row = E("article", undefined, "sj-date-row");
      const left = E("div");
      const detail = [
        item.date ? formatDateLabel(item.date) : "",
        item.source ? item.source : "",
      ]
        .filter(Boolean)
        .join(" · ");
      left.append(
        E("strong", item.name),
        detail ? E("small", " " + detail) : "",
      );
      row.append(left, E("span", item.label));
      datesBox.append(row);
    }
  } else {
    datesBox.append(E("p", "暂无重要日期", "sj-help"));
  }
  renderImportantDateManager(ui, datesBox);

  if (!ui.isReadonly()) {
    const candidates = importantCandidates(db);
    if (candidates.length) {
      const candBox = disclosure(
        datesBox,
        `${candidates.length} 条重要日期线索待确认`,
      );
      for (const candidate of candidates) {
        const item = E("article", undefined, "sj-entry");
        item.append(
          E("small", formatDateLabel(candidate.date)),
          E("p", candidate.text),
        );
        const row = E("div", undefined, "sj-inline-row");
        ui.button(row, "收录这条日期", () => ui.seedImportant(candidate));
        ui.button(row, "暂不提示", () =>
          ui.j.change((d) => {
            d.settings.dismissedDates ??= [];
            if (!d.settings.dismissedDates.includes(candidate.id))
              d.settings.dismissedDates.push(candidate.id);
          }, "忽略重要日期线索"),
        );
        item.append(row);
        candBox.append(item);
      }
    }
  }
  parent.append(datesBox);

  // 4. 人物与成长（聚焦“过了多久”与“角色现在几岁”，精简卡片不展示关系摘录）
  const growthSection = disclosure(
    parent,
    profiles.length ? `人物与成长（${profiles.length}）` : "人物与成长",
  );
  if (profiles.length) {
    for (const profile of profiles) {
      const card = E("article", undefined, "sj-date-row sj-growth-row");
      const info = E("div");
      const ageText =
        profile.currentAge === null ? "年龄待确认" : `${profile.currentAge} 岁`;
      const parts = [ageText];
      if (profile.birthday) parts.push(`生日 ${profile.birthday}`);
      if (profile.elapsedLabel) parts.push(profile.elapsedLabel);
      info.append(
        E("strong", profile.name),
        E("small", " · " + parts.join(" · ")),
      );
      if (profile.basis) info.append(E("small", profile.basis, "sj-help"));
      card.append(info);
      if (!ui.isReadonly()) {
        ui.button(card, "校正", () => renderGrowthCorrector(ui, growthSection, profile));
      }
      growthSection.append(card);
    }
  } else {
    growthSection.append(E("p", "暂无人物记录", "sj-help"));
  }
  if (db.entityRegistry && !ui.isReadonly()) renderAliasMergeBar(ui, growthSection);
}

export function renderEntityStatus(ui, parent) {
  const j = ui.j;
  function scope() {
    const c = j.context();
    return [j.owner, j.epoch, c.chatId, c.groupId, M.activeBranchId(j.db), c.chat?.length ?? j.src?.length ?? 0];
  }
  let stamp = scope();
  if (stamp.some((v,i) => v !== ui.inspectScope?.[i])) ui.inspectFloor = null;
  ui.inspectScope = stamp;
  let max = Math.max(0, stamp.at(-1) - 1);
  const bar = E("div", null, "sj-floor-bar");
  const label = E("span"), range = E("input");
  Object.assign(range, { type: "range", min: "0", max: String(max) });
  range.setAttribute("aria-label", "回看楼层");
  const minus = E("button", "-"), plus = E("button", "+"), latest = E("button", "回最新");
  minus.type = plus.type = latest.type = "button";
  bar.append(label, range, minus, plus, latest);
  let frame = null;
  function sync() {
    const x = ui.inspectFloor;
    label.textContent = x == null ? "最新 #" + max : "回看 #" + x + "/#" + max;
    range.value = String(x ?? max);
    minus.disabled = (x ?? max) <= 0;
    plus.disabled = (x ?? max) >= max;
    latest.disabled = x == null;
  }
  function inspect(x) {
    if (frame != null) cancelAnimationFrame(frame);
    frame = null;
    if (ui.inspectScope !== stamp) return;
    ui.inspectFloor = x;
    sync();
    show(ui.entityTab ?? "people");
  }
  minus.onclick = () => inspect(Math.max(0, (ui.inspectFloor ?? max) - 1));
  plus.onclick = () => inspect(Math.min(max, (ui.inspectFloor ?? max) + 1));
  latest.onclick = () => inspect(null);
  range.oninput = () => {
    if (frame == null) frame = requestAnimationFrame(() => {
      frame = null;
      inspect(Number(range.value));
    });
  };
  sync();
  const panel = disclosure(parent, "实体近况", false, "sj-entities", "entities");
  const tabs = E("div", undefined, "sj-entity-tabs");
  const list = E("div", undefined, "sj-entity-list");
  panel.append(bar, tabs, list);
  const categories = [["people", "人物"], ["locations", "地点"], ["items", "物品"]];
  function chip(node, source) {
    if (!source) return;
    const parts = ["前传", source.title, source.floor == null ? null : "第 " + source.floor + " 楼"];
    node.append(E("span", parts.filter(Boolean).join(" · "), "sj-prequel-chip"));
  }
  function show(key) {
    if (ui.inspectScope !== stamp) return;
    const now = scope();
    if (stamp.some((v,i) => v !== now[i])) {
      ui.inspectScope = stamp = now;
      ui.inspectFloor = null;
      max = Math.max(0, now.at(-1) - 1);
      range.max = String(max);
      sync();
    }
    ui.entityTab = key;
    const { db } = ui.j;
    const options = { ...journalPresence(j), branchId: M.activeBranchId(db) };
    const past = (db.prequelRecords ?? []).map(r => freezePrequelRecord(r));
    const atFloor = ui.inspectFloor;
    // Timeline limits the snapshot only. Bound the ordinary cards as well.
    const tables = atFloor == null ? aggregateEntityStatus(db.records, past, options)
      : aggregateEntityTimeline(db.records.filter(r => {
          const floor = r?.floorEnd ?? r?.index ?? r?.floor ?? r?.floorStart ?? r?.recordedAtFloor;
          return Number.isInteger(floor) && floor >= 0 && floor <= atFloor &&
            (r.branchId ?? options.branchId) === options.branchId;
        }), past, { ...options, atFloor });
    if (key === "people" && tables.snapshot) {
      const people = new Map(tables.people.map(row => [row.name, row]));
      for (const state of tables.snapshot) {
        const row = people.get(state.entityId);
        if (!row) continue;
        if (state.predicate === "location") row.lastLocation = state.value;
        if (state.predicate === "items" && Array.isArray(state.value)) row.relatedItems = state.value;
      }
    }
    for (const button of tabs.children)
      button.setAttribute("aria-pressed", String(button.dataset.key === key));
    list.replaceChildren();
    for (const row of tables[key]) {
      const card = E("div", undefined, "sj-entity-row");
      card.append(E("strong", row.name));
      chip(card, row.prequel);
      const detail = [row.lastFloor == null ? null : "第 " + row.lastFloor + " 楼",
        row.lastDate, row.lastLocation, ...row.relatedItems].filter(Boolean);
      if (detail.length) card.append(E("small", detail.join(" · ")));
      for (const entry of row.pendingFollowUps) {
        card.append(E("small", entry.text ? "待跟进 · " + entry.text : "待跟进"));
        chip(card, entry.prequel);
      }
      list.append(card);
    }
  }
  for (const [key, title] of categories) {
    const button = E("button", title);
    button.type = "button";
    button.dataset.key = key;
    button.onclick = () => show(key);
    tabs.append(button);
  }
  panel.ontoggle = () => {
    if (panel.open) show(ui.entityTab ?? "people");
    else list.replaceChildren();
  };
}

function renderImportantDateManager(ui, parent) {
  if (ui.isReadonly()) return;
  const db = ui.j.db;

  const openEditor = (existing, seed = {}) => {
    parent.querySelector(".sj-important-editor")?.remove();
    const form = E("section", undefined, "sj-important-editor");
    form.dataset.recordId = existing?.id ?? "important-date";
    const name = ui.field(form, "名称", existing?.name ?? seed.name ?? "");
    const date = ui.field(
      form,
      "日期（必填）",
      existing?.date ?? seed.date ?? "",
    );
    date.placeholder = "YYYY / YYYY-MM / YYYY-MM-DD";
    const repeat = ui.select(form, "重复方式", existing?.repeat ?? "year", [
      ["year", "每年重复"],
      ["once", "仅一次"],
    ]);
    const events = ui.select(
      form,
      "关联事件（可选）",
      existing?.eventId ?? seed.eventId ?? "",
      [
        ["", "不指定"],
        ...(db.events ?? []).filter((x) => x.valid).map((x) => [x.id, x.title]),
      ],
    );
    const row = E("div", undefined, "sj-inline-row");
    ui.button(row, "保存重要日期", () =>
      ui.j.change(() => {
        const cleanName = name.value.trim();
        const cleanDate = date.value.trim();
        if (!cleanName || !validDate(cleanDate))
          throw Error("请填写名称和有效日期（如 2030-04-01）");
        const event = db.events.find((e) => e.id === events.value);
        const item = {
          id: existing?.id ?? M.uid(),
          name: cleanName,
          date: cleanDate,
          precision: M.dateInfo(cleanDate).precision,
          repeat: repeat.value,
          eventId: events.value,
          sources: [
            ...new Set([
              ...(existing?.sources ?? seed.sources ?? []),
              ...(event?.sources ?? []),
            ]),
          ],
          valid: true,
        };
        if (existing) Object.assign(existing, item);
        else db.anniversaries.push(item);
        ui.anniversarySeed = null;
      }, "保存重要日期"),
    );
    ui.button(row, "取消", () => {
      ui.anniversarySeed = null;
      form.remove();
    });
    form.append(row);
    parent.prepend(form);
    form.scrollIntoView?.({ block: "nearest" });
  };

  ui.button(parent, "新增重要日期", () => openEditor());
  if (ui.anniversarySeed) openEditor(null, ui.anniversarySeed);

  if (db.anniversaries?.length) {
    const manage = disclosure(parent, `管理已记录日期（${db.anniversaries.length}）`);
    for (const item of db.anniversaries) {
      const row = E("div", undefined, "sj-date-row");
      row.append(
        E(
          "span",
          `${item.name} · ${formatDateLabel(item.date)}${item.repeat === "once" ? " · 仅一次" : " · 每年"}`,
        ),
      );
      const btns = E("div", undefined, "sj-inline-row");
      ui.button(btns, "编辑", () => openEditor(item));
      ui.button(btns, "删除", () =>
        ui.j.change(() => {
          db.anniversaries = db.anniversaries.filter((x) => x.id !== item.id);
        }, "删除重要日期"),
      );
      row.append(btns);
      manage.append(row);
    }
  }
}

function renderGrowthCorrector(ui, parent, profile) {
  parent.querySelector(".sj-growth-editor")?.remove();
  const form = E("section", undefined, "sj-growth-editor");
  form.dataset.recordId = "growth:" + profile.name;
  form.append(E("h3", `校正 ${profile.name} 的年龄与生日`));
  const birthday = ui.field(
    form,
    "生日",
    profile.birthday ?? "",
  );
  birthday.placeholder = "YYYY-MM-DD 或 MM-DD";
  const anchorAge = ui.field(
    form,
    "已知年龄（岁）",
    profile.currentAge ?? profile.initialAge ?? "",
    "number",
  );
  const anchorDate = ui.field(
    form,
    "年龄对应日期",
    M.currentStoryDate(ui.j.db, ui.j.src),
  );
  const row = E("div", undefined, "sj-inline-row");
  anchorDate.placeholder = "YYYY-MM-DD（可选）";
  ui.button(row, "保存校正", () =>
    ui.j.change((db) => {
      saveGrowthCorrection(db, profile.name, {
        birthday: birthday.value.trim(),
        anchorAge: anchorAge.value.trim() === "" ? null : Number(anchorAge.value),
        anchorDate: anchorDate.value.trim(),
      });
    }, "校正人物成长"),
  );
  ui.button(row, "取消", () => form.remove());
  form.append(row);
  parent.append(form);
}
