import { localDateKey } from "./stats-calendar.js";
import { normalizeChatFileName, normalizeGroupId, resolveChatId } from "./host-bridge.js";

function nextDay(key) {
  const d = new Date(key + "T12:00:00");
  d.setDate(d.getDate() + 1);
  return localDateKey(d.getTime());
}

const select = (report, id) => id === "MERGED" ? report : report?.perBranch?.[id];

export function deriveDailyRows(report, {
  branchId = "MERGED", sortBy = "date", order = "desc", includeZeroDays = false,
} = {}) {
  const buckets = select(report, branchId)?.dailyBuckets ?? {};
  const keys = Object.keys(buckets).sort();
  const rows = [];
  function append(dateKey) {
    const { totalFloors = 0, userFloors = 0, charFloors = 0, visibleChars = 0 } = buckets[dateKey] ?? {};
    rows.push({ dateKey, totalFloors, userFloors, charFloors, visibleChars });
  }
  if (includeZeroDays) {
    for (let key = keys[0]; key && key <= keys.at(-1); key = nextDay(key)) append(key);
  } else keys.forEach(append);
  const field = sortBy === "floors" ? "totalFloors" : sortBy === "chars" ? "visibleChars" : null;
  // Stable numeric sort retains ascending calendar order for ties in either direction.
  if (field) rows.sort((a, b) => (order === "asc" ? 1 : -1) * (a[field] - b[field]));
  else if (order !== "asc") rows.reverse();
  return rows;
}

export function deriveFactMilestones(report, branchId = "MERGED") {
  const view = select(report, branchId);
  if (!view?.firstNode) return [];
  const facts = [{ type: "first", ...view.firstNode }];
  for (const target of view.thresholds) facts.push({ type: "floors", ...target });
  let peak, longest, start, previous, days = 0;
  for (const row of deriveDailyRows(report, { branchId, order: "asc" })) {
    if (!row.totalFloors) continue;
    if (!peak || row.totalFloors > peak.totalFloors) peak = row;
    if (!previous || nextDay(previous) !== row.dateKey) {
      start = row.dateKey;
      days = 0;
    }
    previous = row.dateKey;
    if (++days > (longest?.days ?? 0)) longest = { start, end: previous, days };
  }
  if (peak) {
    const locate = key => {
      const range = view.dailyBuckets[key].branchRanges[0];
      return { branchId: range.branchId, rawFloor: range.start };
    };
    facts.push({ type: "peak", dateKey: peak.dateKey, floors: peak.totalFloors, ...locate(peak.dateKey) },
      { type: "streak", ...longest, ...locate(longest.start) });
  }
  return facts;
}

function switchChat(ctx, open, signal) {
  const bus = ctx.eventSource;
  const event = ctx.event_types?.CHAT_CHANGED ?? ctx.eventTypes?.CHAT_CHANGED;
  const remove = bus?.off ?? bus?.removeListener;
  if (!event || !bus?.on || !remove) throw Error("当前酒馆不支持监听存档切换");
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      busCleanup();
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else resolve();
    };
    const changed = () => finish();
    const abort = () => finish(signal.reason);
    const busCleanup = () => remove.call(bus, event, changed);
    const timer = setTimeout(() => finish(Error("切换存档超时")), 10000);
    bus.on(event, changed);
    signal?.addEventListener("abort", abort, { once: true });
    try { Promise.resolve(open()).catch(finish); }
    catch (error) { finish(error); }
  });
}

export async function jumpToBranchFloor(ctx,
  { chatFile, groupId = null, characterId = null, rawFloor, sourceId }, { signal } = {}) {
  signal?.throwIfAborted();
  if (!chatFile || !Number.isSafeInteger(rawFloor) || rawFloor < 0) throw Error("无有效楼层");
  const group = normalizeGroupId(groupId);
  const otherOwner = normalizeGroupId(ctx.groupId) !== group ||
    (group === null && characterId !== null && String(ctx.characterId) !== String(characterId));
  const cross = otherOwner || normalizeChatFileName(resolveChatId(ctx)) !== normalizeChatFileName(chatFile);
  if (cross) {
    if (group === null && otherOwner) {
      if (characterId === null) throw Error("请先选择角色");
      await ctx.selectCharacterById(characterId);
      signal?.throwIfAborted();
    }
    await switchChat(ctx, () => group !== null
      ? ctx.openGroupChat(groupId, chatFile) : ctx.openCharacterChat(chatFile), signal);
  } else if (sourceId && Array.isArray(ctx.chat)) {
    const found = ctx.chat.findIndex(m => m?.extra?.storyJournalId === sourceId);
    if (found >= 0) rawFloor = found;
  }
  for (let attempt = 0; attempt <= 50; attempt++) {
    signal?.throwIfAborted();
    const current = ctx.getCurrentChatId?.();
    if (current && normalizeChatFileName(current) !== normalizeChatFileName(chatFile)) throw Error("存档已切换");
    const el = document.querySelector(`.mes[mesid="${rawFloor}"]`);
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "center" });
      return true;
    }
    const more = document.querySelector("#show_more_messages");
    if (!more || attempt === 50) break;
    more.click();
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw Error("未找到原始楼层");
}
