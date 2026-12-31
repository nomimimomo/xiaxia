import { resolveArchiveRecoveryAction } from "./ui-v32-closures.js";
import * as M from "./model.js";
import { formatDateLabel } from "./time.js";
import { attachmentButton, refreshAnnotations } from "./ui-annotations.js";
import { sortTimeline } from "./reading.js";
import { floorScope, blockedArchive } from "./epistemic-partition.js";
import { assertRebuildAllowed, clearArchiveDirtyAfterRebuild } from "./correction.js";
import { applyPromiseResolution, PROMISE_ACTIONS_BY_KIND, getPromiseFactKind } from "./pov-promises.js";
import { resolveEntryToFloor } from "./jump-resolver.js";
import { bindLongPress } from "./ui-gestures.js";
import { E, inlineConfirmButton } from "./ui-dom.js";
import { createSecretsFromMemoryCard, splitSummaryFactDrafts } from "./secrets-tx.js";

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
      await refreshAnnotations(ui.j);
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

// A locked summary can only be rebuilt from surviving, unchanged sources.
// Never carry the blocked narrative or a removed floor into the replacement.
function lockedPreview(db, a) {
  if (!a.sources?.length || a.valid === false || a.displayOnly || !a.id ||
      (a.branchId ?? M.DEFAULT_BRANCH_ID) !== M.activeBranchId(db)) return null;
  const byId = new Map(db.records.map(r => [r.id, r]));
  const scope = a.scopeKey?.replace(/^(month|year):[^:]+:/, "") ?? "public";
  const records = a.sources.map(ref => byId.get(ref.id));
  if (records.some((r, i) => !M.contextEligible(db, r) || blockedArchive(r) ||
      r.revision == null || r.revision !== a.sources[i].revision ||
      floorScope(r).scopeKey !== scope || a.dirtyRecordIds?.includes(r.id))) return null;
  if (scope !== "public" && floorScope(a).scopeKey !== scope) return null;
  const text = sortTimeline(records).map(r => M.stripThinkAndReasoning(r.text)).join("\n");
  return text.trim() ? { text, sources: a.sources.map(({ id, revision }) => ({ id, revision })) } : null;
}

export function renderArchiveCard(ui, parent, periodOrArchive) {
  const a =
    typeof periodOrArchive === "object"
      ? periodOrArchive
      : ui.j.db.archives.find((x) => x.period === periodOrArchive);
  if (!a) return;
  const card = E("article", undefined, "sj-archive sj-entry-card");
  card.dataset.recordId = a.id;
  card.dataset.sjRecordId = a.id;
  const label = a.kind === "range"
    ? a.label || (a.rangeStart != null && a.rangeEnd != null ? `第 ${a.rangeStart}–${a.rangeEnd} 楼范围总结` : "范围总结")
    : formatDateLabel(a.period);
  const head = E("div", undefined, "sj-section-head");
  head.append(E("h3", label));
  const isDirty =
    (Array.isArray(a.dirtyFloors) && a.dirtyFloors.length > 0) ||
    (Array.isArray(a.dirtyRecordIds) && a.dirtyRecordIds.length > 0);
  const isLocked = Boolean(a.manual || a.protected || a.manualLock);
  let compareBox = null;
  const recovery = resolveArchiveRecoveryAction(a);
  if (recovery && !ui.isReadonly()) {
    const j = ui.j, epoch = j.epoch, revision = j.db.revision;
    let preview;
    const run = async confirmed => {
      if (ui.isReadonly() || ui.j !== j || j.epoch !== epoch || j.db.revision !== revision ||
          !j.db.archives.includes(a) || resolveArchiveRecoveryAction(a)?.mode !== recovery.mode ||
          a.imported || (isLocked && !confirmed)) return;
      if (isLocked) {
        if (!preview) throw Error("无可核验来源");
        return j.change(db => {
          assertRebuildAllowed(a, { force: confirmed });
          if (db.archives.find(x => x.id === a.id || x.scopeKey === a.id || x.period === a.id) !== a ||
              JSON.stringify(lockedPreview(db, a)) !== JSON.stringify(preview) ||
              !clearArchiveDirtyAfterRebuild(db, a.id, preview).cleared) throw Error("来源已变化");
          a.errata = [];
        }, "确认重算锁定归档");
      }
      if (!a.period || a.kind === "range") throw Error("无法按年月重算");
      const scopeKey = a.scopeKey || ((a.period.length === 4 ? "year:" : "month:") + a.period + ":public");
      if (a.branchId && a.branchId !== M.activeBranchId(j.db)) throw Error("存档分支已变化");
      if ((!a.scopeKey || a.scopeKey.endsWith(":public")) &&
          (a.scopeKind === "restricted" || a.restricted || a.epistemic?.restricted ||
           a.knownBy?.length || a.epistemic?.knownBy?.length)) throw Error("需核对可见范围");
      return j.archive(a.period, { isGroup: true, scopeKey, saveDraft: true });
    };
    head.className += " sj-closure-row";
    const trigger = ui.button(head, recovery.badge, () => {
      if (!isLocked) return run(false);
      compareBox.hidden = !compareBox.hidden;
    });
    trigger.className = "sj-pill sj-pill--dirty";
    if (isLocked) {
      compareBox = E("div", null, "sj-closure-row");
      compareBox.hidden = true;
      compareBox.dataset.sjLockConfirm = "true";
      preview = lockedPreview(j.db, a);
      const diff = E("span", preview ? "原文 → " + preview.text : "无可核验来源");
      diff.title = diff.textContent;
      compareBox.append(diff);
      ui.button(compareBox, "确认重算", () => compareBox.hidden ? undefined : run(true))
        .disabled = !preview;
    }
  } else if (!recovery && isDirty) {
    const syncBtn = E("button", "需同步", "sj-pill sj-pill--dirty");
    syncBtn.type = "button";
    syncBtn.dataset.sjSyncPeriod = a.period || a.id;
    syncBtn.onclick = () => {
      if (isLocked && compareBox) {
        compareBox.hidden = !compareBox.hidden;
        return;
      }
      ui.run(() =>
        ui.j.change(
          (db) => clearArchiveDirtyAfterRebuild(db, a.period || a.id),
          "同步单期脏标记",
        ),
      );
    };
    head.append(syncBtn);
  }
  card.append(
    head,
    E(
      "small",
      a.valid
        ? a.needsUpdate
          ? "阶段整理 · 有新增剧情可更新"
          : "阶段整理"
        : "关联来源已变化 · 暂不参与上下文",
    ),
  );
  if (recovery && compareBox) card.append(compareBox);
  if (!recovery && isDirty && isLocked) {
    compareBox = E("div", undefined, "sj-compare");
    compareBox.dataset.sjLockConfirm = "true";
    compareBox.hidden = true;
    const lockedBox = E("div", String(a.text ?? ""), "sj-compare-box");
    lockedBox.dataset.box = "locked";
    const errataMap = ui.j.db?.errata && typeof ui.j.db.errata === "object" ? ui.j.db.errata : {};
    const dFloors = new Set(a.dirtyFloors ?? []);
    const dIds = new Set(a.dirtyRecordIds ?? []);
    const errLines = Object.values(errataMap)
      .filter((e) => e && ((e.recordId && dIds.has(e.recordId)) || (Number.isInteger(e.floor) && dFloors.has(e.floor))))
      .map((e) => `#${e.floor ?? e.recordId}：${e.correctedSummary ?? ""}`);
    const errataBox = E("div", errLines.join("\n") || "暂无勘误内容", "sj-compare-box");
    errataBox.dataset.box = "errata";
    const btnRow = E("div", undefined, "sj-row sj-row--end");
    const keepBtn = E("button", "保留锁定", "sj-btn");
    keepBtn.type = "button";
    keepBtn.dataset.sjAct = "keep-locked";
    keepBtn.onclick = () => { compareBox.hidden = true; };
    const applyBtn = E("button", "写入勘误", "sj-btn sj-btn-accent");
    applyBtn.type = "button";
    applyBtn.dataset.sjAct = "apply-errata";
    applyBtn.onclick = () => {
      ui.run(() =>
        ui.j.change(
          (db) => clearArchiveDirtyAfterRebuild(db, a.period || a.id, {
            text: [String(a.text ?? ""), ...errLines].filter(Boolean).join("\n"),
          }),
          "锁定总结写入勘误",
        ),
      );
    };
    btnRow.append(keepBtn, applyBtn);
    compareBox.append(lockedBox, errataBox, btnRow);
    card.append(compareBox);
  }
  renderEditable(ui, card, a);
  ui.button(card, "查看关联原文", () => {
    const byId = new Map(ui.j.db.records.map(r => [r.id, r]));
    const rows = (a.sources ?? []).map(ref => {
      const value = byId.get(ref.id);
      return {value, ref, missing:!value || (ref.revision != null && value.revision !== ref.revision)};
    });
    // Keep unresolved references in their original slots, with navigation intact.
    const known = sortTimeline(rows.filter(row => row.value));
    let next = 0;
    return renderSourceReader(ui, card, rows.map(row => row.value ? known[next++] : row));
  });
  parent.append(card);
}

export function renderRecordCard(ui, parent, r) {
  const card = E("article", undefined, "sj-entry sj-entry-card");
  card.dataset.recordId = r.id;
  card.dataset.sjRecordId = r.id;
  if (!ui.isReadonly() && !r.imported) ui.selection.attach(card, r.sourceId);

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
  card.append(E("small", metaParts.join(" · "), "sj-entry-meta"));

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
  const meta = card.querySelector(".sj-entry-meta");
  meta.textContent = metaParts.join(" · ");
  meta.title = meta.textContent;
  if (!r.imported) {
    if (meta.style) meta.style.cursor = "pointer";
    meta.onclick = () => {
      const chatNodes = globalThis.document?.querySelectorAll?.("#chat .mes[mesid]") ?? [];
      const ids = [...chatNodes].map((el) => Number(el.getAttribute("mesid"))).filter(Number.isInteger);
      const externalHiddenSet = new Set(
        (ui.j.src ?? []).filter((s) => s.system && !s.owned).map((s) => s.index),
      );
      const target = resolveEntryToFloor(r, {
        loadedMinMesId: ids.length ? Math.min(...ids) : undefined,
        loadedMaxMesId: ids.length ? Math.max(...ids) : undefined,
        externalHiddenSet,
      });
      if (target.status === "READY_TO_SCROLL") {
        globalThis.document?.querySelector?.(`#chat .mes[mesid="${target.mesId}"]`)?.scrollIntoView?.({
          behavior: "smooth",
          block: "center",
        });
      } else if (target.status === "EXTERNALLY_HIDDEN") {
        meta.textContent = `${metaParts.join(" · ")} · 外部隐藏`;
      } else if (target.status === "NOT_LOADED_IN_DOM") {
        meta.textContent = `${metaParts.join(" · ")} · 未加载`;
      }
    };
  }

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

  const promiseKind = getPromiseFactKind(r);
  const isOpenPromise = Boolean(promiseKind && promiseKind !== "fact" && !r.resolution?.status);
  if (r.resolution?.evidenceInvalid === true) {
    const warnRow = E("div", undefined, "sj-inline-row sj-evidence-warn");
    warnRow.append(E("span", "依据已失效", "sj-pill sj-pill--dirty"));
    if (!ui.isReadonly()) {
      const reopenBtn = ui.button(warnRow, "重选", async () => {
        if (typeof ui.j.resolvePromise === "function") {
          await ui.j.resolvePromise(r.id, { action: "reopen" });
        } else {
          await ui.j.change(
            (nextDb) => applyPromiseResolution(nextDb, r.id, { action: "reopen" }),
            "重选依据楼层",
          );
        }
      });
      reopenBtn.className = "sj-mini-btn";
    }
    card.append(warnRow);
  } else if (isOpenPromise && !ui.isReadonly()) {
    const chatFloors = Array.isArray(ui.j.context?.().chat) ? ui.j.context().chat : [];
    const actionDefs = PROMISE_ACTIONS_BY_KIND[promiseKind] ?? PROMISE_ACTIONS_BY_KIND.promise;
    const actRow = E("div", undefined, "sj-inline-row sj-promise-actions");
    const pickerBox = E("div", undefined, "sj-promise-picker");
    pickerBox.hidden = true;
    let pendingAction = null;
    const resolve = async (opts) => {
      if (typeof ui.j.resolvePromise === "function") return await ui.j.resolvePromise(r.id, opts);
      return ui.j.change(
        (nextDb) => applyPromiseResolution(nextDb, r.id, { chatFloors, ...opts }),
        "跟进待处理条目",
      );
    };
    const floorInput = E("input");
    floorInput.type = "number";
    floorInput.min = "0";
    floorInput.max = String(Math.max(0, chatFloors.length - 1));
    floorInput.placeholder = "楼层号";
    const previewEl = E("small", "", "sj-help");
    const updatePreview = () => {
      const rawVal = floorInput.value.trim();
      if (!rawVal) {
        previewEl.textContent = "";
        return;
      }
      const idx = Number(rawVal);
      if (!Number.isInteger(idx) || idx < 0 || idx >= chatFloors.length) {
        previewEl.textContent = "楼层号无效";
        return;
      }
      const rawMes = String(chatFloors[idx]?.mes ?? "").trim();
      previewEl.textContent = rawMes ? `#${idx}：${rawMes.slice(0, 120)}` : `#${idx}：（空）`;
    };
    floorInput.oninput = updatePreview;
    const confirmRow = E("div", undefined, "sj-inline-row");
    const confirmBtn = ui.button(confirmRow, "确认", () => {
      const rawVal = floorInput.value.trim();
      const idx = Number(rawVal);
      if (!rawVal || !Number.isInteger(idx) || idx < 0 || idx >= chatFloors.length) {
        previewEl.textContent = "楼层号无效";
        return;
      }
      return resolve({ action: pendingAction, resolvedFloor: idx });
    });
    confirmBtn.className = "sj-mini-btn sj-btn-accent";
    const cancelBtn = ui.button(confirmRow, "取消", () => {
      pickerBox.hidden = true;
      pendingAction = null;
    });
    cancelBtn.className = "sj-mini-btn";
    pickerBox.append(floorInput, previewEl, confirmRow);
    for (const def of actionDefs) {
      const btn = ui.button(actRow, def.label, () => {
        if (!def.needsFloor) return resolve({ action: def.action });
        pendingAction = def.action;
        pickerBox.hidden = false;
        updatePreview();
      });
      btn.className = "sj-mini-btn";
    }
    card.append(actRow, pickerBox);
  }

  if (!ui.isReadonly()) {
    ui.button(card, "校正日期", () => {
      if (card.querySelector(".sj-date-correct")) return;
      const box = E("section", undefined, "sj-date-correct");
      const d = ui.field(
        box,
        "剧情时间",
        r.date?.value === "unknown" ? "" : r.date?.value ?? "",
      );
      const row = E("div", undefined, "sj-inline-row");
      d.placeholder = "YYYY / YYYY-MM / YYYY-MM-DD";
      ui.button(row, "采用日期", () =>
        ui.j.change(() => {
          const val = d.value.trim();
          if (val && !/^\d{4}(-\d{2}){0,2}$/.test(val))
            throw Error("日期格式无效，请使用 YYYY、YYYY-MM 或 YYYY-MM-DD");
          const date = M.dateInfo(val);
          if (val && date.value !== val) throw Error("日期不合法");
          r.date = { ...date, manual: true, conflict: false, anchorInvalid: false };
          r.revision++;
        }, "校正剧情日期").then(() => refreshAnnotations(ui.j)),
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
          await refreshAnnotations(ui.j);
          ui.floorDrafts.delete(r.id);
          card.remove();
        },
        {
          title: "仅移除插件侧已保存摘要并恢复该回合为待整理，绝不触碰酒馆原始聊天楼层",
        },
      );
      delBtn.disabled = ui.j.busy;
    }
    if (r.valid && !r.retired && !r.imported) attachmentButton(ui, card, r);
    if (!r.displayOnly) ui.button(card, "关联事件", () => renderEventEditor(ui, card, r));
    if (!r.displayOnly) ui.button(card, "加入重要日期", () => ui.seedImportant(r));
    if (r.valid && !r.retired) {
      ui.button(card, "标为秘密", () => renderSecretMarkForm(ui, card, r));
    }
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
        await refreshAnnotations(ui.j);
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
    d.dataset.sjDisclosureKey = "event:" + e.id;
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
  more.dataset.sjDisclosureKey = "more:" + r.id;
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

function renderSecretMarkForm(ui, card, r) {
  const existing = card.querySelector("[data-secret-mark-form]");
  if (existing) {
    existing.remove();
    return;
  }
  const form = E("section");
  form.dataset.secretMarkForm = "1";
  const reg = ui.j.db?.entityRegistry?.items ?? ui.j.db?.entityRegistry;
  const people = (Array.isArray(reg) ? reg : []).filter((p) => {
    if (!p || (p.kind && p.kind !== "person")) return false;
    const raw = p.id == null ? "" : String(p.id).trim();
    return Boolean(raw) && !/^(?:0|nan|匿名|无|未指定|未设置)$|\bunknown\b/i.test(raw);
  });
  const initialDrafts = splitSummaryFactDrafts(r.text ?? "");
  const rows = (initialDrafts.length ? initialDrafts : [String(r.text ?? "").trim()]).map((text) => ({
    text,
    knownBy: new Set(),
  }));
  const listEl = E("div");
  const errEl = E("p", "", "sj-error");
  errEl.hidden = true;

  function renderRows() {
    listEl.replaceChildren();
    rows.forEach((draft, idx) => {
      const item = E("div");
      const inputRow = E("div", null, "sj-inline-row");
      const input = E("input");
      input.type = "text";
      input.value = draft.text;
      input.placeholder = "事实内容";
      input.oninput = () => {
        draft.text = input.value;
      };
      inputRow.append(input);
      if (rows.length > 1) {
        const rm = E("button", "移除", "sj-mini-btn");
        rm.type = "button";
        rm.onclick = () => {
          rows.splice(idx, 1);
          renderRows();
        };
        inputRow.append(rm);
      }
      item.append(inputRow);
      if (people.length) {
        const whoRow = E("div", null, "sj-inline-row");
        for (const p of people) {
          const lbl = E("label");
          const cb = E("input");
          cb.type = "checkbox";
          cb.checked = draft.knownBy.has(p.id);
          cb.onchange = () => {
            if (cb.checked) draft.knownBy.add(p.id);
            else draft.knownBy.delete(p.id);
          };
          lbl.append(cb, " " + (p.name || p.id));
          whoRow.append(lbl);
        }
        item.append(whoRow);
      }
      listEl.append(item);
    });
  }

  renderRows();
  const actRow = E("div", null, "sj-inline-row");
  const addBtn = E("button", "加一条", "sj-mini-btn");
  addBtn.type = "button";
  addBtn.onclick = () => {
    rows.push({ text: "", knownBy: new Set() });
    renderRows();
  };
  const submitBtn = ui.button(actRow, "提交秘密", async () => {
    errEl.hidden = true;
    const payload = rows
      .map((d) => ({ text: d.text.trim(), knownBy: [...d.knownBy] }))
      .filter((d) => d.text);
    const res = await createSecretsFromMemoryCard(ui.j, r, payload);
    if (!res?.ok) {
      errEl.textContent = res?.message || res?.reason || "创建失败";
      errEl.hidden = false;
      return;
    }
    form.remove();
    ui.render();
  });
  submitBtn.className = "sj-btn-accent";
  const cancelBtn = E("button", "取消", "sj-mini-btn");
  cancelBtn.type = "button";
  cancelBtn.onclick = () => form.remove();
  actRow.prepend(addBtn);
  actRow.append(cancelBtn);
  form.append(listEl, errEl, actRow);
  card.append(form);
}
