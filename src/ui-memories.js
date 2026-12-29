import { resolveArchiveRecoveryAction } from "./ui-v32-closures.js";
import * as M from "./model.js";
import { formatDateLabel } from "./time.js";
import { attachmentButton, refreshAnnotations } from "./ui-annotations.js";
import { memoryRows, sortTimeline } from "./reading.js";
import { captureAnchor, restoreAnchor } from "./reading-nav.js";
import { floorScope, blockedArchive } from "./epistemic-partition.js";
import { assertRebuildAllowed, clearArchiveDirtyAfterRebuild } from "./correction.js";
import { filterSummariesForView, applyPromiseResolution, PROMISE_ACTIONS_BY_KIND, getPromiseFactKind } from "./pov-promises.js";
import { filterAuthorizedEntries, extractQuickFilterFacets, applyMemoryQuickFilter } from "./memory-filter.js";
import { resolveEntryToFloor } from "./jump-resolver.js";
import { ReadingNavHost, SLIDING_THRESHOLD, buildReadingNavIndex, resolveReaderPresentation } from "./reading-nav-host.js";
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

// UI.render disconnects view resources before replacing main. Capture the
// visible card there so scrolling never writes to the journal or host.
const positions = new WeakMap();
export function renderReadingWindow(ui, parent, rows, scope, draw) {
  if (!rows.length) return;
  let saved = positions.get(ui);
  if (!saved) positions.set(ui, saved = new Map());
  const key = JSON.stringify([ui.j.db.bookId, ui.j.db.activeBranchId, scope]);
  const last = saved.get(key);
  const id = row => row.kind + ":" + row.value.id;
  const at = last ? rows.findIndex(row => id(row) === last.id) : -1;
  let start = at < 0 ? Math.max(0, rows.length - PAGE_SIZE) : Math.max(0, at - last.slot);
  let limit = at < 0 ? PAGE_SIZE : last.limit;
  if (
    rows.length > SLIDING_THRESHOLD &&
    typeof globalThis.IntersectionObserver === "function" &&
    typeof parent?.querySelector === "function"
  ) {
    const shell = E("div", undefined, "sj-reader-shell");
    const scroll = E("div", undefined, "sj-scroll");
    scroll.dataset.sjScroll = "true";
    const prevS = E("div", undefined, "sj-sentinel");
    prevS.dataset.dir = "prev";
    const winEl = E("div", undefined, "sj-reading-window");
    winEl.dataset.sjWindow = "true";
    const nextS = E("div", undefined, "sj-sentinel");
    nextS.dataset.dir = "next";
    scroll.append(prevS, winEl, nextS);
    const baseLayer = E("section", undefined, "sj-layer sj-layer--base");
    baseLayer.dataset.layer = "base";
    baseLayer.append(scroll);
    const floorLayer = E("section", undefined, "sj-layer sj-layer--overlay");
    floorLayer.dataset.layer = "floor-viewer";
    floorLayer.hidden = true;
    const stage = E("div", undefined, "sj-stage");
    stage.append(baseLayer, floorLayer);
    shell.append(stage);
    parent.append(shell);
    const navHost = new ReadingNavHost(shell, {
      renderCard: (row) => {
        const holder = E("div");
        draw(holder, row);
        const card = holder.children[0] ?? holder;
        if (card?.dataset) {
          card.dataset.cardId = id(row);
          card.dataset.entryId = id(row);
        }
        return card;
      },
    });
    navHost.mountMonthItems(rows);
    if (ui.observers) {
      ui.observers.push({ disconnect: () => navHost.destroy() });
    }
    return;
  }
  const page = E("div", undefined, "sj-reading-window");
  parent.append(page);
  let cards = [];
  const render = () => {
    page.replaceChildren?.();
    if (start) ui.button(page, "上一页", () => {
      limit = Math.min(start, PAGE_SIZE);
      start -= limit;
      render();
      page.scrollIntoView?.({block:"start"});
    });
    cards = rows.slice(start, start + limit).map(row => {
      draw(page, row);
      const card = page.children[page.children.length - 1];
      if (card?.dataset) card.dataset.entryId = id(row);
      return card;
    });
    if (start + limit < rows.length) ui.button(page, "下一页", () => {
      start += limit;
      limit = PAGE_SIZE;
      render();
      page.scrollIntoView?.({block:"start"});
    });
  };
  render();
  if (scope !== "memories" && !scope.startsWith("day:")) return;
  const main = ui.root?.querySelector?.("main");
  if (!main || !ui.observers) return;
  ui.observers.push({disconnect() {
    if (!main.clientHeight || !main.getBoundingClientRect || !cards.length) return;
    const anchor = captureAnchor(main, cards);
    if (!anchor) return;
    let slot = anchor.entryId
      ? cards.findIndex(card => card?.dataset?.entryId === anchor.entryId)
      : -1;
    if (slot < 0) {
      slot = cards.length - 1;
      const top = main.getBoundingClientRect().top;
      saved.set(key, {
        id: id(rows[start + slot]),
        slot,
        limit,
        anchor: {
          entryId: id(rows[start + slot]),
          offsetY: cards[slot].getBoundingClientRect().top - top,
          chunkIndex: 0,
          fallbackScrollTop: main.scrollTop || 0,
        },
      });
      return;
    }
    saved.set(key, { id: id(rows[start + slot]), slot, limit, anchor });
  }});
  queueMicrotask(() => {
    if (!page.isConnected || !main.clientHeight || !main.getBoundingClientRect || !cards.length) return;
    if (at >= 0 && last?.anchor) {
      restoreAnchor(main, last.anchor, {
        findCard: () => cards[at - start],
        neighborCards: cards,
      });
    } else if (!ui.query || scope === "memories") {
      const end = cards.at(-1).getBoundingClientRect().bottom;
      main.scrollTop = Math.max(0, main.scrollTop + end - main.getBoundingClientRect().bottom);
    }
  });
}

export function renderMemoryRows(ui, parent, rows, scope = "memories") {
  renderReadingWindow(ui, parent, rows, scope, (page, item) => {
    if (item.kind === "record") renderRecordCard(ui, page, item.value);
    else renderArchiveCard(ui, page, item.value);
  });
}

export function renderMemories(ui, parent) {
  const db = ui.j.db;
  // Legacy archives can still reference a now display-only record.
  const ordered = memoryRows(db, "asc");
  const present = new Set(ordered.map(row => row.value.id));
  const extra = db.records.filter(r => r.valid && r.displayOnly && !present.has(r.id))
    .map(value => ({kind:"record", value, index:value.index, date:value.date?.value}));
  const rows = extra.length ? sortTimeline([...ordered, ...extra]) : ordered;
  const activeRows = rows.filter((x) => !x.value?.imported);
  const importedRows = rows.filter((x) => !!x.value?.imported);

  const head = E("div", undefined, "sj-section-head");
  head.append(
    E("h2", "最近的故事"),
    E(
      "small",
      activeRows.length
        ? `${activeRows.length} 段记忆`
        : importedRows.length
          ? `含 ${importedRows.length} 段往期历史记忆`
          : "",
    ),
  );
  if (!ui.isReadonly() && ui.j.undoStack?.frames?.length > 0) {
    const undoBtn = ui.button(head, "撤销", async () => {
      await ui.j.undoLastMemoryOp();
      ui.render();
    });
    undoBtn.className = "sj-mini-btn";
  }
  parent.append(head);

  const hasPovOrPromises =
    (db.entityRegistry?.items?.length ?? 0) > 0 ||
    activeRows.some(
      (x) =>
        x.value?.epistemic ||
        (x.value?.factKind && x.value.factKind !== "fact") ||
        (x.value?.epistemic?.factKind && x.value.epistemic.factKind !== "fact"),
    );

  let visibleRows = activeRows;
  if (activeRows.length && hasPovOrPromises) {
    if (!ui.memFilterState) {
      ui.memFilterState = { tab: "all", entityId: null, showLegacyUnverified: false };
    }
    const fState = ui.memFilterState;
    const rawItems = activeRows.map((x) => x.value);
    const openRes = filterSummariesForView(rawItems, { tab: "open_promises" }, db.entityRegistry);
    const curRes = filterSummariesForView(rawItems, fState, db.entityRegistry);
    const allowedIds = new Set(curRes.items.map((x) => x.id));
    visibleRows = activeRows.filter((x) => allowedIds.has(x.value.id));

    const bar = E("div", undefined, "sj-chip-bar");
    bar.dataset.sjFilterBar = "true";
    for (const [tab, label] of [
      ["all", "全部"],
      ["pov", "视角"],
      ["open_promises", openRes.items.length ? `待跟进 ${openRes.items.length}` : "待跟进"],
    ]) {
      const chip = E("button", label, "sj-chip");
      chip.type = "button";
      chip.dataset.tab = tab;
      chip.setAttribute("aria-pressed", String(fState.tab === tab));
      chip.onclick = () => {
        fState.tab = tab;
        if (tab === "pov" && !fState.entityId) {
          const firstChar = (db.entityRegistry?.items ?? []).find((e) => e?.avatarKey) ?? db.entityRegistry?.items?.[0];
          if (firstChar) fState.entityId = firstChar.id;
        }
        ui.render();
      };
      bar.append(chip);
    }
    parent.append(bar);

    if (fState.tab === "pov") {
      const povBar = E("div", undefined, "sj-chip-bar sj-chip-bar--sub");
      povBar.dataset.sjPovBar = "true";
      const currentName = String(ui.j.context?.()?.name2 ?? "").trim().toLowerCase();
      const recent = Array.isArray(ui.recentPovIds) ? ui.recentPovIds : (ui.recentPovIds = []);
      const personRank = (e) => {
        const nm = String(e?.name ?? "").trim().toLowerCase();
        const isCurrent = currentName && (nm === currentName || (e?.aliases ?? []).some((a) => String(a).trim().toLowerCase() === currentName));
        if (isCurrent) return 0;
        const ri = recent.indexOf(e?.id);
        if (ri !== -1) return 1 + ri;
        if (e?.avatarKey) return 1000;
        return 2000;
      };
      const allChars = (db.entityRegistry?.items ?? [])
        .filter((e) => e?.kind === "person")
        .sort((a, b) => personRank(a) - personRank(b));
      const selectChar = (ch) => {
        fState.entityId = ch.id;
        ui.recentPovIds = [ch.id, ...(ui.recentPovIds ?? []).filter((id) => id !== ch.id)].slice(0, 20);
        ui.render();
      };
      for (const ch of allChars.slice(0, 8)) {
        const b = E("button", ch.name, "sj-chip");
        b.type = "button";
        b.dataset.entityId = ch.id;
        b.setAttribute("aria-pressed", String(fState.entityId === ch.id));
        b.onclick = () => selectChar(ch);
        povBar.append(b);
      }
      if (allChars.length > 8) {
        const moreBtn = E("button", ui.povMoreOpen ? "收起人物" : "更多人物", "sj-chip sj-chip--muted");
        moreBtn.type = "button";
        moreBtn.dataset.sjPovMore = "true";
        moreBtn.setAttribute("aria-expanded", String(Boolean(ui.povMoreOpen)));
        moreBtn.onclick = () => {
          ui.povMoreOpen = !ui.povMoreOpen;
          ui.render();
        };
        povBar.append(moreBtn);
      }
      const legacyBtn = E(
        "button",
        `含旧版未标${curRes.legacyUnverifiedCount ? ` ${curRes.legacyUnverifiedCount}` : ""}`,
        "sj-chip sj-chip--muted",
      );
      legacyBtn.type = "button";
      legacyBtn.setAttribute("aria-pressed", String(Boolean(fState.showLegacyUnverified)));
      legacyBtn.onclick = () => {
        fState.showLegacyUnverified = !fState.showLegacyUnverified;
        ui.render();
      };
      povBar.append(legacyBtn);
      parent.append(povBar);

      if (ui.povMoreOpen && allChars.length > 8) {
        const searchBox = E("div", undefined, "sj-pov-search");
        const input = E("input");
        input.type = "search";
        input.dataset.sjPovSearch = "true";
        input.placeholder = "搜姓名或别名";
        input.value = ui.povSearchQuery ?? "";
        const listEl = E("div", undefined, "sj-chip-bar sj-chip-bar--sub");
        const renderFilteredChars = () => {
          listEl.replaceChildren();
          const q = String(input.value ?? "").trim().toLowerCase();
          const matched = q
            ? allChars.filter((ch) =>
                String(ch.name ?? "").toLowerCase().includes(q) ||
                (ch.aliases ?? []).some((a) => String(a ?? "").toLowerCase().includes(q)),
              )
            : allChars;
          for (const ch of matched) {
            const b = E("button", ch.name, "sj-chip");
            b.type = "button";
            b.dataset.entityId = ch.id;
            b.setAttribute("aria-pressed", String(fState.entityId === ch.id));
            b.onclick = () => selectChar(ch);
            listEl.append(b);
          }
        };
        input.oninput = () => {
          ui.povSearchQuery = input.value;
          renderFilteredChars();
        };
        renderFilteredChars();
        searchBox.append(input, listEl);
        parent.append(searchBox);
      }
    }

    if (fState.tab === "all") {
      const ctx = ui.j.context?.() ?? {};
      const isGroup = ctx.groupId === 0 || Boolean(ctx.groupId);
      const speaker = ui.j.db?.settings?.activeSpeaker ?? ctx.name2 ?? null;
      const byId = new Map((db.records ?? []).map((rec) => [rec.id, rec]));
      const authorized = filterAuthorizedEntries(rawItems, { speaker, isGroup, recordsById: byId });
      const facets = extractQuickFilterFacets(authorized, { topN: 4 });
      const qf = (ui.memQuickFilter ??= { actor: null, location: null, onlyImportant: false, onlyOpenLoop: false });
      const hasFacets = facets.actors.length > 0 || facets.locations.length > 0 || facets.importantCount > 0;
      if (hasFacets) {
        const fBar = E("div", undefined, "sj-chip-bar sj-quick-facets");
        const addChip = (label, active, onClick) => {
          const btn = E("button", label, "sj-chip sj-chip--muted");
          btn.type = "button";
          btn.setAttribute("aria-pressed", String(Boolean(active)));
          btn.onclick = () => { onClick(); ui.render(); };
          fBar.append(btn);
        };
        if (facets.importantCount > 0 || qf.onlyImportant) {
          addChip("重要", qf.onlyImportant, () => { qf.onlyImportant = !qf.onlyImportant; });
        }
        for (const actor of facets.actors) {
          addChip(actor, qf.actor === actor, () => { qf.actor = qf.actor === actor ? null : actor; });
        }
        for (const loc of facets.locations) {
          addChip(loc, qf.location === loc, () => { qf.location = qf.location === loc ? null : loc; });
        }
        parent.append(fBar);
      }
      if (qf.actor || qf.location || qf.onlyImportant || qf.onlyOpenLoop) {
        const filtered = applyMemoryQuickFilter(authorized, qf);
        const keep = new Set(filtered.map((x) => x.id));
        visibleRows = visibleRows.filter((x) => keep.has(x.value.id));
      }
    }
  }

  if (visibleRows.length) {
    let rowsToRender = visibleRows;
    const isAllTab = !ui.memFilterState || ui.memFilterState.tab === "all";
    const useCrumbNav =
      isAllTab &&
      typeof globalThis.IntersectionObserver === "function" &&
      visibleRows.length > 20;
    if (useCrumbNav) {
      const navIndex = buildReadingNavIndex(visibleRows);
      const navPlan = resolveReaderPresentation({
        filteredSummaries: visibleRows,
        filterTab: "all",
        totalBranchSummaries: activeRows.length,
        navIndex,
      });
      if (navPlan.showCrumb && navIndex.months.length) {
        const navState = (ui.memNavSelection ??= { bookId: db.bookId, mode: "auto", key: null });
        if (navState.bookId !== db.bookId) {
          navState.bookId = db.bookId;
          navState.mode = "auto";
          navState.key = null;
        }
        const activeMonthKey =
          navState.mode === "month" && navState.key
            ? navState.key
            : navState.mode === "auto" && navPlan.mode === "month_windowed" && navPlan.activeYear && navPlan.activeMonth
              ? `${navPlan.activeYear}-${navPlan.activeMonth}`
              : null;
        const crumb = E("nav", undefined, "sj-crumb");
        crumb.dataset.sjCrumb = "true";
        const allBtn = E("button", "全部", "sj-crumb-btn");
        allBtn.type = "button";
        allBtn.dataset.level = "root";
        allBtn.setAttribute("aria-current", String(!activeMonthKey));
        allBtn.onclick = () => {
          navState.mode = "all";
          navState.key = null;
          ui.render();
        };
        crumb.append(allBtn);
        for (const mBucket of navIndex.months.slice(-6)) {
          const sep = E("span", "/", "sj-crumb-sep");
          const mBtn = E("button", `${mBucket.year}-${mBucket.month}`, "sj-crumb-btn");
          mBtn.type = "button";
          mBtn.dataset.level = "month";
          mBtn.setAttribute("aria-current", String(activeMonthKey === mBucket.key));
          mBtn.onclick = () => {
            navState.mode = "month";
            navState.key = mBucket.key;
            ui.render();
          };
          crumb.append(sep, mBtn);
        }
        parent.append(crumb);
        if (activeMonthKey) {
          const found = navIndex.months.find((m) => m.key === activeMonthKey);
          if (found) rowsToRender = found.items;
        }
      }
    }
    renderMemoryRows(ui, parent, rowsToRender);
  } else if (activeRows.length) {
    parent.append(E("p", "暂无匹配记录", "sj-empty"));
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
      E("h2", `往期历史记忆（${importedRows.length} 段）`),
    );
    for (const [gid, group] of groups.entries()) {
      const box = disclosure(
        histSection,
        `${group.label}（${group.items.length} 段）`,
        groups.size === 1 && importedRows.length <= 20,
        "sj-history-group",
        `history:${gid}`,
      );
      renderMemoryRows(ui, box, group.items, "history:" + gid);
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
