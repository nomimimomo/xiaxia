// Pure native ES module for v1.7 long-story reading index, chunked month window,
// relative scroll anchor capture/restore, and one-way drill-down navigation stack.

const PIN_VISIBLE_CLASS = "sj-pin-visible";
const VALID_LEVELS = new Set(["year", "month", "day", "source", "search"]);

function isValidCalendarDate(yearStr, monthStr, dayStr) {
  const y = Number(yearStr);
  if (!Number.isInteger(y) || y < 1000 || y > 9999) return false;
  if (monthStr === undefined) return true;
  const m = Number(monthStr);
  if (!Number.isInteger(m) || m < 1 || m > 12) return false;
  if (dayStr === undefined) return true;
  const d = Number(dayStr);
  if (!Number.isInteger(d) || d < 1) return false;
  const maxDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= maxDay;
}

function extractEntryId(entry, fallbackIndex) {
  if (!entry || typeof entry !== "object") return String(fallbackIndex);
  const candidate =
    entry.id ??
    entry.value?.id ??
    entry.item?.id ??
    entry.sourceId ??
    entry.value?.sourceId;
  if (candidate !== undefined && candidate !== null && String(candidate) !== "") {
    return String(candidate);
  }
  return String(fallbackIndex);
}

function extractRawDate(entry) {
  if (!entry || typeof entry !== "object") return "";
  const inner = entry.value && typeof entry.value === "object" ? entry.value : entry;
  const dateObj =
    entry.date && typeof entry.date === "object"
      ? entry.date
      : inner.date && typeof inner.date === "object"
        ? inner.date
        : null;
  if (dateObj && (dateObj.conflict || dateObj.anchorInvalid)) return "";

  const raw =
    typeof entry.date === "string"
      ? entry.date
      : typeof dateObj?.value === "string"
        ? dateObj.value
        : typeof entry.storyDate === "string"
          ? entry.storyDate
          : typeof inner.storyDate === "string"
            ? inner.storyDate
            : typeof entry.period === "string"
              ? entry.period
              : typeof inner.period === "string"
                ? inner.period
                : "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") return "";
  return trimmed;
}

function parseDateParts(rawDate) {
  if (!rawDate) return null;
  const match = /^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(rawDate);
  if (!match) return null;
  const [, year, month, day] = match;
  if (!isValidCalendarDate(year, month, day)) return null;
  return { year, month: month ?? null, day: day ?? null };
}

/**
 * Single-pass O(N) index over journal entries.
 * Preserves input order in orderedIds and unknownIds; never emits "unknown" keys.
 */
export function buildJournalIndex(entries) {
  const years = new Map();
  const byId = new Map();
  const orderedIds = [];
  const unknownIds = [];

  if (!entries || typeof entries[Symbol.iterator] !== "function") {
    return { years, byId, orderedIds, unknownIds };
  }

  let idx = 0;
  for (const entry of entries) {
    const id = extractEntryId(entry, idx++);
    byId.set(id, entry);
    orderedIds.push(id);

    const parts = parseDateParts(extractRawDate(entry));
    if (!parts) {
      unknownIds.push(id);
      continue;
    }

    const yearKey = parts.year;
    let yearNode = years.get(yearKey);
    if (!yearNode) {
      yearNode = {
        year: yearKey,
        count: 0,
        months: new Map(),
        entryIds: [],
      };
      years.set(yearKey, yearNode);
    }
    yearNode.count += 1;
    yearNode.entryIds.push(id);

    if (!parts.month) continue;

    const monthKey = `${parts.year}-${parts.month}`;
    let monthNode = yearNode.months.get(monthKey);
    if (!monthNode) {
      monthNode = {
        month: parts.month,
        count: 0,
        days: new Map(),
        entryIds: [],
      };
      yearNode.months.set(monthKey, monthNode);
    }
    monthNode.count += 1;
    monthNode.entryIds.push(id);

    if (!parts.day) continue;

    const dayKey = `${parts.year}-${parts.month}-${parts.day}`;
    let dayList = monthNode.days.get(dayKey);
    if (!dayList) {
      dayList = [];
      monthNode.days.set(dayKey, dayList);
    }
    dayList.push(id);
  }

  return { years, byId, orderedIds, unknownIds };
}

/**
 * Slices a month's entryIds into a bounded window around anchorIndex.
 * Direct pass-through when entryIds.length <= directThreshold; otherwise
 * at most maxChunks * chunkSize items (default <= 90).
 */
export function sliceMonthWindow(
  entryIds,
  anchorIndex = 0,
  { chunkSize = 30, maxChunks = 3, directThreshold = 100 } = {},
) {
  const list = Array.isArray(entryIds) ? entryIds : [];
  const safeChunkSize = Math.max(1, Math.floor(Number(chunkSize) || 30));
  const safeMaxChunks = Math.max(1, Math.floor(Number(maxChunks) || 3));
  const safeThreshold = Math.max(0, Math.floor(Number(directThreshold) ?? 100));

  if (list.length <= safeThreshold) {
    return {
      chunked: false,
      chunkIndex: 0,
      startChunk: 0,
      endChunk: list.length ? 0 : -1,
      totalChunks: list.length ? 1 : 0,
      start: 0,
      end: list.length,
      ids: list.slice(),
      hasPrev: false,
      hasNext: false,
      chunkSize: safeChunkSize,
      maxChunks: safeMaxChunks,
      directThreshold: safeThreshold,
    };
  }

  const totalChunks = Math.ceil(list.length / safeChunkSize);
  const clampedAnchor = Math.max(
    0,
    Math.min(list.length - 1, Math.floor(Number(anchorIndex) || 0)),
  );
  const chunkIndex = Math.floor(clampedAnchor / safeChunkSize);
  const windowChunks = Math.min(safeMaxChunks, totalChunks);
  const halfBefore = Math.floor((windowChunks - 1) / 2);

  let startChunk = chunkIndex - halfBefore;
  let endChunk = startChunk + windowChunks - 1;
  if (startChunk < 0) {
    startChunk = 0;
    endChunk = windowChunks - 1;
  } else if (endChunk >= totalChunks) {
    endChunk = totalChunks - 1;
    startChunk = Math.max(0, endChunk - windowChunks + 1);
  }

  const start = startChunk * safeChunkSize;
  const end = Math.min(list.length, (endChunk + 1) * safeChunkSize);

  return {
    chunked: true,
    chunkIndex,
    startChunk,
    endChunk,
    totalChunks,
    start,
    end,
    ids: list.slice(start, end),
    hasPrev: startChunk > 0,
    hasNext: endChunk < totalChunks - 1,
    chunkSize: safeChunkSize,
    maxChunks: safeMaxChunks,
    directThreshold: safeThreshold,
  };
}

/**
 * Shifts an active chunked month window by one chunk in direction ("prev" | "next").
 */
export function shiftMonthWindow(state, entryIds, direction) {
  if (!state || !state.chunked || !Array.isArray(entryIds) || entryIds.length === 0) {
    return state;
  }
  const chunkSize = Math.max(1, Math.floor(Number(state.chunkSize) || 30));
  const maxChunks = Math.max(1, Math.floor(Number(state.maxChunks) || 3));
  const directThreshold = Math.max(0, Math.floor(Number(state.directThreshold) ?? 100));
  const totalChunks = Math.ceil(entryIds.length / chunkSize);
  const windowChunks = Math.min(maxChunks, totalChunks);

  let startChunk = state.startChunk;
  let endChunk = state.endChunk;
  let chunkIndex = state.chunkIndex;

  if (direction === "prev") {
    if (startChunk <= 0) return state;
    startChunk = startChunk - 1;
    endChunk = Math.min(totalChunks - 1, startChunk + windowChunks - 1);
    chunkIndex = Math.max(startChunk, Math.min(endChunk, chunkIndex - 1));
  } else if (direction === "next") {
    if (endChunk >= totalChunks - 1) return state;
    endChunk = endChunk + 1;
    startChunk = Math.max(0, endChunk - windowChunks + 1);
    chunkIndex = Math.max(startChunk, Math.min(endChunk, chunkIndex + 1));
  } else {
    return state;
  }

  const start = startChunk * chunkSize;
  const end = Math.min(entryIds.length, (endChunk + 1) * chunkSize);

  return {
    chunked: true,
    chunkIndex,
    startChunk,
    endChunk,
    totalChunks,
    start,
    end,
    ids: entryIds.slice(start, end),
    hasPrev: startChunk > 0,
    hasNext: endChunk < totalChunks - 1,
    chunkSize,
    maxChunks,
    directThreshold,
  };
}

function readCardEntryId(el) {
  if (!el) return "";
  if (el.dataset?.entryId) return String(el.dataset.entryId);
  const attr = el.getAttribute?.("data-entry-id");
  if (attr) return String(attr);
  if (el.dataset?.id) return String(el.dataset.id);
  const idAttr = el.getAttribute?.("data-id");
  if (idAttr) return String(idAttr);
  return el.id ? String(el.id) : "";
}

/**
 * Captures the first visible card relative to scrollEl's top edge.
 */
export function captureAnchor(scrollEl, cardEls, { chunkIndex = 0 } = {}) {
  if (!scrollEl || typeof scrollEl.getBoundingClientRect !== "function") {
    return null;
  }
  const containerRect = scrollEl.getBoundingClientRect();
  const fallbackScrollTop = Number(scrollEl.scrollTop) || 0;
  const cards = cardEls ? Array.from(cardEls) : [];

  for (const el of cards) {
    if (!el || typeof el.getBoundingClientRect !== "function") continue;
    const rect = el.getBoundingClientRect();
    if (rect.bottom > containerRect.top) {
      return {
        entryId: readCardEntryId(el),
        offsetY: rect.top - containerRect.top,
        chunkIndex,
        fallbackScrollTop,
      };
    }
  }

  return {
    entryId: "",
    offsetY: 0,
    chunkIndex,
    fallbackScrollTop,
  };
}

function collectPinnedCards(targetEl, entryId, neighborCards) {
  const pinned = new Set([targetEl]);
  if (typeof neighborCards === "function") {
    const res = neighborCards(targetEl, entryId);
    if (res && typeof res[Symbol.iterator] === "function") {
      for (const el of res) {
        if (el) pinned.add(el);
      }
    }
    return Array.from(pinned);
  }
  if (Array.isArray(neighborCards)) {
    const idx = neighborCards.indexOf(targetEl);
    if (idx !== -1) {
      const from = Math.max(0, idx - 2);
      const to = Math.min(neighborCards.length - 1, idx + 2);
      for (let i = from; i <= to; i += 1) {
        if (neighborCards[i]) pinned.add(neighborCards[i]);
      }
    } else {
      for (const el of neighborCards) {
        if (el) pinned.add(el);
      }
    }
    return Array.from(pinned);
  }

  let prev = targetEl.previousElementSibling;
  for (let i = 0; i < 2 && prev; i += 1) {
    pinned.add(prev);
    prev = prev.previousElementSibling;
  }
  let next = targetEl.nextElementSibling;
  for (let i = 0; i < 2 && next; i += 1) {
    pinned.add(next);
    next = next.nextElementSibling;
  }
  return Array.from(pinned);
}

/**
 * Restores scrollEl so that anchor's target card sits back at anchor.offsetY.
 * Temporarily pins target + 2 neighbor cards on each side with .sj-pin-visible
 * and disables CSS overflowAnchor during measurement & adjustment.
 */
export function restoreAnchor(scrollEl, anchor, { findCard, neighborCards } = {}) {
  if (!scrollEl || !anchor) {
    return { restored: false, delta: 0 };
  }

  let targetEl = null;
  if (anchor.entryId) {
    if (typeof findCard === "function") {
      targetEl = findCard(anchor.entryId);
    } else if (typeof scrollEl.querySelector === "function") {
      targetEl = scrollEl.querySelector(`[data-entry-id="${anchor.entryId}"]`);
    }
  }

  if (!targetEl || typeof targetEl.getBoundingClientRect !== "function") {
    if (Number.isFinite(anchor.fallbackScrollTop)) {
      const prev = Number(scrollEl.scrollTop) || 0;
      scrollEl.scrollTop = anchor.fallbackScrollTop;
      return { restored: false, delta: (Number(scrollEl.scrollTop) || 0) - prev };
    }
    return { restored: false, delta: 0 };
  }

  const pinned = collectPinnedCards(targetEl, anchor.entryId, neighborCards);
  const addedClass = [];
  for (const el of pinned) {
    if (el?.classList && typeof el.classList.add === "function") {
      const alreadyHas =
        typeof el.classList.contains === "function"
          ? el.classList.contains(PIN_VISIBLE_CLASS)
          : false;
      if (!alreadyHas) {
        el.classList.add(PIN_VISIBLE_CLASS);
        addedClass.push(el);
      }
    }
  }

  const hasStyle = Boolean(scrollEl.style && typeof scrollEl.style === "object");
  const prevOverflowAnchor = hasStyle ? (scrollEl.style.overflowAnchor ?? "") : "";
  if (hasStyle) {
    scrollEl.style.overflowAnchor = "none";
  }

  try {
    const containerRect = scrollEl.getBoundingClientRect();
    const elRect = targetEl.getBoundingClientRect();
    const delta = elRect.top - containerRect.top - anchor.offsetY;
    scrollEl.scrollTop = (Number(scrollEl.scrollTop) || 0) + delta;
    return { restored: true, delta };
  } finally {
    if (hasStyle) {
      scrollEl.style.overflowAnchor = prevOverflowAnchor;
    }
    for (const el of addedClass) {
      el.classList?.remove?.(PIN_VISIBLE_CLASS);
    }
  }
}

/**
 * Guards scroll position when prepending content above the current viewport.
 * Disables overflowAnchor, runs insertFn, compensates scrollTop by scrollHeight delta.
 */
export function prependWithAnchorGuard(scrollEl, insertFn) {
  if (!scrollEl || typeof insertFn !== "function") {
    return { deltaHeight: 0, result: undefined };
  }
  const hasStyle = Boolean(scrollEl.style && typeof scrollEl.style === "object");
  const prevOverflowAnchor = hasStyle ? (scrollEl.style.overflowAnchor ?? "") : "";
  if (hasStyle) {
    scrollEl.style.overflowAnchor = "none";
  }

  const beforeHeight = Number(scrollEl.scrollHeight) || 0;
  try {
    const result = insertFn();
    const afterHeight = Number(scrollEl.scrollHeight) || 0;
    const deltaHeight = afterHeight - beforeHeight;
    if (deltaHeight !== 0) {
      scrollEl.scrollTop = (Number(scrollEl.scrollTop) || 0) + deltaHeight;
    }
    return { deltaHeight, result };
  } finally {
    if (hasStyle) {
      scrollEl.style.overflowAnchor = prevOverflowAnchor;
    }
  }
}

/**
 * Toggles inert on the underlying base container when an overlay is active,
 * preserving layout and scroll position (never sets display: none).
 */
export function applyOverlayInert(baseEl, overlayActive) {
  const active = Boolean(overlayActive);
  if (!baseEl) return active;
  baseEl.inert = active;
  if (active) {
    baseEl.setAttribute?.("inert", "");
    baseEl.setAttribute?.("aria-hidden", "true");
  } else {
    baseEl.removeAttribute?.("inert");
    baseEl.removeAttribute?.("aria-hidden");
  }
  return active;
}

/**
 * Read-only extraction of a floor directly from in-memory chat[mesId].
 * Does not touch #chat DOM and never mutates chat or mes.
 */
export function readFloorFromMemory(chat, mesId) {
  if (!Array.isArray(chat)) return null;
  const index = Number(mesId);
  if (!Number.isInteger(index) || index < 0 || index >= chat.length) return null;
  const msg = chat[index];
  if (!msg || typeof msg !== "object") return null;

  return Object.freeze({
    mesId: index,
    name: typeof msg.name === "string" ? msg.name : "",
    isUser: Boolean(msg.is_user),
    isSystem: Boolean(msg.is_system),
    mes: typeof msg.mes === "string" ? msg.mes : "",
    sendDate: typeof msg.send_date === "string" ? msg.send_date : "",
  });
}

function appendBreadcrumbSegment(parts, segment) {
  if (!segment || segment.toLowerCase() === "unknown") return;
  if (parts[parts.length - 1] !== segment) {
    parts.push(segment);
  }
}

/**
 * One-way drill-down navigation stack with persistent expandedEntryIds set.
 */
export function createNavStack() {
  const frames = [];
  const expandedEntryIds = new Set();

  function push(frame) {
    if (!frame || typeof frame !== "object") {
      throw new TypeError("Navigation frame must be an object");
    }
    if (!VALID_LEVELS.has(frame.level)) {
      throw new TypeError(`Unsupported navigation level: ${String(frame.level)}`);
    }
    const normalized = {
      level: frame.level,
      key: frame.key == null ? "" : String(frame.key),
      mode: frame.mode === "overlay" ? "overlay" : "replace",
      anchor: frame.anchor ?? null,
    };
    frames.push(normalized);
    return normalized;
  }

  function pop() {
    return frames.length ? frames.pop() : null;
  }

  function current() {
    return frames.length ? frames[frames.length - 1] : null;
  }

  function baseFrame() {
    for (let i = frames.length - 1; i >= 0; i -= 1) {
      if (frames[i].mode !== "overlay") return frames[i];
    }
    return null;
  }

  function breadcrumb() {
    const parts = [];
    for (const frame of frames) {
      const key = frame.key.trim();
      if (frame.level === "year") {
        appendBreadcrumbSegment(parts, key);
      } else if (frame.level === "month") {
        const m = /^(\d{4})-(\d{2})$/.exec(key);
        if (m) {
          appendBreadcrumbSegment(parts, m[1]);
          appendBreadcrumbSegment(parts, m[2]);
        } else {
          appendBreadcrumbSegment(parts, key);
        }
      } else if (frame.level === "day") {
        const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
        if (d) {
          const n = parts.length;
          if (n >= 2 && parts[n - 2] === d[1] && parts[n - 1] === d[2]) {
            appendBreadcrumbSegment(parts, d[3]);
          } else if (n >= 1 && parts[n - 1] === d[1]) {
            appendBreadcrumbSegment(parts, d[2]);
            appendBreadcrumbSegment(parts, d[3]);
          } else {
            appendBreadcrumbSegment(parts, d[1]);
            appendBreadcrumbSegment(parts, d[2]);
            appendBreadcrumbSegment(parts, d[3]);
          }
        } else {
          appendBreadcrumbSegment(parts, key);
        }
      } else if (frame.level === "source") {
        const label = key ? `#${key.replace(/^#/, "")}` : "原文";
        appendBreadcrumbSegment(parts, label);
      } else if (frame.level === "search") {
        const label = key ? `搜索:${key}` : "搜索";
        appendBreadcrumbSegment(parts, label);
      }
    }
    return parts.join(" / ");
  }

  return {
    expandedEntryIds,
    push,
    pop,
    current,
    baseFrame,
    breadcrumb,
    applyOverlayInert,
    readFloorFromMemory,
  };
}
