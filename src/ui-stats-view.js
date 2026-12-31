import { E, disclosure } from "./ui-dom.js";
import { deriveDailyRows, deriveFactMilestones, jumpToBranchFloor } from "./stats-milestones.js";
import { createStatsRunner as defaultCreateStatsRunner } from "./stats-engine.js";
import {
  localDateKey,
  buildHeatmapMonthMatrix,
  buildDailyReceipt,
} from "./stats-calendar.js";
import {
  listBooks as defaultListBooks,
  fetchBookRows as defaultFetchBookRows,
} from "./library.js";
import {
  splitChatFile,
  normalizeChatFileName,
  normalizeGroupId,
  normalizeCharacterId,
  resolveChatId,
} from "./host-bridge.js";

const viewStates = new WeakMap();
const WEEKDAYS_SUN = ["日", "一", "二", "三", "四", "五", "六"];
const WEEKDAYS_MON = ["一", "二", "三", "四", "五", "六", "日"];

const pad2 = (n) => String(n).padStart(2, "0");

function resolveContext(ui) {
  try {
    if (typeof ui?.liveJournal?.context === "function") {
      return ui.liveJournal.context() ?? null;
    }
    if (typeof ui?.j?.context === "function") {
      return ui.j.context() ?? null;
    }
  } catch {
    return null;
  }
  return ui?.ctx ?? ui?.context ?? null;
}

function getNowMs(deps) {
  if (typeof deps?.nowMs === "function") return deps.nowMs();
  if (Number.isFinite(deps?.nowMs)) return deps.nowMs;
  return Date.now();
}

function isUnknownToken(value) {
  return typeof value === "string" && /^unknown$/i.test(value.trim());
}

function safeSpeakerName(raw) {
  if (raw === null || raw === undefined) return "未命名成员";
  const text = String(raw).trim();
  if (!text || text === "0" || isUnknownToken(text)) return "未命名成员";
  return text;
}

function safeBranchLabel(raw) {
  if (raw === null || raw === undefined) return "当前存档";
  const text = String(raw).trim();
  if (!text || isUnknownToken(text)) return "当前存档";
  return text;
}

function currentBookDescriptor(ctx) {
  const groupId = normalizeGroupId(ctx?.groupId);
  const charId = groupId !== null ? null : normalizeCharacterId(ctx?.characterId);
  const rawChatId = resolveChatId(ctx);
  const chatId = rawChatId ? normalizeChatFileName(rawChatId) : "";
  const isGroup = groupId !== null;
  const avatar = !isGroup && charId !== null ? ctx?.characters?.[charId]?.avatar || "" : "";
  const ownerRef = isGroup ? groupId : avatar || (charId !== null ? charId : "");
  const id = chatId
    ? `${isGroup ? "group" : "character"}:${ownerRef ?? ""}:${chatId}`
    : "__current__";
  const group = isGroup && Array.isArray(ctx?.groups)
    ? ctx.groups.find((g) => String(g?.id) === groupId)
    : null;
  const ch = !isGroup && charId !== null ? ctx?.characters?.[charId] : null;
  const characterName = isGroup
    ? group?.name || ctx?.name2 || "群组存档"
    : ch?.name || ctx?.name2 || "当前存档";
  const title = chatId && !isUnknownToken(chatId) ? chatId : characterName;
  return {
    id,
    kind: isGroup ? "group" : "character",
    title,
    chatId,
    fileName: rawChatId || chatId || "",
    characterId: charId,
    characterName,
    avatar,
    groupId,
    isCurrent: true,
  };
}

function createViewState(nowMs) {
  const d = new Date(nowMs);
  return {
    state: "IDLE",
    committedReport: null,
    branchId: "MERGED",
    sortBy: "date",
    order: "desc",
    includeZeroDays: false,
    runId: 0,
    controller: null,
    runner: null,
    listController: null,
    listPromise: null,
    listedBooks: null,
    listError: "",
    pickerOpen: false,
    selectedIds: new Set(),
    failedFiles: [],
    progress: 0,
    selectedDate: null,
    focusedDate: null,
    year: d.getFullYear(),
    month: d.getMonth() + 1,
    weekStartsMonday: false,
    monthPinned: false,
    currentId: null,
    currentBook: null,
    lastContainer: null,
    lastDeps: null,
  };
}

function ensureState(ui, deps) {
  let st = viewStates.get(ui);
  if (!st) {
    st = createViewState(getNowMs(deps));
    viewStates.set(ui, st);
  }
  const ctx = resolveContext(ui);
  const current = currentBookDescriptor(ctx);
  if (!st.currentId) {
    st.currentId = current.id;
    st.selectedIds.add(current.id);
  } else if (st.currentId !== current.id) {
    const hadOld = st.selectedIds.has(st.currentId);
    st.selectedIds.delete(st.currentId);
    st.currentId = current.id;
    if (hadOld || st.selectedIds.size === 0) st.selectedIds.add(current.id);
  }
  st.currentBook = current;
  return st;
}

function buildSourceId(book, usedIds, fallbackIndex) {
  const raw = book?.title || book?.fileName || book?.chatId || book?.id || `#${fallbackIndex + 1}`;
  let base = String(raw).trim();
  if (!base || isUnknownToken(base)) base = `#${fallbackIndex + 1}`;
  if (!usedIds.has(base)) {
    usedIds.add(base);
    return base;
  }
  const alt = book?.id && !isUnknownToken(String(book.id)) ? String(book.id) : `${base} (${fallbackIndex + 1})`;
  let candidate = alt;
  let n = 2;
  while (usedIds.has(candidate)) candidate = `${alt} (${n++})`;
  usedIds.add(candidate);
  return candidate;
}

function collectSelectedBooks(st) {
  const available = Array.isArray(st.listedBooks) && st.listedBooks.length
    ? st.listedBooks
    : st.currentBook
      ? [st.currentBook]
      : [];
  const selected = available.filter((b) => b && st.selectedIds.has(b.id));
  if (!selected.length && st.currentBook) return [st.currentBook];
  return selected;
}

function buildSources(ctx, books, fetchBookRowsFn) {
  const usedIds = new Set(["MERGED"]);
  return books.map((book, idx) => {
    const id = buildSourceId(book, usedIds, idx);
    if (book.isCurrent) {
      const mainChat = ctx?.chatMetadata?.main_chat;
      return {
        id,
        header: mainChat ? { main_chat: String(mainChat) } : undefined,
        async loadMessages({ signal }) {
          signal?.throwIfAborted?.();
          const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
          // extractFloorSig projects only the current batch, skipping external hidden messages.
          return chat;
        },
      };
    }
    return {
      id,
      async loadMessages({ signal }) {
        signal?.throwIfAborted?.();
        const raw = await fetchBookRowsFn(ctx, book, { signal });
        signal?.throwIfAborted?.();
        if (!Array.isArray(raw)) throw new TypeError("Invalid archive");
        const { chatMetadata, messages } = splitChatFile(raw);
        const mainChat = chatMetadata?.main_chat ?? raw[0]?.main_chat;
        if (mainChat) this.header = { main_chat: String(mainChat) };
        return messages;
      },
    };
  });
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function shiftMonth(year, month, delta) {
  const total = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(total / 12);
  const nextMonth = ((total % 12) + 12) % 12 + 1;
  return { year: nextYear, month: nextMonth };
}

function parseDateKey(dateKey) {
  if (typeof dateKey !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return null;
  return { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) };
}

function formatDateKey(year, month, day) {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function dateKeyBelongsToMonth(dateKey, year, month) {
  const p = parseDateKey(dateKey);
  return !!p && p.year === year && p.month === month;
}

function shiftDateKey(dateKey, deltaDays) {
  const p = parseDateKey(dateKey);
  if (!p) return null;
  const dt = new Date(Date.UTC(p.year, p.month - 1, p.day + deltaDays));
  return formatDateKey(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
}

function formatAverage(value) {
  if (!Number.isFinite(value)) return "暂无数据";
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function formatStreak(report, activeDays) {
  if (!report || !activeDays) return "暂无数据";
  const streak = report.streak;
  if (!streak || typeof streak !== "object") return "暂无数据";
  if (streak.status === "active_today" && Number.isFinite(streak.streak)) {
    return `连续 ${streak.streak} 天`;
  }
  if (streak.status === "pending_today" && Number.isFinite(streak.streak)) {
    return `截至昨日连续 ${streak.streak} 天`;
  }
  if (streak.status === "broken") {
    return "0 天";
  }
  return "暂无数据";
}

function cancelInFlight(st) {
  st.jump?.abort();
  st.runId++;
  const ctrl = st.controller;
  st.controller = null;
  try {
    ctrl?.abort();
  } catch {
    /* ignore abort errors */
  }
  try {
    st.runner?.abort?.();
  } catch {
    /* ignore abort errors */
  }
  const listCtrl = st.listController;
  st.listController = null;
  st.listPromise = null;
  try {
    listCtrl?.abort();
  } catch {
    /* ignore abort errors */
  }
}

export function disposeStatsView(ui) {
  const st = viewStates.get(ui);
  if (!st) return;
  const wasBusy = st.state === "RUNNING" || st.state === "LISTING";
  cancelInFlight(st);
  st.pickerOpen = false;
  if (wasBusy) st.state = "ABORTED";
  if (st.lastContainer) {
    renderStatsInto(ui, st, st.lastContainer, st.lastDeps || {});
  }
}

function loadPickerBooks(ui, st, container, deps) {
  if (st.listedBooks !== null || st.listPromise) return;
  const listBooksFn = deps.listBooks ?? defaultListBooks;
  const ctx = resolveContext(ui);
  const ctrl = new AbortController();
  const runId = st.runId;
  st.listController = ctrl;
  st.listError = "";
  const prevState = st.state;
  if (prevState === "IDLE") st.state = "LISTING";

  const promise = Promise.resolve()
    .then(() => listBooksFn(ctx, { signal: ctrl.signal }))
    .then((books) => {
      if (ctrl.signal.aborted || st.listController !== ctrl || st.runId !== runId) return;
      const list = Array.isArray(books) ? books : [];
      st.listedBooks = list;
      const current = list.find((b) => b?.isCurrent);
      if (current?.id) {
        st.selectedIds.delete(st.currentId);
        st.currentId = current.id;
        st.currentBook = current;
        st.selectedIds.add(current.id);
      }
      st.listError = "";
      st.listController = null;
      st.listPromise = null;
      if (st.state === "LISTING") st.state = "IDLE";
      renderStatsInto(ui, st, container, deps);
    })
    .catch(() => {
      if (ctrl.signal.aborted || st.listController !== ctrl) return;
      st.listError = "无法读取存档列表";
      st.listController = null;
      st.listPromise = null;
      if (st.state === "LISTING") st.state = "IDLE";
      renderStatsInto(ui, st, container, deps);
    });
  st.listPromise = promise;
  renderStatsInto(ui, st, container, deps);
}

function startStatsRun(ui, st, container, deps) {
  const createStatsRunnerFn = deps.createStatsRunner ?? defaultCreateStatsRunner;
  const fetchBookRowsFn = deps.fetchBookRows ?? defaultFetchBookRows;
  const ctx = resolveContext(ui);

  st.runId++;
  const runId = st.runId;
  const prevCtrl = st.controller;
  try {
    prevCtrl?.abort();
  } catch {
    /* ignore */
  }
  const ctrl = new AbortController();
  st.controller = ctrl;
  st.state = "RUNNING";
  st.progress = 0;
  st.failedFiles = [];

  if (!st.runner) st.runner = createStatsRunnerFn();
  const books = collectSelectedBooks(st);
  const sources = buildSources(ctx, books, fetchBookRowsFn);

  let statusEl = null;
  const updateProgress = () => {
    if (st.runId !== runId || ctrl.signal.aborted) return;
    if (statusEl) statusEl.textContent = `已扫描 ${st.progress} 楼`;
  };

  renderStatsInto(ui, st, container, deps);
  statusEl = container.querySelector?.("[role=\"status\"]") ?? null;

  Promise.resolve()
    .then(() =>
      st.runner.run(sources, {
        signal: ctrl.signal,
        nowMs: getNowMs(deps),
        onProgress(p) {
          if (st.runId !== runId || ctrl.signal.aborted) return;
          st.progress = Number(p?.scanned) || 0;
          updateProgress();
        },
      }),
    )
    .then((report) => {
      if (st.runId !== runId || ctrl.signal.aborted || report?.status === "aborted") {
        if (st.runId === runId && st.state === "RUNNING") {
          st.controller = null;
          st.state = "ABORTED";
          renderStatsInto(ui, st, container, deps);
        }
        return;
      }
      st.controller = null;
      if (report?.status === "partial") {
        st.state = "PARTIAL_FAIL";
        st.failedFiles = Array.isArray(report.failedFiles)
          ? report.failedFiles.map((f) => safeBranchLabel(f))
          : [];
        renderStatsInto(ui, st, container, deps);
        return;
      }
      if (report?.status === "complete") {
        st.committedReport = report;
        st.branchId = "MERGED";
        st.targets = new Map(sources.map(({ id }, i) => {
          const book = books[i];
          return [id, { chatFile: book.chatId || book.fileName, groupId: book.groupId, characterId: book.characterId }];
        }));
        st.failedFiles = [];
        st.state = "DONE";
        if (!st.monthPinned && report.maxTs != null) {
          const latestKey = localDateKey(report.maxTs);
          const parsed = parseDateKey(latestKey);
          if (parsed) {
            st.year = parsed.year;
            st.month = parsed.month;
          }
        }
        if (
          st.selectedDate &&
          !Object.prototype.hasOwnProperty.call(report.dailyBuckets ?? {}, st.selectedDate)
        ) {
          st.selectedDate = null;
        }
        renderStatsInto(ui, st, container, deps);
      }
    })
    .catch(() => {
      if (st.runId !== runId || ctrl.signal.aborted) return;
      st.controller = null;
      st.state = "PARTIAL_FAIL";
      st.failedFiles = ["统计执行失败"];
      renderStatsInto(ui, st, container, deps);
    });
}

function clearSessionReport(ui, st, container, deps) {
  cancelInFlight(st);
  try {
    st.runner?.clear?.();
  } catch {
    /* ignore */
  }
  st.committedReport = null;
  st.targets = null;
  st.failedFiles = [];
  st.progress = 0;
  st.selectedDate = null;
  st.focusedDate = null;
  st.monthPinned = false;
  st.state = "IDLE";
  renderStatsInto(ui, st, container, deps);
}

function renderHero(report) {
  const hero = E("div", undefined, "sj-stats-hero");
  const hasCompanion =
    report &&
    Number.isFinite(report.companionDays) &&
    report.minTs !== null &&
    report.minTs !== undefined &&
    Number.isFinite(report.minTs);
  if (hasCompanion) {
    const startKey = localDateKey(report.minTs);
    if (startKey) {
      hero.append(E("strong", `相伴第 ${report.companionDays} 天`));
      hero.append(E("span", startKey));
      return hero;
    }
  }
  hero.append(E("strong", "暂无数据"));
  return hero;
}

function renderMetricGrid(report) {
  const grid = E("div", undefined, "sj-stats-grid");
  const buckets = report?.dailyBuckets && typeof report.dailyBuckets === "object"
    ? report.dailyBuckets
    : null;
  const bucketList = buckets ? Object.values(buckets) : [];
  const activeDays = buckets ? Object.keys(buckets).length : 0;
  let datedFloors = 0;
  for (const b of bucketList) {
    if (Number.isFinite(b?.totalFloors)) datedFloors += b.totalFloors;
  }

  const metrics = [
    [
      "总楼层",
      report && Number.isFinite(report.totalFloors) ? String(report.totalFloors) : "暂无数据",
    ],
    [
      "活跃天数",
      report ? (activeDays > 0 ? String(activeDays) : "暂无数据") : "暂无数据",
    ],
    [
      "活跃日均",
      report && activeDays > 0 ? formatAverage(datedFloors / activeDays) : "暂无数据",
    ],
    [
      "连续天数",
      formatStreak(report, activeDays),
    ],
  ];
  for (const [label, value] of metrics) {
    const cell = E("div");
    cell.append(E("span", label), E("strong", value));
    grid.append(cell);
  }
  return grid;
}

function renderReceipt(st, report) {
  if (!st.selectedDate) return null;
  const buckets = report?.dailyBuckets ?? {};
  const bucket = Object.prototype.hasOwnProperty.call(buckets, st.selectedDate)
    ? buckets[st.selectedDate]
    : undefined;
  const receipt = buildDailyReceipt(st.selectedDate, bucket);
  const wrap = E("section", undefined, "sj-receipt");
  const head = E("div");
  head.append(E("strong", receipt.dateKey));
  head.append(E("span", `${receipt.totalFloors} 楼`));
  if (receipt.firstTimeHHMM && receipt.lastTimeHHMM) {
    head.append(E("span", `${receipt.firstTimeHHMM}–${receipt.lastTimeHHMM}`));
  }
  wrap.append(head);

  wrap.append(E("div", `U ${receipt.userFloors} / C ${receipt.charFloors}`));

  if (receipt.speakers.length > 0) {
    const spDetails = disclosure(wrap, `发言成员（${receipt.speakers.length}）`, false);
    const ul = E("ul");
    for (const sp of receipt.speakers) {
      const role = sp.isUser ? "U" : "C";
      const name = safeSpeakerName(sp.speakerName);
      const floors = Number.isFinite(sp.floors) ? sp.floors : 0;
      const chars = Number.isFinite(sp.visibleChars) ? sp.visibleChars : 0;
      ul.append(E("li", `${role} ${name} · ${floors} 楼 · ${chars} 字`));
    }
    spDetails.append(ul);
  }

  if (receipt.branchRanges.length > 0) {
    const ranges = E("div");
    for (const range of receipt.branchRanges) {
      const branch = safeBranchLabel(range.branchId);
      const text = range.start === range.end
        ? `${branch} #${range.start}`
        : `${branch} #${range.start}–#${range.end}`;
      ranges.append(E("span", text));
    }
    wrap.append(ranges);
  }
  return wrap;
}

function renderHeatmap(ui, st, container, deps, report) {
  const wrap = E("div", undefined, "sj-heatmap");
  const nav = E("div");
  const prevBtn = E("button", "上一月");
  prevBtn.type = "button";
  prevBtn.onclick = () => {
    const next = shiftMonth(st.year, st.month, -1);
    st.year = next.year;
    st.month = next.month;
    st.monthPinned = true;
    st.focusedDate = formatDateKey(st.year, st.month, 1);
    renderStatsInto(ui, st, container, deps);
  };

  const monthLabel = E("span", `${st.year}-${pad2(st.month)}`);

  const nextBtn = E("button", "下一月");
  nextBtn.type = "button";
  nextBtn.onclick = () => {
    const next = shiftMonth(st.year, st.month, 1);
    st.year = next.year;
    st.month = next.month;
    st.monthPinned = true;
    st.focusedDate = formatDateKey(st.year, st.month, 1);
    renderStatsInto(ui, st, container, deps);
  };

  const weekBtn = E("button", st.weekStartsMonday ? "周一始" : "周日始");
  weekBtn.type = "button";
  weekBtn.setAttribute("aria-pressed", st.weekStartsMonday ? "true" : "false");
  weekBtn.onclick = () => {
    st.weekStartsMonday = !st.weekStartsMonday;
    renderStatsInto(ui, st, container, deps);
  };

  nav.append(prevBtn, monthLabel, nextBtn, weekBtn);
  wrap.append(nav);

  const grid = E("div");
  grid.setAttribute("role", "grid");

  const headerRow = E("div");
  headerRow.setAttribute("role", "row");
  const labels = st.weekStartsMonday ? WEEKDAYS_MON : WEEKDAYS_SUN;
  for (const label of labels) {
    const cell = E("span", label);
    cell.setAttribute("role", "columnheader");
    headerRow.append(cell);
  }
  grid.append(headerRow);

  const buckets = report?.dailyBuckets ?? {};
  const matrix = buildHeatmapMonthMatrix(buckets, st.year, st.month, {
    weekStartsMonday: st.weekStartsMonday,
  });

  const activeDate = dateKeyBelongsToMonth(st.focusedDate, st.year, st.month)
    ? st.focusedDate
    : dateKeyBelongsToMonth(st.selectedDate, st.year, st.month)
      ? st.selectedDate
      : formatDateKey(st.year, st.month, 1);
  st.focusedDate = activeDate;

  const cellButtons = new Map();

  const moveFocusTo = (targetKey, targetYear = st.year, targetMonth = st.month) => {
    st.focusedDate = targetKey;
    if (targetYear !== st.year || targetMonth !== st.month) {
      st.year = targetYear;
      st.month = targetMonth;
      st.monthPinned = true;
      renderStatsInto(ui, st, container, deps);
      const nextGrid = container.querySelector?.(".sj-heatmap");
      const target = nextGrid?.querySelector?.(`[data-date="${targetKey}"]`);
      target?.focus?.();
      return;
    }
    for (const [key, btn] of cellButtons.entries()) {
      btn.tabIndex = key === targetKey ? 0 : -1;
    }
    cellButtons.get(targetKey)?.focus?.();
  };

  for (const row of matrix) {
    const rowEl = E("div");
    rowEl.setAttribute("role", "row");
    const validInRow = row.filter(Boolean);
    for (const cell of row) {
      if (!cell) {
        const empty = E("span");
        empty.setAttribute("role", "gridcell");
        empty.setAttribute("aria-hidden", "true");
        rowEl.append(empty);
        continue;
      }
      const dayNum = Number(cell.dateKey.slice(8, 10));
      const lvl = Math.max(0, Math.min(4, Math.trunc(Number(cell.level) || 0)));
      const isSelected = st.selectedDate === cell.dateKey;
      const btn = E("button", String(dayNum), "sj-hm-cell");
      btn.type = "button";
      btn.setAttribute("role", "gridcell");
      btn.dataset.lvl = String(lvl);
      btn.style?.setProperty("--sj-hm-o", [".12", ".34", ".58", ".80", "1"][lvl]);
      btn.dataset.date = cell.dateKey;
      btn.setAttribute(
        "aria-label",
        cell.totalFloors > 0 ? `${cell.dateKey}，${cell.totalFloors} 楼` : `${cell.dateKey}，无记录`,
      );
      btn.setAttribute("aria-pressed", isSelected ? "true" : "false");
      btn.tabIndex = cell.dateKey === activeDate ? 0 : -1;
      btn.onclick = () => {
        st.selectedDate = cell.dateKey;
        st.focusedDate = cell.dateKey;
        renderStatsInto(ui, st, container, deps);
      };
      btn.onkeydown = (event) => {
        const key = event?.key;
        if (!key) return;
        let nextKey = null;
        if (key === "ArrowLeft") nextKey = shiftDateKey(cell.dateKey, -1);
        else if (key === "ArrowRight") nextKey = shiftDateKey(cell.dateKey, 1);
        else if (key === "ArrowUp") nextKey = shiftDateKey(cell.dateKey, -7);
        else if (key === "ArrowDown") nextKey = shiftDateKey(cell.dateKey, 7);
        else if (key === "Home") nextKey = validInRow[0]?.dateKey ?? cell.dateKey;
        else if (key === "End") nextKey = validInRow.at(-1)?.dateKey ?? cell.dateKey;
        else if (key === "PageUp" || key === "PageDown") {
          const shifted = shiftMonth(st.year, st.month, key === "PageUp" ? -1 : 1);
          const clampedDay = Math.min(dayNum, daysInMonth(shifted.year, shifted.month));
          nextKey = formatDateKey(shifted.year, shifted.month, clampedDay);
        } else {
          return;
        }
        event.preventDefault?.();
        const parsed = parseDateKey(nextKey);
        if (!parsed) return;
        moveFocusTo(nextKey, parsed.year, parsed.month);
      };
      cellButtons.set(cell.dateKey, btn);
      rowEl.append(btn);
    }
    grid.append(rowEl);
  }
  wrap.append(grid);
  return wrap;
}

function renderPicker(ui, st, container, deps) {
  const details = disclosure(container, "包含其他存档/分支", st.pickerOpen, "sj-stats-picker");
  const books = Array.isArray(st.listedBooks) ? st.listedBooks : null;

  if (st.listPromise) {
    details.append(E("div", "正在读取存档列表…"));
  } else if (st.listError) {
    const errRow = E("div");
    errRow.append(E("span", st.listError));
    const retry = E("button", "重试");
    retry.type = "button";
    retry.onclick = () => {
      st.listError = "";
      loadPickerBooks(ui, st, container, deps);
    };
    errRow.append(retry);
    details.append(errRow);
  } else if (books) {
    const list = E("div");
    for (const book of books) {
      const label = E("label");
      const input = E("input");
      input.type = "checkbox";
      input.checked = st.selectedIds.has(book.id);
      input.onchange = () => {
        if (input.checked) st.selectedIds.add(book.id);
        else st.selectedIds.delete(book.id);
      };
      const baseTitle = safeBranchLabel(book.title || book.fileName || book.chatId || book.id);
      label.append(input, E("span", book.isCurrent ? `${baseTitle}（当前）` : baseTitle));
      list.append(label);
    }
    details.append(list);
  }

  const onToggle = () => {
    const opened = !!details.open;
    st.pickerOpen = opened;
    if (!opened) {
      st.listError = "";
      return;
    }
    if (opened && st.listedBooks === null && !st.listPromise && !st.listError) {
      loadPickerBooks(ui, st, container, deps);
    }
  };
  details.addEventListener?.("toggle", onToggle);
  return details;
}

function selector(label, options, value, change) {
  const el = E("select");
  el.setAttribute("aria-label", label);
  for (const [key, text] of options) {
    const option = E("option", text);
    option.value = key;
    el.append(option);
  }
  el.value = value;
  el.onchange = () => change(el.value);
  return el;
}

function renderFacts(ui, st, container) {
  const report = st.committedReport;
  const daily = disclosure(container, "每日明细", true);
  const controls = E("div", undefined, "sj-daily");
  const list = E("div");
  const draw = () => {
    const rows = deriveDailyRows(report, st);
    list.replaceChildren?.();
    if (!rows.length) list.append(E("span", "暂无数据"));
    let offset = 0;
    const more = E("button", "更多日期");
    more.type = "button";
    const batch = () => {
      more.remove?.();
      for (const row of rows.slice(offset, offset + 31)) {
        list.append(E("div", `${row.dateKey} · ${row.totalFloors} 楼 · ${row.visibleChars} 字`));
      }
      offset += 31;
      if (offset < rows.length) list.append(more);
    };
    more.onclick = batch;
    batch();
  };
  const label = E("label");
  const zero = E("input");
  zero.type = "checkbox";
  zero.checked = st.includeZeroDays;
  zero.onchange = () => { st.includeZeroDays = zero.checked; draw(); };
  label.append(zero, "显示零聊天日");
  controls.append(
    selector("排序", [["date", "日期"], ["floors", "楼层"], ["chars", "字数"]], st.sortBy,
      value => { st.sortBy = value; draw(); }),
    selector("顺序", [["asc", "升序"], ["desc", "降序"]], st.order,
      value => { st.order = value; draw(); }), label);
  daily.append(controls, list);
  draw();

  const facts = disclosure(container, "客观里程碑", true);
  const notice = E("div");
  notice.setAttribute("role", "status");
  facts.append(notice);
  const items = deriveFactMilestones(report, st.branchId);
  if (!items.length) notice.textContent = "暂无数据";
  for (const item of items) {
    const title = {
      first: "首条有效对话",
      floors: `第 ${item.floors} 楼`,
      peak: `最活跃单日 ${item.dateKey} · ${item.floors} 楼`,
      streak: `最长连续活跃 ${item.start} 至 ${item.end} · ${item.days} 天`,
    }[item.type];
    const name = safeBranchLabel(report.perBranch[item.branchId].label);
    const button = E("button", `${title} · ${name} · #${item.rawFloor}`);
    button.type = "button";
    button.onclick = async () => {
      st.jump?.abort();
      const ctrl = st.jump = new AbortController();
      notice.textContent = "正在定位…";
      try {
        await jumpToBranchFloor(resolveContext(ui), {
          ...st.targets.get(item.branchId), rawFloor: item.rawFloor,
        }, { signal: ctrl.signal });
        notice.textContent = "";
        if (!ctrl.signal.aborted) ui.close?.();
      } catch {
        if (!ctrl.signal.aborted) notice.textContent = "无法定位，请打开对应存档后重试。";
      }
    };
    facts.append(button);
  }
}

function renderStatsInto(ui, st, container, deps) {
  st.lastContainer = container;
  st.lastDeps = deps;
  container.replaceChildren?.();
  if (!container.replaceChildren && "innerHTML" in container) container.innerHTML = "";

  // Action row
  const actions = E("div");
  const startBtn = E("button", "开始统计");
  startBtn.type = "button";
  startBtn.disabled = st.state === "RUNNING";
  startBtn.onclick = () => startStatsRun(ui, st, container, deps);
  actions.append(startBtn);

  if (st.state === "RUNNING") {
    const cancelBtn = E("button", "取消");
    cancelBtn.type = "button";
    cancelBtn.onclick = () => {
      cancelInFlight(st);
      st.state = "ABORTED";
      renderStatsInto(ui, st, container, deps);
    };
    actions.append(cancelBtn);
  }

  const clearBtn = E("button", "清除本次会话报告");
  clearBtn.type = "button";
  clearBtn.disabled = !st.committedReport && !st.failedFiles.length && st.state !== "RUNNING";
  clearBtn.onclick = () => clearSessionReport(ui, st, container, deps);
  actions.append(clearBtn);
  container.append(actions);

  // Inline status / partial failure banner
  const status = E("div");
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  if (st.state === "RUNNING") {
    status.textContent = st.progress > 0 ? `已扫描 ${st.progress} 楼` : "正在统计…";
  } else if (st.state === "ABORTED") {
    status.textContent = "已取消";
  } else if (st.state === "PARTIAL_FAIL") {
    const names = st.failedFiles.length ? st.failedFiles.join("、") : "部分存档";
    status.append(E("span", `部分存档读取失败：${names}`));
    const retryBtn = E("button", "重试");
    retryBtn.type = "button";
    retryBtn.onclick = () => startStatsRun(ui, st, container, deps);
    status.append(retryBtn);
  }
  container.append(status);

  // Zero-prefetch archive/branch picker
  renderPicker(ui, st, container, deps);

  // Hero & 4-metric grid
  const merged = st.committedReport;
  const branch = merged?.perBranch?.[st.branchId];
  const report = branch ? { ...branch.totals, ...branch } : merged;
  if (merged?.perBranch) {
    const choices = Object.entries(merged.perBranch).map(([id, b]) => [id, "逐档 · " + safeBranchLabel(b.label)]);
    container.append(selector("合并 / 逐档", [["MERGED", "合并"], ...choices], st.branchId, id => {
      st.branchId = id;
      st.selectedDate = st.focusedDate = null;
      const ts = id === "MERGED" ? merged.maxTs : merged.perBranch[id].totals.maxTs;
      const date = parseDateKey(localDateKey(ts));
      if (date) { st.year = date.year; st.month = date.month; }
      renderStatsInto(ui, st, container, deps);
    }));
  }
  container.append(renderHero(report));
  container.append(renderMetricGrid(report));

  // 7-column accessible heatmap
  container.append(renderHeatmap(ui, st, container, deps, report));

  // Daily zero-body receipt
  const receipt = renderReceipt(st, report);
  if (receipt) container.append(receipt);
  if (merged?.perBranch) renderFacts(ui, st, container);
}

export function renderStatsView(ui, container, deps = {}) {
  const st = ensureState(ui, deps);
  renderStatsInto(ui, st, container, deps);
}
