import { memoryRows, sortTimeline } from "./reading.js";
import { captureAnchor, restoreAnchor } from "./reading-nav.js";
import { filterSummariesForView } from "./pov-promises.js";
import { filterAuthorizedEntries, extractQuickFilterFacets, applyMemoryQuickFilter } from "./memory-filter.js";
import { ReadingNavHost, SLIDING_THRESHOLD, buildReadingNavIndex, resolveReaderPresentation } from "./reading-nav-host.js";
import { E, disclosure } from "./ui-dom.js";
import {
  bindNarrativeToggle,
  renderEditable,
  renderArchiveCard,
  renderRecordCard,
  renderSourceReader,
  renderDraftBox,
  renderEventEditor,
  renderSplitEvent,
} from "./ui-memory-cards.js";

export {
  bindNarrativeToggle,
  renderEditable,
  renderArchiveCard,
  renderRecordCard,
  renderSourceReader,
  renderDraftBox,
  renderEventEditor,
  renderSplitEvent,
};

const PAGE_SIZE = 60;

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
