import { recognizeDate, unknownDate } from "./time.js";

const FUTURE_PLAN_RE = /计划|打算|希望|愿望|承诺|约定|预言|期待|打算在/;
const FUTURE_OFFSET_RE = /后|明天|下个月|明年|将来|未来|以后/;
const RECALL_RE = /回忆|想起|记得|曾经|当年|从前/;

export function isUserInputSource(source) {
  if (!source) return false;
  if (source.user === true || source.is_user === true) return true;
  const raw = String(source.raw ?? "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  if (!raw) return false;
  if (/^<user[_-]?input\b[^>]*>[\s\S]*<\/user[_-]?input>$/i.test(raw))
    return true;
  // Also treat messages whose non-whitespace content is solely <userinput> blocks as userinput.
  const stripped = raw
    .replace(/<user[_-]?input\b[^>]*>[\s\S]*?<\/user[_-]?input>/gi, "")
    .trim();
  return /<user[_-]?input\b/i.test(raw) && !stripped;
}

export function detectStoryDate(raw, summary = "", anchor = "") {
  const text = String(raw ?? "").replace(/<\/?user[_-]?input\b[^>]*>/gi, " ");
  const blocks = [
    ...text.matchAll(
      /<(?:time|date|datetime|status|状态栏|日期|时间|当前时间|剧情时间)[^>]*>([\s\S]*?)<\/(?:time|date|datetime|status|状态栏|日期|时间|当前时间|剧情时间)>/gi,
    ),
  ].map((x) => x[1]);
  const labels = [
    ...text.matchAll(
      /(?:当前日期|剧情日期|故事日期|日期|当前时间|剧情时间|时间)\s*[:：|｜]\s*([^\n<>]+)/g,
    ),
  ].map((x) => x[1]);

  const structuredValues = [...blocks, ...labels]
    .map((x) => recognizeDate(x, anchor))
    .filter((x) => x.value);
  const bodyValues = [text, String(summary ?? "")]
    .map((x) => recognizeDate(x, anchor))
    .filter((x) => x.value);
  const values = structuredValues.length
    ? [...structuredValues, ...bodyValues.filter((x) => !x.inferred)]
    : bodyValues;

  if (!values.length) return unknownDate();

  const explicit = values.filter((x) => !x.inferred);
  const options = explicit.length ? explicit : values;
  const most = options.slice().sort((a, b) => b.value.length - a.value.length)[0];
  const result = {
    ...most,
    conflict: options.some(
      (x) =>
        x.conflict ||
        !(most.value.startsWith(x.value) || x.value.startsWith(most.value)),
    ),
    candidates: options.flatMap((x) => x.candidates ?? [x]),
  };

  if (result.inferred) {
    if (FUTURE_PLAN_RE.test(text) && FUTURE_OFFSET_RE.test(text)) {
      return {
        value: "",
        precision: "unknown",
        basis: "未来计划不作为已发生日期",
      };
    }
    if (RECALL_RE.test(text) && anchor) {
      return {
        value: anchor,
        precision:
          anchor.length === 10 ? "day" : anchor.length === 7 ? "month" : "year",
        basis: "回忆行为沿用当前时间；被回忆事件日期单独核对",
        historicalCandidates: [result],
      };
    }
  }
  return result;
}

export function sourceDates(db, src = []) {
  let anchor = db?.settings?.timeAnchor ?? "";
  const excluded = new Set(db?.settings?.excludedSourceIds ?? []);
  return src.map((source) => {
    const rec = (db?.records ?? []).find(
      (r) =>
        r.valid &&
        !r.imported &&
        r.sourceId === source.id &&
        r.hash === source.hash,
    );
    const userInput = isUserInputSource(source);
    let date = rec?.date;
    if (!date) {
      // Filter userinput floors from relative-date noise: only keep explicit dates on userinput floors.
      const scanned = detectStoryDate(source.raw, "", userInput ? "" : anchor);
      date = userInput && scanned.inferred ? unknownDate() : scanned;
    }
    if (
      !excluded.has(source.id) &&
      date.value &&
      !date.conflict &&
      !date.anchorInvalid
    )
      anchor = date.value;
    return {
      ...source,
      date,
      excluded: excluded.has(source.id),
      isUserInput: userInput,
    };
  });
}

// Aggregates BOTH valid records and un-summarized source messages so the calendar
// works before any summary exists, supports year-only precision without faking a month,
// and filters undated userinput/system floors out of "日期待确认" to avoid noise.
export function storyCalendarIndex(db, src = []) {
  const srcById = new Map((src ?? []).map((s) => [s.id, s]));
  const records = (db?.records ?? []).filter((r) => r.valid);
  const rawSources = sourceDates(db, src).filter(
    (s) =>
      !s.excluded &&
      !(s.system && !s.owned) &&
      !records.some((r) => !r.imported && r.sourceId === s.id),
  );

  const entries = [
    ...records.map((r) => ({
      kind: "record",
      index: r.imported ? -1 : r.index,
      date: r.date ?? unknownDate(),
      item: r,
      isUserInput: !r.imported && isUserInputSource(srcById.get(r.sourceId)),
    })),
    ...rawSources.map((s) => ({
      kind: "source",
      index: s.index,
      date: s.date ?? unknownDate(),
      item: s,
      isUserInput: s.isUserInput,
    })),
  ];

  const byDate = {};
  const byMonth = {};
  const byYear = {};
  const monthSet = new Set();
  const yearSet = new Set();
  let undatedCount = 0;

  for (const entry of entries) {
    const value = entry.date?.value ?? "";
    const reliable = Boolean(
      value && !entry.date?.conflict && !entry.date?.anchorInvalid,
    );
    if (!value) {
      // Do not flood "日期待确认" with ordinary undated userinput floors.
      if (!entry.isUserInput) undatedCount++;
      continue;
    }
    const year = value.slice(0, 4);
    if (/^\d{4}$/.test(year)) {
      yearSet.add(year);
      (byYear[year] ??= []).push(entry);
    }
    if (value.length >= 7) {
      const month = value.slice(0, 7);
      monthSet.add(month);
      (byMonth[month] ??= []).push(entry);
    }
    if (value.length === 10) {
      (byDate[value] ??= []).push(entry);
    }
    entry.reliable = reliable;
  }

  const orderedReliable = entries
    .filter((e) => e.date?.value && !e.date?.conflict && !e.date?.anchorInvalid)
    .sort((a, b) => b.index - a.index || b.date.value.localeCompare(a.date.value));
  const orderedAny = entries
    .filter((e) => e.date?.value)
    .sort((a, b) => b.index - a.index || b.date.value.localeCompare(a.date.value));

  const pick = (list, minLen) =>
    list.find((e) => e.date.value.length >= minLen)?.date.value.slice(0, minLen) ?? "";

  const latestMonth = pick(orderedReliable, 7) || pick(orderedAny, 7);
  const latestYear = pick(orderedReliable, 4) || pick(orderedAny, 4);

  const defaultMode = latestMonth ? "month" : latestYear ? "year" : "empty";
  const defaultPeriod = latestMonth || latestYear || "";

  return {
    latestMonth,
    latestYear,
    defaultMode,
    defaultPeriod,
    years: [...yearSet].sort(),
    months: [...monthSet].sort(),
    byDate,
    byMonth,
    byYear,
    undatedCount,
  };
}
