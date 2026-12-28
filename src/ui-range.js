// Paginated, filterable turn/floor range selector for long chats (1000+ floors).
import { E, disclosure } from "./ui-dom.js";

export const RANGE_PAGE_SIZE = 40;

export function filterTurnChunks(chunks = [], status = "all") {
  if (!Array.isArray(chunks)) return [];
  if (status === "pending") {
    return chunks.filter((c) => !c.excluded && (c.status === "pending" || c.pendingCount > 0));
  }
  if (status === "done") {
    return chunks.filter((c) => c.status === "done");
  }
  if (status === "failed") {
    return chunks.filter((c) => c.status === "failed");
  }
  if (status === "excluded") return chunks.filter((c) => c.excluded);
  return chunks;
}

export function matchRangeChunks(chunks = [], fromVal, toVal, mode = "floor") {
  const a = Number.parseInt(String(fromVal ?? "").trim(), 10);
  const b = Number.parseInt(String(toVal ?? "").trim(), 10);
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a) {
    throw Error(
      mode === "turn"
        ? "请输入有效的起始与结束回合号（从 1 开始且起始不大于结束）"
        : "请输入有效的起始与结束楼层号（从 0 开始且起始不大于结束）",
    );
  }
  if (mode === "turn") {
    if (a < 1) throw Error("回合号从 1 开始");
    return chunks.filter((_, idx) => idx + 1 >= a && idx + 1 <= b);
  }
  return chunks.filter((c) => c.endIndex >= a && c.startIndex <= b);
}

export function paginateChunks(chunks = [], page = 1, pageSize = RANGE_PAGE_SIZE) {
  const size = Math.max(1, Math.min(50, Number(pageSize) || RANGE_PAGE_SIZE));
  const totalPages = Math.max(1, Math.ceil(chunks.length / size));
  const currentPage = Math.max(1, Math.min(totalPages, Number(page) || 1));
  const start = (currentPage - 1) * size;
  return {
    items: chunks.slice(start, start + size),
    page: currentPage,
    totalPages,
    pageSize: size,
    totalItems: chunks.length,
    startOffset: start,
  };
}

export function renderRangeControls(ui, parent, chunks, callbacks = {}) {
  ui.turnFilter ??= "all";
  ui.turnPage ??= 1;
  ui.turnRangeMode ??= "floor";
  ui.turnRangeFrom ??= "";
  ui.turnRangeTo ??= "";

  const counts = {
    all: chunks.length,
    pending: filterTurnChunks(chunks, "pending").length,
    done: chunks.filter((c) => c.status === "done").length,
    failed: chunks.filter((c) => c.status === "failed").length,
    excluded: chunks.filter((c) => c.excluded).length,
  };

  // Status filter chips
  const filterBar = E("div", undefined, "sj-filter-bar");
  for (const [key, label] of [
    ["all", `全部 (${counts.all})`],
    ["pending", `待整理 (${counts.pending})`],
    ["done", `已整理 (${counts.done})`],
    ["failed", `失败 (${counts.failed})`],
    ["excluded", `已忽略 (${counts.excluded})`],
  ]) {
    const chip = ui.button(filterBar, label, () => {
      ui.turnFilter = key;
      ui.turnPage = 1;
      ui.render();
    });
    chip.className =
      ui.turnFilter === key ? "sj-range-chip sj-active" : "sj-range-chip";
  }
  parent.append(filterBar);

  // Range quick select / deselect / jump bar
  const rangeBox = disclosure(parent, "按楼层/回合区间选择", false, "", "tasks:range-select");
  const rangeBar = E("div", undefined, "sj-range-bar");
  const modeSel = E("select");
  modeSel.className = "sj-range-mode";
  modeSel.setAttribute("aria-label", "区间单位");
  for (const [v, t] of [
    ["floor", "按楼层号"],
    ["turn", "按回合号"],
  ]) {
    const o = E("option", t);
    o.value = v;
    modeSel.append(o);
  }
  modeSel.value = ui.turnRangeMode;
  modeSel.onchange = () => {
    ui.turnRangeMode = modeSel.value;
    fromInp.min = toInp.min = ui.turnRangeMode === "turn" ? "1" : "0";
    fromInp.placeholder = ui.turnRangeMode === "turn" ? "起(1)" : "起(0)";
    toInp.placeholder = ui.turnRangeMode === "turn" ? `止(${chunks.length})` : "止楼层";
  };

  const fromInp = E("input");
  fromInp.type = "number";
  fromInp.min = ui.turnRangeMode === "turn" ? "1" : "0";
  fromInp.className = "sj-range-num";
  fromInp.placeholder = ui.turnRangeMode === "turn" ? "起(1)" : "起(0)";
  fromInp.setAttribute("aria-label", "区间起点");
  fromInp.value = ui.turnRangeFrom;
  fromInp.oninput = () => {
    ui.turnRangeFrom = fromInp.value;
  };

  const sep = E("span", "–", "sj-range-sep");

  const toInp = E("input");
  toInp.type = "number";
  toInp.min = ui.turnRangeMode === "turn" ? "1" : "0";
  toInp.className = "sj-range-num";
  toInp.placeholder = ui.turnRangeMode === "turn" ? `止(${chunks.length})` : "止楼层";
  toInp.setAttribute("aria-label", "区间终点");
  toInp.value = ui.turnRangeTo;
  toInp.oninput = () => {
    ui.turnRangeTo = toInp.value;
  };

  const rangeBtns = E("div", undefined, "sj-inline-row");
  ui.button(rangeBtns, "勾选区间", () => {
    const matched = matchRangeChunks(chunks, fromInp.value, toInp.value, ui.turnRangeMode);
    if (!matched.length) throw Error("该区间内没有匹配的回合");
    for (const c of matched) if (!c.excluded) ui.selectedBatches.add(c.chunkId);
    callbacks.onSelectionChange?.();
    ui.render();
  });
  ui.button(rangeBtns, "取消区间", () => {
    const matched = matchRangeChunks(chunks, fromInp.value, toInp.value, ui.turnRangeMode);
    for (const c of matched) ui.selectedBatches.delete(c.chunkId);
    callbacks.onSelectionChange?.();
    ui.render();
  });
  ui.button(rangeBtns, "跳转起点", () => {
    const rawFrom = String(fromInp.value ?? "").trim();
    const targetNum = Number.parseInt(rawFrom, 10);
    if (!Number.isSafeInteger(targetNum) || targetNum < 0)
      throw Error("请先填写有效的起点编号");
    if (ui.turnRangeMode === "turn" && targetNum < 1) throw Error("回合号从 1 开始");
    ui.turnFilter = "all";
    const idx =
      ui.turnRangeMode === "turn"
        ? Math.max(0, Math.min(chunks.length - 1, targetNum - 1))
        : chunks.findIndex((c) => c.endIndex >= targetNum);
    if (idx < 0) throw Error("未找到对应楼层所在的回合");
    ui.turnPage = Math.floor(idx / RANGE_PAGE_SIZE) + 1;
    ui.render();
  });

  rangeBar.append(modeSel, fromInp, sep, toInp, rangeBtns);
  rangeBox.append(rangeBar);

  const filtered = filterTurnChunks(chunks, ui.turnFilter);
  const pageInfo = paginateChunks(filtered, ui.turnPage, RANGE_PAGE_SIZE);
  ui.turnPage = pageInfo.page;
  return { filtered, pageInfo };
}

export function renderRangePager(ui, parent, pageInfo) {
  if (pageInfo.totalPages <= 1) return;
  const pager = E("div", undefined, "sj-pager");
  const prev = ui.button(pager, "上一页", () => {
    ui.turnPage = Math.max(1, pageInfo.page - 1);
    ui.render();
  });
  prev.disabled = pageInfo.page <= 1;

  pager.append(
    E(
      "small",
      `第 ${pageInfo.page} / ${pageInfo.totalPages} 页 · 共 ${pageInfo.totalItems} 回合（每页最多 ${pageInfo.pageSize} 条）`,
    ),
  );

  const next = ui.button(pager, "下一页", () => {
    ui.turnPage = Math.min(pageInfo.totalPages, pageInfo.page + 1);
    ui.render();
  });
  next.disabled = pageInfo.page >= pageInfo.totalPages;
  parent.append(pager);
}
