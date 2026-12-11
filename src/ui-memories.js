import * as M from "./model.js";
import { formatDateLabel } from "./time.js";
import { memoryRows } from "./reading.js";
import { bindLongPress } from "./ui-gestures.js";
import { E, disclosure, inlineConfirmButton } from "./ui-dom.js";

const PAGE_SIZE = 60;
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

export function renderMemoryRows(ui, parent, rows) {
  let index = 0;
  const renderChunk = () => {
    for (const item of rows.slice(index, index + PAGE_SIZE)) {
      if (item.kind === "record") renderRecordCard(ui, parent, item.value);
      else renderArchiveCard(ui, parent, item.value);
    }
    index += PAGE_SIZE;
  };
  renderChunk();
  if (index >= rows.length) return;
  const sentinel = E("div", "继续向下翻阅更早的故事…", "sj-loading");
  parent.append(sentinel);
  if (globalThis.IntersectionObserver) {
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        sentinel.remove();
        renderChunk();
        if (index < rows.length) parent.append(sentinel);
        else observer.disconnect();
      },
      { root: ui.root.querySelector("main"), rootMargin: "360px" },
    );
    ui.observers.push(observer);
    observer.observe(sentinel);
  } else {
    ui.button(sentinel, "继续翻阅", () => {
      sentinel.remove();
      renderChunk();
      if (index < rows.length) parent.append(sentinel);
    });
  }
}

export function renderMemories(ui, parent) {
  const rows = memoryRows(ui.j.db);
  const activeRows = rows.filter((x) => !x.value?.imported);
  const importedRows = rows.filter((x) => !!x.value?.imported);

  const head = E("div", undefined, "sj-section-head");
  head.append(
    E("h2", "最近的故事"),
    E(
      "small",
      activeRows.length
        ? `当前存档 ${activeRows.length} 段记忆，按从近到远排列`
        : importedRows.length
          ? `当前存档暂无新摘要 · 下方含 ${importedRows.length} 段往期历史记忆`
          : "",
    ),
  );
  parent.append(head);
  if (activeRows.length) {
    renderMemoryRows(ui, parent, activeRows);
  } else {
    parent.append(
      E(
        "p",
        "这本存档还没有整理过记忆；可在「手账」按剧情日期翻阅原文，或在「整理」生成摘要。",
        "sj-empty",
      ),
    );
    if (!ui.isReadonly()) {
      const btn = ui.button(parent, "前往整理", () => {
        ui.view = "tasks";
      });
      btn.className = "sj-btn-accent";
    }
  }

  // Dedicated isolated section for imported history memories (#12)
  if (importedRows.length) {
    const groups = new Map();
    for (const item of importedRows) {
      const key = item.value.historyId || "default-history";
      if (!groups.has(key)) {
        groups.set(key, {
          label: item.value.historyLabel || "往期历史记忆",
          items: [],
        });
      }
      groups.get(key).items.push(item);
    }
    const histSection = E("section", undefined, "sj-history-imported");
    histSection.append(
      E("h2", `往期历史记忆（${importedRows.length} 段 · 已隔离，不参与当前聊天待摘要）`),
      E(
        "small",
        "导入的历史档案保留原时间线与楼层编号，与当前聊天待整理队列完全隔离。",
        "sj-help",
      ),
    );
    for (const [gid, group] of groups.entries()) {
      const box = disclosure(
        histSection,
        `${group.label}（${group.items.length} 段）`,
        groups.size === 1 && importedRows.length <= 20,
        "sj-history-group",
        `history:${gid}`,
      );
      renderMemoryRows(ui, box, group.items);
    }
    parent.append(histSection);
  }
}

export function renderEditable(ui, parent, rec) {
  const text = E("div", rec.text, "sj-narrative");
  parent.append(text);
  if (ui.isReadonly()) return text;
  const openEdit = () => {
    ui.openEditors.add(rec.id);
    text.classList.remove("sj-narrative-clamp");
    text.onclick = null;
    text.onkeydown = null;
    text.tabIndex = -1;
    text.setAttribute("role", "group");
    text.setAttribute("aria-expanded", "true");
    text.title = "";
    text.replaceChildren();
    const input = ui.field(text, "叙事正文", rec.text, "textarea");
    const row = E("div", undefined, "sj-inline-row");
    ui.button(row, "保存", async () => {
      if (!input.value.trim()) throw Error("记录不能为空");
      await ui.j.change(() => {
        rec.text = input.value.trim();
        rec.manual = true;
        rec.protected = true;
        rec.revision = (rec.revision ?? 0) + 1;
      }, "人工编辑");
      ui.openEditors.delete(rec.id);
    });
    ui.button(row, "取消", () => {
      ui.openEditors.delete(rec.id);
      ui.render();
    });
    text.append(row);
  };
  ui.button(parent, "编辑记录", openEdit);
  ui.button(parent, rec.protected ? "解除保护" : "保护", () =>
    ui.j.change(() => (rec.protected = !rec.protected), "切换保护状态"),
  );
  if (ui.openEditors.has(rec.id)) openEdit();
  return text;
}

export function renderArchiveCard(ui, parent, periodOrArchive) {
  const a =
    typeof periodOrArchive === "object"
      ? periodOrArchive
      : ui.j.db.archives.find((x) => x.period === periodOrArchive);
  if (!a) return;
  const card = E("article", undefined, "sj-archive");
  card.dataset.recordId = a.id;
  card.dataset.sjRecordId = a.id;
  const label = a.kind === "range"
    ? a.label || (a.rangeStart != null && a.rangeEnd != null ? `第 ${a.rangeStart}–${a.rangeEnd} 楼范围总结` : "范围总结")
    : formatDateLabel(a.period);
  card.append(
    E("h3", label),
    E(
      "small",
      a.valid
        ? a.needsUpdate
          ? "阶段整理 · 有新增剧情可更新"
          : "阶段整理"
        : "关联来源已变化 · 暂不参与上下文",
    ),
  );
  renderEditable(ui, card, a);
  ui.button(card, "查看关联原文", async () => {
    for (const source of a.sources ?? []) {
      const r = ui.j.db.records.find((x) => x.id === source.id);
      if (r) await renderSourceReader(ui, card, r);
    }
  });
  parent.append(card);
}

export function renderRecordCard(ui, parent, r) {
  const card = E("article", undefined, "sj-entry");
  card.dataset.recordId = r.id;
  card.dataset.sjRecordId = r.id;
  if (!ui.isReadonly() && !r.imported) ui.selection.attach(card, r.sourceId);

  const dateText = r.date?.value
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
  if (!r.valid) metaParts.push("来源失效");
  if (r.date?.conflict || r.date?.anchorInvalid) metaParts.push("日期依据待核对");
  card.append(E("small", metaParts.join(" · "), "sj-entry-meta"));

  if (r.structured && !r.retired) {
    const structParts = [];
    if (
      r.structured.time &&
      r.structured.time !== dateText &&
      !dateText.includes(r.structured.time)
    ) {
      structParts.push(`时间：${r.structured.time}`);
    }
    if (r.structured.location) structParts.push(`地点：${r.structured.location}`);
    if (r.structured.people?.length)
      structParts.push(`人物：${r.structured.people.join("、")}`);
    if (structParts.length) metaParts.push(...structParts);
  }
  const meta = card.querySelector(".sj-entry-meta");
  meta.textContent = metaParts.join(" · ");
  meta.title = meta.textContent;

  let narrativeEl = null;
  if (r.retired) {
    card.append(
      E(
        "p",
        "该楼层普通细节已并入阶段总结，仍可沿来源阅读原文。",
        "sj-narrative",
      ),
    );
  } else {
    narrativeEl = renderEditable(ui, card, r);
  }

  if (!ui.isReadonly()) {
    ui.button(card, "校正日期", () => {
      if (card.querySelector(".sj-date-correct")) return;
      const box = E("section", undefined, "sj-date-correct");
      const d = ui.field(
        box,
        "剧情时间（YYYY / YYYY-MM / YYYY-MM-DD，留空为待确认）",
        r.date?.value ?? "",
      );
      const row = E("div", undefined, "sj-inline-row");
      ui.button(row, "采用日期", () =>
        ui.j.change(() => {
          const val = d.value.trim();
          if (val && !/^\d{4}(-\d{2}){0,2}$/.test(val))
            throw Error("日期格式无效，请使用 YYYY、YYYY-MM 或 YYYY-MM-DD");
          const date = M.dateInfo(val);
          if (val && date.value !== val) throw Error("日期不合法");
          r.date = { ...date, manual: true, conflict: false, anchorInvalid: false };
          r.revision++;
        }, "校正剧情日期"),
      );
      ui.button(row, "取消", () => box.remove());
      box.append(row);
      card.append(box);
    });
    ui.button(card, "原文来源", () => renderSourceReader(ui, card, r));
    if (!r.imported) {
      const redraftBtn = ui.button(card, "重新摘", async () => {
        const draft = await ui.j.generateFloorDraft(r.id);
        if (draft) {
          ui.floorDrafts.set(r.id, draft);
          ui.render();
        }
      });
      redraftBtn.disabled = ui.j.busy || ui.j.isPluginDisabled?.();
      const delBtn = inlineConfirmButton(
        ui,
        card,
        "删除摘要",
        "再次点击确认删摘",
        async () => {
          await ui.j.deleteRecord(r.id);
          ui.floorDrafts.delete(r.id);
          card.remove();
        },
        {
          title: "仅移除插件侧已保存摘要并恢复该回合为待整理，绝不触碰酒馆原始聊天楼层",
        },
      );
      delBtn.disabled = ui.j.busy;
    }
    ui.button(card, "关联事件", () => renderEventEditor(ui, card, r));
    ui.button(card, "加入重要日期", () => ui.seedImportant(r));
  } else {
    ui.button(card, "原文来源", () => renderSourceReader(ui, card, r));
  }

  // Persistent re-summarize draft box (survives re-renders cleanly!)
  const pendingDraft = ui.floorDrafts?.get(r.id);
  if (!ui.isReadonly() && pendingDraft) {
    renderDraftBox(
      ui,
      card,
      pendingDraft,
      async () => {
        await ui.j.adoptFloorDraft(pendingDraft);
        ui.floorDrafts.delete(r.id);
      },
      () => {
        ui.floorDrafts.delete(r.id);
        ui.render();
      },
    );
  }

  for (const e of (ui.j.db.events ?? []).filter((x) => x.sources?.includes(r.id))) {
    const d = E("details", undefined, "sj-event-card");
    d.dataset.recordId = e.id;
    d.append(
      E(
        "summary",
        `${e.title} · ${["", "Ⅰ", "Ⅱ", "Ⅲ", "Ⅳ"][e.importance] ?? ""}${e.valid ? "" : " · 已失效"}`,
      ),
    );
    renderEditable(ui, d, e);
    if (!ui.isReadonly()) {
      const eRow = E("div", undefined, "sj-inline-row");
      ui.button(eRow, "修改关联与重要性", () => renderEventEditor(ui, d, r, e));
      ui.button(eRow, "加入重要日期", () => ui.seedImportant(r, e));
      ui.button(eRow, "拆分事件", () => renderSplitEvent(ui, d, e));
      ui.button(eRow, "删除事件", () =>
        ui.j.change((db) => {
          db.events = db.events.filter((x) => x.id !== e.id);
        }, "删除事件"),
      );
      d.append(eRow);
      if (e.importance >= 3) {
        bindLongPress(d, () => ui.run(() => ui.seedImportant(r, e)));
      }
    }
    card.append(d);
  }

  const actions = E("div", undefined, "sj-entry-actions");
  const more = E("details", undefined, "sj-entry-more");
  more.append(E("summary", "更多"));
  for (const button of [...card.children].filter((x) => x.tagName === "BUTTON")) {
    if (["编辑记录", "原文来源", "重新摘", "删除摘要"].includes(button.textContent))
      actions.append(button);
    else more.append(button);
  }
  if (more.children.length > 1) actions.append(more);
  card.append(actions);

  if (narrativeEl && !ui.openEditors.has(r.id)) {
    bindNarrativeToggle(ui, card, narrativeEl, `record:${r.id}`);
  }
  parent.append(card);
}

export async function renderSourceReader(ui, parent, r) {
  parent.querySelector("[data-source-reader]")?.remove();
  const source = await ui.j.readSource(r);
  if (!source) {
    parent.append(E("p", "原文不可用：属于往期导入历史或原楼层已删除。", "sj-help"));
    return;
  }
  const d = E("details", undefined, "sj-source-reader");
  d.open = true;
  d.dataset.sourceReader = "1";
  d.append(
    E(
      "summary",
      source.matches
        ? source.oldSwipe
          ? "原始 Swipe 版本 · 不改变当前选择"
          : "原始聊天正文 · 保持当前隐藏状态"
        : "当前楼层内容已变化，以下并非该条旧记忆的原始版本",
    ),
    E("pre", source.raw),
  );
  const row = E("div", undefined, "sj-inline-row");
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
  if (source.owned && !ui.isReadonly()) {
    ui.button(row, "恢复此楼层显示", async () => {
      await ui.j.restoreSource(source.id);
    });
  }
  if (row.children.length) d.append(row);
  parent.append(d);
  d.scrollIntoView?.({ block: "nearest" });
}

export function renderDraftBox(ui, parent, textOrDraft, accept, onDiscard) {
  const isObj = textOrDraft && typeof textOrDraft === "object";
  const text = isObj ? textOrDraft.text : String(textOrDraft ?? "");
  const structured = isObj ? textOrDraft.structured : null;
  const rawOutput = isObj ? String(textOrDraft.rawOutput ?? "") : "";
  const d = E("section", undefined, "sj-draft");
  d.append(E("h3", "重新摘草稿（确认后替换旧摘要）"));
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
      "已有日期线索（请核对事件实际发生时间）",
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
  for (const rec of (ui.j.db.records ?? []).filter((x) => x.valid && !x.retired)) {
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
