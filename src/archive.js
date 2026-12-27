import { sortTimeline } from "./reading.js";
import { contextEligible, activeBranchId, DEFAULT_BRANCH_ID, buildRpTurns, findTurnRecord, stripThinkAndReasoning } from "./model.js";

import { blockedArchive, partitionSourcesByEpistemic } from "./epistemic-partition.js";

function usableArchive(a, records) {
  return !blockedArchive(a) && !a.displayOnly && a.sources?.length && a.sources.every(s =>
    records.some(r => r.id === s.id && r.revision === s.revision));
}

// A higher layer occupies its earliest source's position.
function orderedUnits(records, units) {
  const rank = new Map(records.map((r,i) => [r.id,i]));
  const first = unit => Math.min(...unit.sources.map(s => rank.get(s.id)));
  return units.sort((a,b) => first(a)-first(b)).map(({date,text}) => ({date,text}));
}

export function archiveInput(db, period, options = {}) {
  const records = sortTimeline(db.records.filter(
    (r) => contextEligible(db, r, { allowRetired: true }) && !r.date?.conflict && r.date?.value?.startsWith(period),
  ));
  if (!records.length) throw Error("该年月没有可整理的有效来源");
  if (options.isGroup) {
    const { buckets, deferredUnmerged } = partitionSourcesByEpistemic(records, options);
    return {
      deferredUnmerged,
      buckets: buckets.map(({ records: subset, scopeKind, scopeKey, knownBy }) => ({
        ...periodInput(db, period, subset),
        scopeKind, knownBy,
        scopeKey: (period.length === 4 ? "year:" : "month:") + period + ":" + scopeKey,
      })),
    };
  }
  return periodInput(db, period, records);
}

function periodInput(db, period, records) {
  const ids = new Set(records.map((r) => r.id)),
    covered = new Set(),
    units = [];
  const bases = db.archives
    .filter(
      (a) =>
        a.valid &&
        !a.imported && (a.branchId ?? DEFAULT_BRANCH_ID) === activeBranchId(db) &&
        (a.period === period ||
          (period.length === 4 && a.period?.startsWith(period + "-"))) &&
        usableArchive(a, records),
    )
    .sort(
      (a, b) =>
        a.period.length - b.period.length || a.period.localeCompare(b.period),
    );
  for (const a of bases) {
    if (a.sources.some((s) => covered.has(s.id))) continue;
    units.push({ sources: a.sources, date: a.period, text: stripThinkAndReasoning(a.text) });
    a.sources.forEach((s) => covered.add(s.id));
  }
  for (const r of records) {
    if (covered.has(r.id)) continue;
    if (r.retired)
      throw Error(
        "部分细节已经退出，且没有有效归档承接；不能凭空重建。请先核对失效来源。",
      );
    units.push({ sources: [r], date: r.date.value, text: stripThinkAndReasoning(r.text) });
    covered.add(r.id);
  }
  const events = db.events
    .filter(
      (e) =>
        e.valid &&
        (e.protected || e.importance >= 3) &&
        !e.displayOnly && e.sources.length && e.sources.every((id) => ids.has(id)),
    )
    .map((e) => ({
      date: e.date?.value ?? "",
      text: e.text,
      importance: e.importance,
    }));
  return {
    sources: records.map((r) => ({ id: r.id, revision: r.revision })),
    units: orderedUnits(records, units),
    events,
  };
}

export function archiveRangeInput(db, src, { startIndex, endIndex, turnIds, label = "" } = {}) {
  const hasIds = Array.isArray(turnIds) && turnIds.length > 0;
  if (!hasIds && (startIndex === undefined || endIndex === undefined)) throw Error("请选择楼层区间或回合列表");
  if (startIndex !== undefined || endIndex !== undefined) {
    if (!Number.isSafeInteger(startIndex) || !Number.isSafeInteger(endIndex) || startIndex < 0 || endIndex < startIndex || endIndex >= src.length) throw Error("楼层范围无效");
  }
  const wanted = new Set(turnIds ?? []);
  const all = buildRpTurns(db, src);
  if (hasIds && [...wanted].some((id) => !all.some((t) => t.id === id))) throw Error("所选回合已不存在");
  const turns = all.filter((t) => (!hasIds || wanted.has(t.id)) && (startIndex === undefined || t.endIndex >= startIndex && t.startIndex <= endIndex));
  const records = sortTimeline([...new Map(turns.map((t) => findTurnRecord(db, t)).filter(r => contextEligible(db, r, { allowRetired: true })).map((r) => [r.id, r])).values()]);
  if (!records.length) throw Error("所选范围没有有效摘要，请先整理该范围");
  const covered = new Set(), units = [];
  for (const a of db.archives.filter((a) => a.valid && !a.imported && (a.branchId ?? DEFAULT_BRANCH_ID) === activeBranchId(db) && usableArchive(a, records))) {
    if (a.sources.some((s) => covered.has(s.id))) continue;
    units.push({ sources: a.sources, date: a.period ?? "", text: stripThinkAndReasoning(a.text) });
    a.sources.forEach((s) => covered.add(s.id));
  }
  for (const r of records) {
    if (covered.has(r.id)) continue;
    if (r.retired) throw Error("所选范围存在已退出且无有效归档承接的来源");
    units.push({ sources: [r], date: r.date?.value ?? "", text: stripThinkAndReasoning(r.text) });
  }
  return { kind: "range", rangeStart: Math.min(...turns.map((t) => t.startIndex)), rangeEnd: Math.max(...turns.map((t) => t.endIndex)),
    label: String(label).trim() || "范围总结", sources: records.map((r) => ({ id: r.id, revision: r.revision })), units: orderedUnits(records, units) };
}
