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

const STATUS_BLOCK_RE =
  /<(?:time|date|datetime|status|status_bar|statusbar|stat|hud|panel|info|meta|btztl|scene|world_state|current_state|状态栏|状态|当前状态|角色状态|日期|时间|当前时间|剧情时间)[^>]*>([\s\S]*?)<\/(?:time|date|datetime|status|status_bar|statusbar|stat|hud|panel|info|meta|btztl|scene|world_state|current_state|状态栏|状态|当前状态|角色状态|日期|时间|当前时间|剧情时间)\s*>/gi;

const META_PLACEHOLDER_RE =
  /^(?:unknown|none|null|n\/a|na|未知|无|暂无|未提及|未明确|未说明|未提供|待确认|待定|时间待定|时间待确认|日期待定|日期待确认|地点未知|地点未提及|人物未提及|不详|—+|-+|空)$/i;

const LEADING_DECOR_RE =
  "(?:[-*•▪▸▹►◆◇✦★☆·\\u2600-\\u27BF\\u{1F300}-\\u{1FAFF}]+\\s*)*";

function normalizeStatusBlock(block) {
  return String(block ?? "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(?:p|div|li|tr|h[1-6]|section|article|dd|dt)>/gi, "\n")
    .replace(/<\/t[dh]>/gi, " | ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n?/g, "\n")
    .trim();
}

function cleanMetaValue(val) {
  const s = String(val ?? "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^[\s:：=—–|｜\-•*]+/, "")
    .replace(/[\s|｜]+$/, "")
    .trim();
  if (!s || META_PLACEHOLDER_RE.test(s)) return "";
  return s;
}

function splitMetaPeople(val) {
  const cleaned = cleanMetaValue(val);
  if (!cleaned) return [];
  const seen = new Set();
  const out = [];
  for (const part of cleaned.split(/[、,，/／;；]+/)) {
    const p = cleanMetaValue(part);
    if (!p || p.length > 32 || seen.has(p)) continue;
    seen.add(p);
    out.push(p);
  }
  return out;
}

export function extractRawMetadata(raw, summary = "", anchor = "") {
  const rawText = String(raw ?? "");
  const sumText = String(summary ?? "");
  const statusBlocks = [...rawText.matchAll(STATUS_BLOCK_RE)]
    .map((x) => normalizeStatusBlock(x[1]))
    .filter(Boolean);
  const pools = [...statusBlocks, sumText, rawText].filter(Boolean);

  let time = "";
  let location = "";
  let people = [];

  const nextFieldStop =
    "(?=\\s*(?:[|｜\\n<>]|$|(?:【|\\[)(?:当前|剧情|故事|所在|在场|出场|相关|涉及|参与|登场)?(?:日期|时间|地点|位置|场景|场所|人物|角色|天气|心情|好感|状态)))";
  const TIME_LABEL_RE = new RegExp(
    `(?:^|[\\n|｜])\\s*${LEADING_DECOR_RE}(?:\\*\\*|__)?(?:(?:【|\\[)(?:当前日期|剧情日期|故事日期|日期时间|日期\\/时间|当前时间|剧情时间|故事时间|时间线|日期|时间|时段|DateTime|Time|Date)(?:】|\\])\\s*[:：=—–-]?|(?:当前日期|剧情日期|故事日期|日期时间|日期\\/时间|当前时间|剧情时间|故事时间|时间线|日期|时间|时段|DateTime|Time|Date)(?:\\*\\*|__)?\\s*[:：=])\\s*(.+?)${nextFieldStop}`,
    "gimu",
  );
  const LOC_LABEL_RE = new RegExp(
    `(?:^|[\\n|｜])\\s*${LEADING_DECOR_RE}(?:\\*\\*|__)?(?:(?:【|\\[)(?:当前地点|剧情地点|故事地点|所在地点|所在位置|当前位置|地点|位置|场景|场所|Location|Place|Scene)(?:】|\\])\\s*[:：=—–-]?|(?:当前地点|剧情地点|故事地点|所在地点|所在位置|当前位置|地点|位置|场景|场所|Location|Place|Scene)(?:\\*\\*|__)?\\s*[:：=])\\s*(.+?)${nextFieldStop}`,
    "gimu",
  );
  const PPL_LABEL_RE = new RegExp(
    `(?:^|[\\n|｜])\\s*${LEADING_DECOR_RE}(?:\\*\\*|__)?(?:(?:【|\\[)(?:在场人物|出场人物|相关人物|涉及人物|参与人物|登场人物|人物|角色|Characters?|People|Present)(?:】|\\])\\s*[:：=—–-]?|(?:在场人物|出场人物|相关人物|涉及人物|参与人物|登场人物|人物|角色|Characters?|People|Present)(?:\\*\\*|__)?\\s*[:：=])\\s*(.+?)${nextFieldStop}`,
    "gimu",
  );

  for (const pool of pools) {
    if (!time) {
      for (const m of pool.matchAll(TIME_LABEL_RE)) {
        const cand = cleanMetaValue(m[1]);
        if (cand && cand.length <= 64) {
          time = cand;
          break;
        }
      }
    }
    if (!location) {
      for (const m of pool.matchAll(LOC_LABEL_RE)) {
        const cand = cleanMetaValue(m[1]);
        if (cand && cand.length <= 64) {
          location = cand;
          break;
        }
      }
    }
    if (!people.length) {
      for (const m of pool.matchAll(PPL_LABEL_RE)) {
        const list = splitMetaPeople(m[1]);
        if (list.length) {
          people = list;
          break;
        }
      }
    }
    if (time && location && people.length) break;
  }

  // Fallback for unlabeled date/time lines inside explicit status blocks (e.g., <btztl>2026年5月1日 傍晚 | 咖啡馆</btztl>)
  if (!time && statusBlocks.length) {
    const UNLABELED_TIME_RE =
      /(?:(?<!\d)\d{4}(?:年\d{1,2}月(?:\d{1,2}[日号])?|[-/.]\d{1,2}(?:[-/.]\d{1,2})?)|\d{1,2}月\d{1,2}[日号])(?:[ \t]*(?:星期[一二三四五六日天]|周[一二三四五六日天]|凌晨|清晨|早晨|上午|中午|午后|下午|傍晚|黄昏|晚上|深夜|夜里|\d{1,2}:\d{2}))*/;
    for (const block of statusBlocks) {
      const m = block.match(UNLABELED_TIME_RE);
      if (m && m[0]) {
        const cand = cleanMetaValue(m[0]);
        if (cand && cand.length <= 64) {
          time = cand;
          break;
        }
      }
    }
  }

  return { time, location, people };
}

export function detectStoryDate(raw, summary = "", anchor = "") {
  const text = String(raw ?? "").replace(/<\/?user[_-]?input\b[^>]*>/gi, " ");
  const blocks = [...text.matchAll(STATUS_BLOCK_RE)]
    .map((x) => normalizeStatusBlock(x[1]))
    .filter(Boolean);
  const labels = [
    ...text.matchAll(
      /(?:\*\*|__)?(?:【|\[)?(?:当前日期|剧情日期|故事日期|日期|当前时间|剧情时间|时间)(?:】|\])?(?:\*\*|__)?\s*[:：|｜=]\s*([^\n<>|｜]+)/g,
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
      !s.isTrueSystem &&
      !records.some(
        (r) =>
          !r.imported &&
          (r.sourceId === s.id || (r.sourceIds ?? []).includes(s.id)),
      ),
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
