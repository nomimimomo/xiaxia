import * as M from "./model.js";
import { formatDateLabel } from "./time.js";
import { E } from "./ui-dom.js";

export async function renderSourceReader(ui, parent, input) {
  const main = parent.closest?.("main");
  const restore = main?.scrollTop;
  parent.querySelector("[data-source-reader]")?.remove();
  const entries = Array.isArray(input) ? input : [{value:input}];
  const {db, epoch} = ui.j;
  const branch = db.activeBranchId;
  let serial = 0;
  const show = async (index) => {
    const ticket = ++serial;
    parent.querySelector("[data-source-reader]")?.remove();
    const entry = entries[index];
    const r = entry?.value;
    const d = E("details", undefined, "sj-source-reader");
    d.open = true;
    d.dataset.sourceReader = "1";
    const floors = r?.floorRange?.[0] !== r?.floorRange?.[1] ? r.floorRange.join("–") : r?.index;
    const progress = entries.length ? (index + 1) + " / " + entries.length : "无关联原文";
    d.append(E("summary", progress + (floors != null ? " · 第 " + floors + " 楼" : "") +
      (entry?.ref?.revision != null ? " · 修订 " + entry.ref.revision : "")));
    const row = E("div", undefined, "sj-inline-row sj-source-nav");
    if (entries.length > 1) {
      ui.button(row, "上一段", () => show(index - 1)).disabled = index === 0;
      ui.button(row, "下一段", () => show(index + 1)).disabled = index === entries.length - 1;
    }
    ui.button(row, "返回卡片", () => {
      serial++;
      d.remove();
      if (main) main.scrollTop = restore;
    });
    const status = E("small", "读取中…", "sj-help");
    d.append(row, status);
    parent.append(d);
    d.scrollIntoView?.({block:"nearest"});
    let source;
    try {
      if (r && !entry.missing) source = await ui.j.readSource(r);
    } catch {
      status.textContent = "原文读取失败，可切换其他段落。";
      return;
    }
    if (ticket !== serial || (ui.j.identity && ui.j.identity() !== ui.j.owner) ||
        parent.querySelector("[data-source-reader]") !== d ||
        ui.j.db !== db || ui.j.epoch !== epoch || db.activeBranchId !== branch) return;
    if (!source) {
      status.textContent = "原文不可用，来源或对应版本已缺失。";
      return;
    }
    status.textContent = source.matches
      ? source.oldSwipe ? "原始 Swipe 版本" : "原始聊天正文"
      : "旧版本不可用，以下为当前楼层内容";
    d.append(E("pre", source.raw));
    if (!ui.isReadonly()) {
      ui.button(row, "跳转正文", async () => {
        await ui.j.refresh();
        const now = ui.j.src.find((x) => x.id === r.sourceId);
        if (!now) throw Error("原楼层已不存在");
        await ui.j.navigate?.(now.index);
        const target = document.querySelector(`#chat .mes[mesid="${now.index}"]`);
        if (!target) throw Error("原楼层尚未渲染，仍可在手账内直接阅读");
        if (!target.getClientRects().length)
          throw Error("原楼层当前处于隐藏状态，可在手账内阅读或主动恢复显示");
        ui.root.close();
        target.scrollIntoView({ block: "center", behavior: "smooth" });
      });
    }
  };
  return show(0);
}

export function renderDraftBox(ui, parent, textOrDraft, accept, onDiscard) {
  const isObj = textOrDraft && typeof textOrDraft === "object";
  const text = isObj ? textOrDraft.text : String(textOrDraft ?? "");
  const structured = isObj ? textOrDraft.structured : null;
  const rawOutput = isObj ? String(textOrDraft.rawOutput ?? "") : "";
  const d = E("section", undefined, "sj-draft");
  d.append(E("h3", "重新摘草稿"));
  if (structured) {
    const parts = [];
    if (structured.time) parts.push(`时间：${structured.time}`);
    if (structured.location) parts.push(`地点：${structured.location}`);
    if (structured.people?.length)
      parts.push(`人物：${structured.people.join("、")}`);
    if (parts.length) d.append(E("small", parts.join(" · "), "sj-structured-meta"));
  }
  d.append(E("p", text, "sj-narrative"));
  if (rawOutput) {
    const rawBox = E("details", undefined, "sj-raw-output");
    rawBox.append(E("summary", "查看模型原始返回"), E("pre", rawOutput));
    d.append(rawBox);
  }
  const row = E("div", undefined, "sj-inline-row");
  const okBtn = ui.button(row, "确认采用替换", accept);
  okBtn.className = "sj-btn-accent";
  ui.button(row, "放弃草稿", () => {
    if (onDiscard) onDiscard();
    else d.remove();
  });
  d.append(row);
  parent.append(d);
}

export function renderEventEditor(ui, parent, r, e) {
  const form = E("section");
  const existing = ui.select(
    form,
    "加入已有事件（合并来源）",
    e?.id ?? "",
    [["", "建立新事件"], ...(ui.j.db.events ?? []).map((x) => [x.id, x.title])],
  );
  const title = ui.field(form, "事件名称", e?.title ?? "");
  const text = ui.field(
    form,
    "事件经过与有意义的细节",
    e?.text ?? r.text,
    "textarea",
  );
  const date = ui.field(
    form,
    "事件实际日期（回忆请填历史日期）",
    e?.date?.value ?? r.date?.value ?? "",
  );
  const level = ui.select(form, "重要性", String(e?.importance ?? 1), [
    ["1", "Ⅰ 日常"],
    ["2", "Ⅱ 普通经历"],
    ["3", "Ⅲ 重要经历"],
    ["4", "Ⅳ 永久记忆"],
  ]);
  const keywords = ui.field(
    form,
    "人物、地点、物品、关键词",
    e?.keywords ?? "",
  );

  const candidates = [
    ...(r.date?.historicalCandidates ?? []),
    ...(r.date?.candidates ?? []),
  ].filter((x) => x?.value);
  if (candidates.length > 1 || r.date?.historicalCandidates?.length) {
    const candidate = ui.select(
      form,
      "核对事件日期",
      "",
      [
        ["", "手动填写"],
        ...candidates.map((x) => [x.value, x.value + (x.basis ? " · " + x.basis : "")]),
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
  for (const rec of (ui.j.db.records ?? []).filter((x) => x.valid && !x.retired && !x.displayOnly)) {
    const check = ui.field(
      list,
      `${formatDateLabel(rec.date)} · 第 ${rec.index} 楼 · ${rec.text.slice(0, 45)}`,
      chosen.has(rec.id),
      "checkbox",
    );
    check.onchange = () =>
      check.checked ? chosen.add(rec.id) : chosen.delete(rec.id);
  }
  form.append(list);

  existing.onchange = () => {
    const old = ui.j.db.events.find((x) => x.id === existing.value);
    if (old) {
      title.value = old.title;
      text.value = old.text;
      date.value = old.date?.value ?? "";
      level.value = String(old.importance);
      old.sources.forEach((id) => chosen.add(id));
    }
  };

  const row = E("div", undefined, "sj-inline-row");
  ui.button(row, "保存事件", () =>
    ui.j.change((db) => {
      if (!title.value.trim() || !chosen.size)
        throw Error("请填写事件名称并至少选择一条剧情来源");
      const old = db.events.find((x) => x.id === existing.value);
      const item = {
        id: old?.id ?? M.uid(),
        title: title.value.trim(),
        text: text.value.trim(),
        date: M.dateInfo(date.value.trim()),
        importance: +level.value,
        sources: [...chosen],
        keywords: keywords.value.trim(),
        protected: +level.value === 4,
        valid: true,
      };
      if (old) Object.assign(old, item);
      else db.events.push(item);
    }, "事件关联"),
  );
  ui.button(row, "取消", () => form.remove());
  form.append(row);
  parent.append(form);
}

export function renderSplitEvent(ui, parent, event) {
  const form = E("section");
  const title = ui.field(form, "拆分出的事件名称", "");
  const text = ui.field(form, "拆分出的实际经过", "", "textarea");
  const chosen = new Set();
  const retained = ui.field(
    form,
    "保留在原事件中的经过（请核对来源）",
    event.text,
    "textarea",
  );
  for (const id of event.sources ?? []) {
    const r = ui.j.db.records.find((x) => x.id === id);
    if (!r) continue;
    const check = ui.field(
      form,
      `第 ${r.index} 楼 · ${(r.text || "已归档来源").slice(0, 50)}`,
      false,
      "checkbox",
    );
    check.onchange = () => (check.checked ? chosen.add(id) : chosen.delete(id));
  }
  const row = E("div", undefined, "sj-inline-row");
  ui.button(row, "保存拆分", () =>
    ui.j.change((db) => {
      if (
        !title.value.trim() ||
        !text.value.trim() ||
        !retained.value.trim() ||
        !chosen.size ||
        chosen.size === event.sources.length
      )
        throw Error("请填写实际经过，并将部分来源分配给新事件");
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
  ui.button(row, "取消", () => form.remove());
  form.append(row);
  parent.append(form);
}

const expandedEntries = new WeakMap();

// Keep reading state per book without changing persisted memory data. Toggling
// only the existing body avoids a full render, scroll reset or keyboard focus loss.
export function bindNarrativeToggle(ui, card, text, key, content = {}) {
  let expanded = expandedEntries.get(ui.j.db);
  if (!expanded) expandedEntries.set(ui.j.db, (expanded = new Set()));
  text.classList.add("sj-narrative-clamp");
  text.tabIndex = 0;
  text.setAttribute("role", "button");
  const update = () => {
    const open = expanded.has(key);
    card.classList.toggle("is-expanded", open);
    text.setAttribute("aria-expanded", String(open));
    text.title = open ? "点击收起正文" : "点击展开正文";
    if (content.preview !== undefined)
      text.textContent = open ? content.full : content.preview;
  };
  text.onclick = () => {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    update();
  };
  text.onkeydown = (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      text.onclick();
    }
  };
  update();
}

export function formatRecordMeta(r) {
  const dateText = r.date?.value && r.date.value !== "unknown"
    ? formatDateLabel(r.date)
    : r.structured?.time || "日期待确认";
  const floorBadge = r.imported
    ? `往期历史${r.originalIndex != null ? ` · 原第 ${r.originalIndex} 楼` : ""}`
    : r.isOpening || r.index === 0
      ? "开场白 · 第 0 楼"
      : Array.isArray(r.floorRange) && r.floorRange[0] !== r.floorRange[1]
        ? `第 ${r.floorRange[0]}–${r.floorRange[1]} 楼（1 回合）`
        : `第 ${r.index} 楼`;
  const metaParts = [dateText, floorBadge];
  if (r.displayOnly) metaParts.push("仅展示");
  if (!r.valid) metaParts.push("来源失效");
  if (r.date?.conflict || r.date?.anchorInvalid) metaParts.push("日期依据待核对");

  if (r.structured && !r.retired) {
    const structParts = [];
    if (
      r.structured.time &&
      r.structured.time !== dateText &&
      !dateText.includes(r.structured.time)
    ) {
      const time = String(r.structured.time).trim();
      const clock = time.startsWith(dateText) ? time.slice(dateText.length).replace(/^[ T]+/, "") : time;
      if (clock) structParts.push("时间：" + clock);
    }
    if (r.structured.location) structParts.push(`地点：${r.structured.location}`);
    if (r.structured.people?.length)
      structParts.push(`人物：${r.structured.people.join("、")}`);
    if (structParts.length) metaParts.push(...structParts);
  }
  return metaParts.join(" · ");
}
