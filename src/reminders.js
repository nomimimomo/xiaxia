import {
  activeBranchId,
  slidingWindowState,
  currentStoryDate,
  anniversaryNear,
} from "./model.js";
import { holidaysOn, unarchivedRecords } from "./important-dates.js";

export function reminderItems(j) {
  if (!j?.db || j.isPluginDisabled?.()) return [];
  const s = j.db.settings,
    items = [],
    now = currentStoryDate(j.db, j.src);
  if (s.pluginDisabled || s.summaryMode === "disabled") return [];
  if (s.reminderManual !== false && s.summaryMode !== "auto") {
    const n = slidingWindowState(j.db, j.src).pendingTurns.length;
    if (n >= Math.max(1, s.remind ?? 5)) {
      items.push({
        key: "manual:" + Math.floor(n / 5),
        type: "manual",
        text: `有 ${n} 个回合剧情待整理，可到「整理」生成总结。`,
        view: "tasks",
      });
    }
  }
  const thresholdM = Math.max(1, Number(s.consolidateThreshold ?? 20));
  const unarchivedCount = unarchivedRecords(j.db).length;
  if (
    s.reminderContext !== false &&
    (unarchivedCount >= thresholdM ||
      j.preview?.omitted?.some((x) => /预算|长度/.test(x.reason)) ||
      (j.preview?.capacity &&
        j.preview.tokens >= j.preview.capacity.availableForMemory * 0.85 &&
        j.preview.tokens > 0))
  ) {
    items.push({
      key:
        unarchivedCount >= thresholdM
          ? ["consolidate", j.db.bookId, activeBranchId(j.db), thresholdM].join(":")
          : "context:" + Math.floor((j.preview?.tokens ?? 0) / 1000),
      type: "context",
      text:
        unarchivedCount >= thresholdM
          ? `已有 ${unarchivedCount} 个回合摘要达到大总结阈值（M=${thresholdM}），建议前往「整理」生成阶段总结。`
          : "历史记忆较多，建议整理成总结。",
      view: "tasks",
    });
  }
  if (s.reminderDates !== false && now.length === 10) {
    const names = (j.db.anniversaries ?? [])
      .filter((a) => a.valid && anniversaryNear(a, now, 7))
      .map((a) => a.name);
    for (let i = 0; i <= 7; i++) {
      const dt = new Date(now + "T12:00:00Z");
      dt.setUTCDate(dt.getUTCDate() + i);
      for (const name of holidaysOn(dt.toISOString().slice(0, 10)))
        names.push(name);
    }
    if (names.length) {
      items.push({
        key: "dates:" + now,
        type: "dates",
        text: "临近的重要日子：" + [...new Set(names)].join("、"),
        view: "handbook",
      });
    }
  }
  return items;
}
