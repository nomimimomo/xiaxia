import { createAnchorTracker, rememberRatio } from "./reading-anchor.js";
import { makeBookmarkScopeKey, saveReadingBookmark } from "./shelf-bookmarks.js";
import { externalHidden, resolveNearestVisible, routeJump } from "./jump-router.js";
import { memoryRows, sortTimeline } from "./reading.js";
import { captureAnchor, restoreAnchor } from "./reading-nav.js";
import { filterSummariesForView } from "./pov-promises.js";
import { filterAuthorizedEntries, extractQuickFilterFacets, applyMemoryQuickFilter } from "./memory-filter.js";
import { ReadingNavHost, SLICE_SIZE, MAX_SLICES, SLIDING_THRESHOLD, buildReadingNavIndex, resolveReaderPresentation } from "./reading-nav-host.js";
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
const plans = new WeakMap();
const wired = new WeakSet();

function installAnnotationJump(ui) {
  const journal = ui.liveJournal;
  if (!journal || wired.has(ui) || !ui.onJump) return;
  const ownsCallback = journal.onAnnotationJump === ui.onJump;
  wired.add(ui);
  // Keep the paired references used by JournalUI.destroy for ownership checks.
  ui.onJump = ({ recordId, floor }) => {
    if (ui.destroyed) return;
    ui.j = journal;
    ui.activeBook = null;
    ui.view = "memories";
    ui.showPanel();
    ui.pendingReadingJump = {
      journal, epoch: journal.epoch, key: makeBookmarkScopeKey(journal.context()),
      recordId, savedFloor: floor,
    };
    ui.render();
  };
  // The lazy entry point can own this callback. Never displace its scheduler.
  if (ownsCallback) journal.onAnnotationJump = ui.onJump;
}

function note(parent, text) {
  let el = parent.querySelector?.(".sj-status-note");
  if (!el) {
    el = E("small", undefined, "sj-status-note");
    el.setAttribute("role", "status");
    parent.prepend(el);
  }
  el.textContent = text;
}

// Narrative order can differ from floor order. Search a separate sorted
// projection of the currently filtered rows, then return to narrative order.
function planReading(ui, rows, parent) {
  plans.delete(ui);
  const request = ui.pendingReadingJump;
  delete ui.pendingReadingJump;
  if (!request || request.journal !== ui.j || request.epoch !== ui.j.epoch) return;
  const ctx = ui.j.context();
  if (request.key !== makeBookmarkScopeKey(ctx)) return;
  const chat = ctx.chat ?? [];
  const record = request.recordId && ui.j.db.records.find(r => r.id === request.recordId);
  const target = record?.index ?? request.savedFloor;
  const choices = [];
  for (const row of rows) {
    const range = row.value.floorRange;
    const floor = range && range[0] <= target && target <= range[1] ? target : row.index;
    if (!Number.isSafeInteger(floor) || floor < 0 || !chat[floor]) continue;
    choices.push({ floor, row, msg: chat[floor] });
  }
  choices.sort((a, b) => a.floor - b.floor);
  const hit = resolveNearestVisible(choices, target);
  const hidden = externalHidden(chat[target]);
  const reason = hidden ? "目标楼层被外部隐藏" : "目标记忆缺失或已筛除";
  if (hit.status === "empty") return note(parent, reason + "，暂无可定位记忆");
  const fallback = hidden || request.missing || hit.reason !== "visible";
  const message = fallback ? reason + "，已定位到第 " + hit.floor + " 楼" : "";
  const exact = request.recordId && choices.find(c => c.floor === hit.floor && c.row.value.id === request.recordId);
  plans.set(ui, { request, hit, message, row: (exact || choices[hit.index]).row });
}

function bindReader(ui, root, rows, scope) {
  if (!root || !ui.observers || (scope !== "memories" && !scope.startsWith("day:"))) return;
  const journal = ui.j;
  const ctx = journal.context?.() ?? {};
  const key = makeBookmarkScopeKey(ctx);
  const controller = new AbortController();
  const { signal } = controller;
  const epoch = () => !signal.aborted && ui.j === journal &&
    key === makeBookmarkScopeKey(journal.context?.()) ? journal.epoch ?? 0 : null;
  const initial = epoch();
  // An initial intersection after mounting or resizing is not reading progress.
  let scrolled = false;
  const moved = () => { scrolled = true; };
  root.addEventListener?.("scroll", moved);
  signal.addEventListener("abort", () => root.removeEventListener?.("scroll", moved), { once: true });
  const tracker = createAnchorTracker({
    getContainer: () => root, getSession: epoch,
    onCommit({ savedFloor, sourceId, scrollRatio }) {
      if (!scrolled || !key || initial !== epoch() || !Number.isSafeInteger(savedFloor) || savedFloor < 0) return;
      scrolled = false;
      const msg = journal.context().chat?.[savedFloor];
      if (!msg || externalHidden(msg)) return;
      const actual = msg.extra?.storyJournalId ?? msg.sourceId ?? journal.src?.[savedFloor]?.id;
      if (sourceId && actual && sourceId !== actual) return;
      const mark = { savedFloor, sourceId: actual ?? null, scrollRatio };
      saveReadingBookmark(key, mark);
      rememberRatio(key, mark);
    },
  });
  const busCtx = ui.liveJournal?.context?.() ?? ctx;
  const bus = busCtx.eventSource, changed = busCtx.eventTypes?.CHAT_CHANGED;
  const off = bus?.off ?? bus?.removeListener;
  const cancel = () => controller.abort();
  if (changed && bus?.on && off) {
    bus.on(changed, cancel);
    signal.addEventListener("abort", () => off.call(bus, changed, cancel), { once: true });
  }
  signal.addEventListener("abort", tracker.detach, { once: true });
  ui.observers.push({ disconnect() { tracker.detach(); cancel(); } });

  const plan = scope === "memories" && plans.get(ui);
  const jump = (prepareWindow, cards) => {
    if (!plan) return;
    const rowIndex = rows.indexOf(plan.row);
    tracker.setSuspended(true);
    routeJump(plan.request, {
      owner: ui, getEpoch: epoch, pageSize: PAGE_SIZE,
      resolveTarget: () => ({ ...plan.hit, rowIndex, monthKey: plan.monthKey }),
      prepareWindow, container: root,
      findTarget: () => cards().find(el => el.dataset.entryId === plan.row.kind + ":" + plan.row.value.id),
    }, signal).then(() => tracker.setSuspended(false));
  };
  function decorate(card, row) {
    if (!card?.dataset || row.value.imported) return;
    if (Number.isSafeInteger(row.index) && row.index >= 0) card.dataset.sjFloor = row.index;
    if (row.value.sourceId) card.dataset.sourceId = row.value.sourceId;
    if (plan?.row === row && plan.message) note(card, plan.message);
    if (row.kind !== "record") return;
    const meta = card.querySelector?.(".sj-entry-meta");
    if (!meta || !meta.onclick) return;
    meta.onclick = async () => {
      if (signal.aborted || initial !== epoch()) return;
      if (ui.isReadonly()) return note(card, "只读存档，请先切换到该聊天");
      const result = await routeJump({ floor: row.value.floorRange?.[0] ?? row.index }, {
        owner: ui, getEpoch: epoch, floorsMeta: journal.context().chat,
      }, signal);
      if (signal.aborted || result.status === "aborted") return;
      const why = result.reason === "external_hidden" ? "外部隐藏" : "楼层缺失";
      if (result.status !== "ok") note(card, result.status === "empty" ? why + "，暂无可见楼层" : "目标楼层未加载");
      else if (result.reason !== "visible") note(card, why + "，已定位到第 " + result.floor + " 楼");
      else card.querySelector(".sj-status-note")?.remove();
    };
  }
  return { tracker, decorate, jump, signal, plan };
}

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
  const main = ui.root?.querySelector?.("main");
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
    const reader = bindReader(ui, scroll, rows, scope);
    const navHost = new ReadingNavHost(shell, {
      // Share the scroll surface without creating a second sentinel IO.
      IntersectionObserverImpl: null,
      renderCard: (row) => {
        const holder = E("div");
        draw(holder, row);
        const card = holder.children[0] ?? holder;
        if (card?.dataset) {
          reader?.decorate(card, row);
          card.dataset.cardId = id(row);
          card.dataset.entryId = id(row);
        }
        return card;
      },
    });
    navHost.mountMonthItems(rows);
    const cards = () => Array.from(winEl.children);
    const track = () => { if (!reader?.signal.aborted) reader?.tracker.attach(cards()); };
    if (!reader?.plan) track();
    reader?.jump(({ index }) => {
      reader.tracker.detach();
      const max = Math.ceil(rows.length / SLICE_SIZE) - MAX_SLICES;
      navHost.state.startSlice = Math.max(0, Math.min(max, Math.floor(index / SLICE_SIZE) - 1));
      navHost.renderCurrentWindow(true);
      track();
    }, cards);
    const shift = () => {
      if (navHost.isShifting || reader?.signal.aborted) return;
      const dir = scroll.scrollTop < 140 ? "prev" :
        scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop < 140 ? "next" : null;
      if (!dir || (dir === "prev" ? !navHost.state.startSlice :
        (navHost.state.startSlice + MAX_SLICES) * SLICE_SIZE >= rows.length)) return;
      reader?.tracker.detach();
      navHost.shiftWindow(dir);
      track();
    };
    scroll.addEventListener?.("scroll", shift);
    ui.observers?.push({ disconnect() {
      scroll.removeEventListener?.("scroll", shift);
      navHost.destroy();
    }});
    return;
  }
  const page = E("div", undefined, "sj-reading-window");
  parent.append(page);
  const reader = bindReader(ui, main, rows, scope);
  let cards = [];
  const render = () => {
    reader?.tracker.detach();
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
      reader?.decorate(card, row);
      return card;
    });
    if (start + limit < rows.length) ui.button(page, "下一页", () => {
      start += limit;
      limit = PAGE_SIZE;
      render();
      page.scrollIntoView?.({block:"start"});
    });
    if (!reader?.signal.aborted) reader?.tracker.attach(cards);
  };
  if (reader?.plan) reader.jump(({ pageIndex }) => {
    start = pageIndex * PAGE_SIZE;
    limit = PAGE_SIZE;
    render();
  }, () => cards);
  else render();
  if (scope !== "memories" && !scope.startsWith("day:")) return;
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
    if (reader?.plan || reader?.signal.aborted || !page.isConnected || !main.clientHeight || !main.getBoundingClientRect || !cards.length) return;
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

  installAnnotationJump(ui);
  planReading(ui, visibleRows, parent);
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
        const plan = plans.get(ui);
        if (plan) {
          plan.monthKey = navIndex.months.find(m => m.items.includes(plan.row))?.key;
          navState.mode = plan.monthKey ? "month" : "all";
          navState.key = plan.monthKey;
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
    plans.delete(ui);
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
