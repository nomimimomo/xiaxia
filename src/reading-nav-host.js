export const SLIDING_THRESHOLD = 100;
export const SLICE_SIZE = 10;
export const MAX_SLICES = 3; // 3 片 × 10 卡 = 30 卡

function escapeAttrValue(value) {
  if (typeof globalThis.CSS?.escape === "function") {
    return globalThis.CSS.escape(String(value));
  }
  return String(value).replace(/["\\]/g, "\\$&");
}

function captureFirstVisibleCard(scrollEl, windowEl) {
  const containerTop = scrollEl?.getBoundingClientRect?.().top ?? 0;
  const children = Array.from(windowEl?.children ?? []);
  for (const el of children) {
    const id = el?.dataset?.cardId;
    if (!id || !el.getBoundingClientRect) continue;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > containerTop) {
      return { id, top: rect.top };
    }
  }
  return null;
}

/**
 * 千楼双向哨兵滑动窗与兄弟覆盖层挂载控制器。
 * 支持注入 IntersectionObserver 与 requestAnimationFrame 以兼容无 DOM 的 Node 单测。
 */
export class ReadingNavHost {
  constructor(
    rootEl,
    {
      renderCard,
      onOpenFloor = null,
      IntersectionObserverImpl = globalThis.IntersectionObserver ?? null,
      raf = (fn) =>
        typeof globalThis.requestAnimationFrame === "function"
          ? globalThis.requestAnimationFrame(fn)
          : fn(),
    } = {},
  ) {
    this.rootEl = rootEl;
    this.scrollEl = rootEl?.querySelector?.("[data-sj-scroll]") ?? null;
    this.windowEl = rootEl?.querySelector?.("[data-sj-window]") ?? null;
    this.baseLayer = rootEl?.querySelector?.('[data-layer="base"]') ?? null;
    this.prevSentinel = rootEl?.querySelector?.('[data-dir="prev"]') ?? null;
    this.nextSentinel = rootEl?.querySelector?.('[data-dir="next"]') ?? null;
    this.renderCard = renderCard;
    this.onOpenFloor = onOpenFloor;
    this.IntersectionObserverImpl = IntersectionObserverImpl;
    this.raf = raf;
    this.io = null;
    this.isShifting = false;
    this.state = { items: [], startSlice: 0 };
  }

  mountMonthItems(items) {
    this.disconnectObserver();
    const list = Array.isArray(items) ? items : [];
    this.state = { items: list, startSlice: 0 };
    const useWindow = list.length > SLIDING_THRESHOLD;
    if (this.prevSentinel) this.prevSentinel.hidden = !useWindow;
    if (this.nextSentinel) this.nextSentinel.hidden = !useWindow;

    this.renderCurrentWindow(useWindow);
    if (!useWindow || typeof this.IntersectionObserverImpl !== "function") return;

    this.io = new this.IntersectionObserverImpl(
      (entries) => {
        if (this.isShifting) return;
        for (const entry of entries ?? []) {
          if (!entry?.isIntersecting) continue;
          const dir = entry.target?.dataset?.dir;
          if (dir === "prev" || dir === "next") {
            this.shiftWindow(dir);
            break;
          }
        }
      },
      { root: this.scrollEl, rootMargin: "140px 0px" },
    );
    if (this.prevSentinel) this.io.observe(this.prevSentinel);
    if (this.nextSentinel) this.io.observe(this.nextSentinel);
  }

  renderCurrentWindow(useWindow) {
    if (!this.windowEl) return;
    const { items, startSlice } = this.state;
    const visible = useWindow
      ? items.slice(startSlice * SLICE_SIZE, (startSlice + MAX_SLICES) * SLICE_SIZE)
      : items;
    const nodes = visible.map((item) => this.renderCard(item));
    if (typeof this.windowEl.replaceChildren === "function") {
      this.windowEl.replaceChildren(...nodes);
    } else {
      this.windowEl.children = nodes;
    }
  }

  shiftWindow(dir) {
    if (this.isShifting) return false;
    const totalSlices = Math.ceil(this.state.items.length / SLICE_SIZE);
    const maxStart = Math.max(0, totalSlices - MAX_SLICES);
    const nextStart =
      dir === "next"
        ? Math.min(maxStart, this.state.startSlice + 1)
        : Math.max(0, this.state.startSlice - 1);
    if (nextStart === this.state.startSlice) return false;

    this.isShifting = true;
    const anchor = captureFirstVisibleCard(this.scrollEl, this.windowEl);
    this.state.startSlice = nextStart;
    this.renderCurrentWindow(true);

    if (anchor && this.scrollEl && this.windowEl) {
      const target =
        this.windowEl.querySelector?.(`[data-card-id="${escapeAttrValue(anchor.id)}"]`) ??
        Array.from(this.windowEl.children ?? []).find(
          (el) => el?.dataset?.cardId === anchor.id,
        );
      if (target?.getBoundingClientRect) {
        const delta = target.getBoundingClientRect().top - anchor.top;
        this.scrollEl.scrollTop = (this.scrollEl.scrollTop ?? 0) + delta;
      }
    }

    this.raf(() => {
      this.isShifting = false;
    });
    return true;
  }

  /**
   * 打开兄弟覆盖层：底层仅设 inert 与 aria-hidden，绝不设 hidden / display: none。
   */
  openOverlay(layerName, renderContent) {
    const overlay = this.rootEl?.querySelector?.(`[data-layer="${layerName}"]`);
    if (!overlay) return false;
    if (this.baseLayer) {
      this.baseLayer.inert = true;
      this.baseLayer.setAttribute?.("aria-hidden", "true");
    }
    const content = renderContent();
    if (typeof overlay.replaceChildren === "function") {
      if (Array.isArray(content)) overlay.replaceChildren(...content);
      else overlay.replaceChildren(content);
    }
    overlay.hidden = false;
    return true;
  }

  closeOverlay(layerName) {
    const overlay = this.rootEl?.querySelector?.(`[data-layer="${layerName}"]`);
    if (!overlay) return false;
    overlay.hidden = true;
    overlay.replaceChildren?.();
    if (this.baseLayer) {
      this.baseLayer.inert = false;
      this.baseLayer.removeAttribute?.("aria-hidden");
    }
    return true;
  }

  disconnectObserver() {
    this.io?.disconnect?.();
    this.io = null;
  }

  destroy() {
    this.disconnectObserver();
    this.windowEl?.replaceChildren?.();
    this.state = { items: [], startSlice: 0 };
    this.isShifting = false;
  }
}

function extractNavDate(item) {
  const target = item?.value ?? item;
  const candidates = [
    target?.occurredDate,
    target?.epistemic?.occurredDate,
    typeof target?.date === "string" ? target.date : target?.date?.value,
    target?.toldDate,
    target?.epistemic?.toldDate,
    item?.date,
  ];
  for (const raw of candidates) {
    if (typeof raw !== "string") continue;
    const m = raw.trim().match(/^(\d{4})(?:-(\d{2}))?/);
    if (m) return { year: m[1], month: m[2] || null };
  }
  return { year: null, month: null };
}

/**
 * 构建年 → 月阅读索引（保持输入顺序，同时兼容 record/row 包装）。
 */
export function buildReadingNavIndex(items) {
  const list = Array.isArray(items) ? items : [];
  const yearMap = new Map();
  const monthMap = new Map();
  const undated = [];

  for (const item of list) {
    const { year, month } = extractNavDate(item);
    if (!year) {
      undated.push(item);
      continue;
    }
    if (!yearMap.has(year)) {
      yearMap.set(year, { year, count: 0, months: [], items: [] });
    }
    const yBucket = yearMap.get(year);
    yBucket.count++;
    yBucket.items.push(item);

    if (month) {
      const mKey = `${year}-${month}`;
      if (!monthMap.has(mKey)) {
        const mBucket = { year, month, key: mKey, items: [] };
        monthMap.set(mKey, mBucket);
        yBucket.months.push(mBucket);
      }
      monthMap.get(mKey).items.push(item);
    }
  }

  const months = [...monthMap.values()].sort((a, b) => a.key.localeCompare(b.key));
  const years = [...yearMap.values()]
    .sort((a, b) => a.year.localeCompare(b.year))
    .map((y) => ({
      ...y,
      months: [...y.months].sort((a, b) => a.key.localeCompare(b.key)),
    }));
  return { years, months, undated };
}

/**
 * 统一计算首屏落点与导航模式：小存档直达、大存档(>100)落点最近活跃月、过滤态自动降维。
 */
export function resolveReaderPresentation({
  filteredSummaries,
  filterTab = "all",
  totalBranchSummaries,
  navIndex,
}) {
  const items = Array.isArray(filteredSummaries) ? filteredSummaries : [];
  const total = Number.isFinite(totalBranchSummaries) ? totalBranchSummaries : items.length;
  const isFiltered = filterTab !== "all";

  if (isFiltered || total <= SLIDING_THRESHOLD) {
    return {
      mode: "flat_direct",
      showCrumb: !isFiltered && total > 20,
      initialItems: items,
      activeYear: null,
      activeMonth: null,
    };
  }

  const idx = navIndex ?? buildReadingNavIndex(items);
  const latestMonth = idx.months.at(-1) ?? null;
  return {
    mode: "month_windowed",
    showCrumb: true,
    initialItems: latestMonth?.items ?? items,
    activeYear: latestMonth?.year ?? null,
    activeMonth: latestMonth?.month ?? null,
  };
}

function makeEl(doc, tag, className, attrs = {}) {
  const el = doc.createElement(tag);
  if (className) el.className = className;
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k.startsWith("data-")) {
      if (el.dataset) {
        const key = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
        el.dataset[key] = String(v);
      }
      el.setAttribute?.(k, String(v));
    } else if (k === "hidden") {
      el.hidden = Boolean(v);
    } else {
      el.setAttribute?.(k, String(v));
    }
  }
  return el;
}

/**
 * 默认阅读视图控制器接线：统一管理路径轨、过滤态降维、只读原文覆盖层与生命周期销毁。
 */
export function mountDefaultReader(
  containerEl,
  {
    journal,
    chat = [],
    chatKey = null,
    activeChatKey = null,
    filterState = { tab: "all" },
    readOnly = false,
    renderCard,
    renderFloorOverlay = null,
    renderSearchOverlay = null,
    filterItems = null,
    IntersectionObserverImpl = globalThis.IntersectionObserver ?? null,
    raf,
  } = {},
) {
  const doc = containerEl?.ownerDocument ?? globalThis.document;
  let headEl = containerEl?.querySelector?.(".sj-reader-head") ?? null;
  let crumbEl = containerEl?.querySelector?.("[data-sj-crumb]") ?? null;
  let stageEl = containerEl?.querySelector?.(".sj-stage") ?? null;

  if (doc && containerEl && !stageEl) {
    headEl = makeEl(doc, "div", "sj-reader-head");
    crumbEl = makeEl(doc, "nav", "sj-crumb", { "data-sj-crumb": "true", hidden: true });
    headEl.append(crumbEl);

    stageEl = makeEl(doc, "div", "sj-stage", { "data-sj-reader-stage": "true" });
    const baseLayer = makeEl(doc, "section", "sj-layer sj-layer--base", { "data-layer": "base" });
    const scrollEl = makeEl(doc, "div", "sj-scroll", { "data-sj-scroll": "true" });
    const prevS = makeEl(doc, "div", "sj-sentinel", { "data-dir": "prev", hidden: true });
    const winEl = makeEl(doc, "div", "sj-reading-window", { "data-sj-window": "true" });
    const nextS = makeEl(doc, "div", "sj-sentinel", { "data-dir": "next", hidden: true });
    scrollEl.append(prevS, winEl, nextS);
    baseLayer.append(scrollEl);

    const searchLayer = makeEl(doc, "section", "sj-layer sj-layer--overlay", {
      "data-layer": "search",
      hidden: true,
    });
    const floorLayer = makeEl(doc, "section", "sj-layer sj-layer--overlay", {
      "data-layer": "floor-viewer",
      hidden: true,
    });
    stageEl.append(baseLayer, searchLayer, floorLayer);
    containerEl.replaceChildren?.(headEl, stageEl);
  }

  let currentPlan = null;
  let currentFilter = { ...filterState };
  let activeNavIndex = { years: [], months: [], undated: [] };

  const host = new ReadingNavHost(containerEl, {
    renderCard: (entry) => renderCard(entry, { readOnly }),
    onOpenFloor: (entry) => openFloor(entry),
    IntersectionObserverImpl,
    raf,
  });

  function renderCrumb(plan) {
    if (!crumbEl) return;
    crumbEl.hidden = !plan.showCrumb;
    if (!plan.showCrumb || !doc) {
      crumbEl.replaceChildren?.();
      return;
    }
    const nodes = [];
    const rootBtn = makeEl(doc, "button", "sj-crumb-btn", {
      type: "button",
      "data-level": "root",
    });
    rootBtn.textContent = "全部";
    rootBtn.onclick = () => host.mountMonthItems(activeNavIndex.years.flatMap((y) => y.items).concat(activeNavIndex.undated));
    nodes.push(rootBtn);
    if (plan.activeYear) {
      const sep1 = makeEl(doc, "span", "sj-crumb-sep");
      sep1.textContent = "/";
      const yBtn = makeEl(doc, "button", "sj-crumb-btn", {
        type: "button",
        "data-level": "year",
      });
      yBtn.textContent = plan.activeYear;
      const yBucket = activeNavIndex.years.find((y) => y.year === plan.activeYear);
      yBtn.onclick = () => {
        if (yBucket) host.mountMonthItems(yBucket.items);
      };
      nodes.push(sep1, yBtn);
    }
    if (plan.activeMonth) {
      const sep2 = makeEl(doc, "span", "sj-crumb-sep");
      sep2.textContent = "/";
      const mBtn = makeEl(doc, "button", "sj-crumb-btn", {
        type: "button",
        "data-level": "month",
        "aria-current": "true",
      });
      mBtn.textContent = plan.activeMonth;
      nodes.push(sep2, mBtn);
    }
    crumbEl.replaceChildren?.(...nodes);
  }

  function resolveRawItems() {
    if (Array.isArray(journal?.summaries)) return journal.summaries;
    if (Array.isArray(journal?.records)) return journal.records;
    return [];
  }

  function syncView(nextFilterState = currentFilter) {
    currentFilter = { ...nextFilterState };
    const allItems = resolveRawItems();
    const filtered =
      typeof filterItems === "function"
        ? filterItems(allItems, currentFilter)
        : allItems;
    activeNavIndex = buildReadingNavIndex(filtered);
    currentPlan = resolveReaderPresentation({
      filteredSummaries: filtered,
      filterTab: currentFilter.tab ?? "all",
      totalBranchSummaries: allItems.length,
      navIndex: activeNavIndex,
    });
    renderCrumb(currentPlan);
    // 重置前序哨兵，防止过滤态切回后残留旧 startSlice
    host.disconnectObserver();
    host.mountMonthItems(currentPlan.initialItems);
    return currentPlan;
  }

  function selectMonth(year, month) {
    const key = `${year}-${month}`;
    const bucket = activeNavIndex.months.find((m) => m.key === key);
    if (!bucket) return false;
    currentPlan = {
      ...currentPlan,
      activeYear: year,
      activeMonth: month,
      initialItems: bucket.items,
    };
    renderCrumb(currentPlan);
    host.mountMonthItems(bucket.items);
    return true;
  }

  function openFloor(entry) {
    const keyVerified = readOnly
      ? Boolean(chatKey && activeChatKey && chatKey === activeChatKey)
      : !(chatKey && activeChatKey && chatKey !== activeChatKey);
    const floorIdx = entry?.index ?? entry?.floor;
    const msg =
      keyVerified && Number.isInteger(floorIdx) && floorIdx >= 0 && floorIdx < chat.length
        ? chat[floorIdx]
        : null;
    const expectedFp = entry?.floorFingerprint ?? entry?.primaryHash ?? null;
    const actualFp = msg?.hash ?? msg?.floorFingerprint ?? null;
    const fpMismatch = Boolean(expectedFp && actualFp && expectedFp !== actualFp);
    const missing = !keyVerified || !msg || fpMismatch;

    return host.openOverlay("floor-viewer", () => {
      if (typeof renderFloorOverlay === "function") {
        return renderFloorOverlay(entry, { missing, message: missing ? null : msg, readOnly });
      }
      if (!doc) return [];
      const box = makeEl(doc, "div", "sj-source-reader");
      const badge = makeEl(doc, "span", "sj-tag sj-tag--muted");
      badge.textContent = missing ? "缺原文" : `#${floorIdx}`;
      const body = makeEl(doc, "pre");
      body.textContent = missing ? "缺原文" : String(msg?.mes ?? "");
      box.append(badge, body);
      return box;
    });
  }

  function openSearch() {
    if (typeof renderSearchOverlay !== "function") return false;
    return host.openOverlay("search", () => renderSearchOverlay(journal, host));
  }

  syncView(currentFilter);

  return {
    host,
    updateFilter: syncView,
    selectMonth,
    openFloor,
    openSearch,
    closeOverlay: (name) => host.closeOverlay(name),
    getState: () => ({ plan: currentPlan, navIndex: activeNavIndex, filter: currentFilter }),
    destroy: () => host.destroy(),
  };
}
