import { getOrBuildDerived, invalidateDerivedCache, estimateFastTokenBounds, sourceGuard, lruValue } from "./derived-cache.js";
import { buildTailWindowTurns } from "./tail-turns.js";
import {
  detectStoryDate,
  extractRawMetadata,
  isUserInputSource,
  cleanPreviewSnippet,
  sourceDates,
} from "./new-date.js";
import { mergeBook, validateBook } from "./book-codec.js";
import { randomId, digest } from "./crypto.js";
import { recognizeDate } from "./time.js";
import { floorScope, blockedArchive, filterConsolidatedForSpeaker, visibleFloor } from "./epistemic-partition.js";
import { sanitizeEpistemicEntry, formatClaimPrefix, canSpeakerKnow, canSpeakerKnowWithSources } from "./epistemic.js";
import { parseStructuredSummaryV2, stripReasoningAndFences } from "./summary-parser-v2.js";
export { parseStructuredSummaryV2, stripReasoningAndFences };
export const KEY = "storyJournal";
export const uid = randomId;
export const clone = (x) => structuredClone(x);
export const DEFAULT_BRANCH_ID = "main";

export function activeBranchId(db) {
  return db?.activeBranchId || DEFAULT_BRANCH_ID;
}

export function makeCompositeKey(
  sourceId,
  contentVersion,
  branchId = DEFAULT_BRANCH_ID,
) {
  return `${String(sourceId ?? "")}::${String(contentVersion ?? "")}::${String(branchId || DEFAULT_BRANCH_ID)}`;
}

const PLACEHOLDER_VALUE_RE =
  /^(?:unknown|none|null|n\/a|na|未知|无|暂无|未提及|未明确|未说明|未提供|待确认|待定|时间待定|时间待确认|日期待定|日期待确认|地点未知|地点未提及|人物未提及|不详|—+|-+|空)$/i;

export function stripThinkAndReasoning(text) {
  const input = String(text ?? "");
  if (!input.includes("<")) return input.trim();
  const tags = /<\/?(think|thinking|reasoning|milktea)\b[^>]*>/gi;
  let depth = 0, cursor = 0, out = "";
  for (const match of input.matchAll(tags)) {
    if (!depth) out += input.slice(cursor, match.index);
    if (/^<\//.test(match[0])) depth = Math.max(0, depth - 1);
    else if (!/\/\s*>$/.test(match[0])) depth++;
    cursor = match.index + match[0].length;
  }
  if (!depth) out += input.slice(cursor);
  return out.replace(/<(?:think|thinking|reasoning|milktea)\b[^>]*$/gi, "").trim();
}

export function stripNestedTags(text) {
  let cur = String(text ?? "");
  let prev;
  const pairRe =
    /<([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5-]{0,31})(?:\s[^>]*)?>([\s\S]*?)<\/\1\s*>/g;
  let guard = 0;
  do {
    prev = cur;
    cur = cur.replace(pairRe, "$2");
    guard++;
  } while (cur !== prev && guard < 12);
  return cur.trim();
}

function repairJsonText(input) {
  const src = String(input ?? "").trim();
  if (!src) return "";
  let out = "";
  let inString = false;
  let escaped = false;
  const stack = [];

  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inString) {
      if (escaped) {
        out += ch;
        escaped = false;
        continue;
      }
      if (ch === "\\") {
        out += ch;
        escaped = true;
        continue;
      }
      if (ch === "\n") {
        out += "\\n";
        continue;
      }
      if (ch === "\r") {
        out += "\\r";
        continue;
      }
      if (ch === "\t") {
        out += "\\t";
        continue;
      }
      if (ch === '"') {
        // Peek ahead past whitespace to determine whether this quote terminates a JSON string
        // or is an unescaped inner quote inside prose (e.g. "小夏说"你好"").
        let j = i + 1;
        while (j < src.length && /\s/.test(src[j])) j++;
        const next = src[j];
        if (
          j >= src.length ||
          next === "," ||
          next === "}" ||
          next === "]" ||
          next === ":"
        ) {
          inString = false;
          out += '"';
        } else {
          out += '\\"';
        }
        continue;
      }
      out += ch;
    } else {
      if (ch === '"') {
        inString = true;
        out += ch;
      } else if (ch === "{" || ch === "[") {
        stack.push(ch === "{" ? "}" : "]");
        out += ch;
      } else if (ch === "}" || ch === "]") {
        if (stack.length && stack.at(-1) === ch) stack.pop();
        out += ch;
      } else {
        out += ch;
      }
    }
  }

  if (inString) {
    if (escaped) out += "\\";
    out += '"';
  }
  // Remove trailing commas before closing brackets/braces or EOF
  out = out.replace(/,\s*([}\]])/g, "$1").replace(/,\s*$/, "");
  // Auto-close truncated object/array containers cleanly
  while (stack.length) {
    out = out.replace(/,\s*$/, "") + stack.pop();
  }
  return out;
}

function unescapeLooseJsonStr(s) {
  return String(s ?? "")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "")
    .replace(/\\t/g, "\t")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\")
    .trim();
}

function extractLooseJsonObjects(raw) {
  const src = String(raw ?? "");
  if (!/"(?:id|text|summary|content|time|location|people)"\s*:/.test(src)) {
    return null;
  }
  const chunks = [];
  // Split around object boundaries that start with {"id" or { ... "text"/"summary"
  const objectStartRe = /\{\s*"(?:id|sourceId|time|date|location|place|people|characters|text|summary|content)"\s*:/g;
  const starts = [...src.matchAll(objectStartRe)].map((m) => m.index);
  if (!starts.length) return null;
  for (let i = 0; i < starts.length; i++) {
    const seg = src.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : src.length);
    const pickStr = (keys) => {
      for (const k of keys) {
        // Capture until the next known JSON key delimiter or object end
        const re = new RegExp(
          `"${k}"\\s*:\\s*"([\\s\\S]*?)(?="(?:\\s*,\\s*"(?:id|sourceId|time|date|location|place|people|characters|text|summary|content)"\\s*:|\\s*\\}|\\s*$)|$)`,
          "i",
        );
        const m = seg.match(re);
        if (m && m[1] !== undefined) {
          return unescapeLooseJsonStr(m[1].replace(/"\s*\}?\s*,?\s*\]?\s*$/, ""));
        }
      }
      return "";
    };
    const pickPeople = () => {
      const arrM = seg.match(/"(?:people|characters)"\s*:\s*\[([^\]]*)\]/i);
      if (arrM) {
        return arrM[1]
          .split(/[,，]+/)
          .map((x) => unescapeLooseJsonStr(x.replace(/^[\s"']+|[\s"']+$/g, "")))
          .filter(Boolean);
      }
      const strVal = pickStr(["people", "characters"]);
      return strVal ? sanitizePeopleList(strVal) : [];
    };
    const id = pickStr(["id", "sourceId"]);
    const time = pickStr(["time", "date"]);
    const location = pickStr(["location", "place"]);
    const people = pickPeople();
    const text = pickStr(["text", "summary", "content"]);
    if (text || id) {
      chunks.push({ id, time, location, people, text });
    }
  }
  return chunks.length ? chunks : null;
}

export function tolerantParseJson(raw) {
  const stripped = stripThinkAndReasoning(raw)
    .replace(/^\s*```(?:json)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  if (!stripped) return null;

  const candidates = [stripped];
  const arrStart = stripped.indexOf("[");
  const arrEnd = stripped.lastIndexOf("]");
  if (arrStart >= 0) {
    candidates.push(
      arrEnd > arrStart ? stripped.slice(arrStart, arrEnd + 1) : stripped.slice(arrStart),
    );
  }
  const objStart = stripped.indexOf("{");
  const objEnd = stripped.lastIndexOf("}");
  if (objStart >= 0) {
    candidates.push(
      objEnd > objStart ? stripped.slice(objStart, objEnd + 1) : stripped.slice(objStart),
    );
  }

  for (const cand of candidates) {
    if (!cand) continue;
    try {
      return JSON.parse(cand);
    } catch {}
    try {
      const repaired = repairJsonText(cand);
      if (repaired) return JSON.parse(repaired);
    } catch {}
  }

  const loose = extractLooseJsonObjects(stripped);
  if (loose && loose.length) {
    return stripped.trimStart().startsWith("{") && loose.length === 1
      ? loose[0]
      : loose;
  }
  return null;
}

function sanitizeStructuredField(value) {
  const clean = stripThinkAndReasoning(value)
    .replace(/\*\*|__|`/g, "")
    .trim();
  if (!clean || PLACEHOLDER_VALUE_RE.test(clean)) return "";
  return clean;
}

function sanitizePeopleList(value) {
  const rawList = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[、,，/／;；|｜]+/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const clean = sanitizeStructuredField(item);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function parseLabeledTextFields(rawText) {
  let time = "";
  let location = "";
  let people = [];
  const lines = String(rawText ?? "").split(/\r?\n/);
  const narrativeLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      narrativeLines.push(line);
      continue;
    }

    // Inline multi-field header, e.g. "时间：2026年5月1日 | 地点：咖啡馆 | 人物：小夏、阿明"
    // or "【时间】2026年5月1日 【地点】咖啡馆 【人物】小夏、阿明"
    if (
      /(?:[|｜]|【(?:地点|场景|人物|角色)】)/.test(trimmed) &&
      /(?:时间|日期|地点|场景|人物|角色)/.test(trimmed)
    ) {
      const segments = trimmed
        .split(/\s*[|｜]\s*|(?=(?:【|\[)(?:剧情)?(?:时间|日期|地点|位置|场景|出场人物|人物|角色)(?:】|\]))/)
        .map((x) => x.trim())
        .filter(Boolean);
      let consumed = 0;
      for (const seg of segments) {
        const tm = seg.match(
          /^(?:[-*•]\s*)?(?:\*\*|__)?(?:(?:【|\[)(?:当前|剧情|故事)?(?:时间|日期)(?:】|\])\s*[:：]?|(?:当前|剧情|故事)?(?:时间|日期)(?:\*\*|__)?\s*[:：])\s*(.+)$/i,
        );
        if (tm) {
          if (!time) time = sanitizeStructuredField(tm[1]);
          consumed++;
          continue;
        }
        const lm = seg.match(
          /^(?:[-*•]\s*)?(?:\*\*|__)?(?:(?:【|\[)(?:当前|剧情)?(?:地点|位置|场景)(?:】|\])\s*[:：]?|(?:当前|剧情)?(?:地点|位置|场景)(?:\*\*|__)?\s*[:：])\s*(.+)$/i,
        );
        if (lm) {
          if (!location) location = sanitizeStructuredField(lm[1]);
          consumed++;
          continue;
        }
        const pm = seg.match(
          /^(?:[-*•]\s*)?(?:\*\*|__)?(?:(?:【|\[)(?:出场|在场|相关)?(?:人物|角色)(?:】|\])\s*[:：]?|(?:出场|在场|相关)?(?:人物|角色)(?:\*\*|__)?\s*[:：])\s*(.+)$/i,
        );
        if (pm) {
          if (!people.length) people = sanitizePeopleList(pm[1]);
          consumed++;
          continue;
        }
      }
      if (consumed > 0 && consumed === segments.length) continue;
    }

    const timeMatch = trimmed.match(
      /^(?:[-*•]\s*)?(?:\*\*|__)?(?:(?:【|\[)(?:当前|剧情|故事)?(?:时间|日期|Time|Date)(?:】|\])\s*[:：]?|(?:当前|剧情|故事)?(?:时间|日期|Time|Date)(?:\*\*|__)?\s*[:：])\s*(.+)$/i,
    );
    if (timeMatch && !time) {
      time = sanitizeStructuredField(timeMatch[1]);
      continue;
    }
    const locMatch = trimmed.match(
      /^(?:[-*•]\s*)?(?:\*\*|__)?(?:(?:【|\[)(?:当前|剧情)?(?:地点|位置|场景|Location|Place)(?:】|\])\s*[:：]?|(?:当前|剧情)?(?:地点|位置|场景|Location|Place)(?:\*\*|__)?\s*[:：])\s*(.+)$/i,
    );
    if (locMatch && !location) {
      location = sanitizeStructuredField(locMatch[1]);
      continue;
    }
    const pplMatch = trimmed.match(
      /^(?:[-*•]\s*)?(?:\*\*|__)?(?:(?:【|\[)(?:出场|在场|相关)?(?:人物|角色|Characters?|People)(?:】|\])\s*[:：]?|(?:出场|在场|相关)?(?:人物|角色|Characters?|People)(?:\*\*|__)?\s*[:：])\s*(.+)$/i,
    );
    if (pplMatch && !people.length) {
      people = sanitizePeopleList(pplMatch[1]);
      continue;
    }
    const sumMatch = trimmed.match(
      /^(?:[-*•]\s*)?(?:\*\*|__)?(?:(?:【|\[)(?:摘要(?:内容|正文)?|剧情(?:摘要|概述|总结)?|事件(?:经过|概要)?|总结(?:内容)?)(?:】|\])\s*[:：]?|(?:摘要(?:内容|正文)?|剧情(?:摘要|概述|总结)?|事件(?:经过|概要)?|总结(?:内容)?)(?:\*\*|__)?\s*[:：])\s*(.*)$/i,
    );
    if (sumMatch) {
      if (sumMatch[1].trim()) narrativeLines.push(sumMatch[1].trim());
      continue;
    }
    narrativeLines.push(line);
  }
  const text = narrativeLines.join("\n").trim() || String(rawText ?? "").trim();
  return { time, location, people, text };
}

export function parseStructuredSummary(input, fallbackDate = "") {
  let time = "";
  let location = "";
  let people = [];
  let text = "";
  const v2 = parseStructuredSummaryV2(input, { toldDate: fallbackDate });

  if (input && typeof input === "object") {
    time = sanitizeStructuredField(input.time ?? input.date ?? "");
    location = sanitizeStructuredField(
      Array.isArray(input.location) ? input.location.join("、") : (input.location ?? input.place ?? ""),
    );
    people = sanitizePeopleList(input.people ?? input.characters ?? input.participants ?? []);
    const rawBody = stripThinkAndReasoning(
      input.text ?? input.summary ?? input.content ?? "",
    );
    if (rawBody && (!time || !location || !people.length)) {
      const fromText = parseLabeledTextFields(rawBody);
      if (!time && fromText.time) time = fromText.time;
      if (!location && fromText.location) location = fromText.location;
      if (!people.length && fromText.people.length) people = fromText.people;
      text = fromText.text || rawBody;
    } else {
      text = rawBody;
    }
  } else {
    let raw = stripThinkAndReasoning(input);
    const fenced = raw
      .replace(/^\s*```(?:json|markdown|md|xml|text)?\s*/i, "")
      .replace(/\s*```\s*$/i, "")
      .trim();

    // 1) Tolerant JSON object/single-item array recovery (handles broken/truncated JSON without crashing)
    if (
      fenced.startsWith("{") ||
      fenced.startsWith("[") ||
      /"(?:text|summary|content)"\s*:/i.test(fenced)
    ) {
      const recovered = tolerantParseJson(fenced);
      if (recovered && typeof recovered === "object") {
        const obj = Array.isArray(recovered)
          ? recovered.find((x) => x && typeof x === "object")
          : recovered;
        if (obj && typeof obj === "object") {
          return parseStructuredSummary(obj, fallbackDate);
        }
      }
    }

    // 2) Tagged summary block extraction (inspired by preset tag conventions, including time="..." attribute & nested tag stripping)
    const tagMatch = fenced.match(
      /<(summary|anusa_summary|story_summary|recap|plot|摘要|总结|剧情摘要|片段\s*summary|summary\s*片段)([^>]*)>([\s\S]*?)<\/\1\s*>/i,
    );
    let attrTime = "";
    let bodyToParse = fenced;
    if (tagMatch) {
      const attrs = tagMatch[2] ?? "";
      const tm = attrs.match(/\b(?:time|date)\s*=\s*["']([^"']+)["']/i);
      if (tm && tm[1]) attrTime = sanitizeStructuredField(tm[1]);
      bodyToParse = stripNestedTags(tagMatch[3]);
    } else if (/^<([A-Za-z_\u4e00-\u9fa5][\w\u4e00-\u9fa5-]{0,31})(?:\s[^>]*)?>[\s\S]*<\/\1\s*>$/.test(fenced)) {
      bodyToParse = stripNestedTags(fenced);
    }

    const parsed = parseLabeledTextFields(bodyToParse);
    time = parsed.time || attrTime;
    location = parsed.location;
    people = parsed.people;
    text = parsed.text;

    // 3) Enrich from 4-tier v2 parser only for missing fields (preserve legacy rich labeled extraction)
    if (v2.parseTier === "json_strict" || v2.parseTier === "json_salvaged") {
      if (!text && v2.summary) text = v2.summary;
      if (!time) time = v2.occurredDate || v2.toldDate || "";
      if (!location && v2.location.length) location = v2.location.join("、");
      if (!people.length && v2.epistemic.participants.length) people = v2.epistemic.participants;
    }
  }

  if (!time && fallbackDate) {
    time = sanitizeStructuredField(fallbackDate);
  }
  return {
    time,
    location,
    people,
    text,
    parseTier: v2.parseTier,
    toldDate: v2.toldDate,
    occurredDate: v2.occurredDate,
    factKind: v2.factKind,
    targetDateText: v2.targetDateText,
    items: v2.items,
    quotes: v2.quotes,
    epistemic: v2.epistemic,
  };
}

export const defaults = {
  compactHandoff: false,
  window: 5,
  batch: 1,
  consolidateThreshold: 20,
  inputBudget: 6000,
  outputBudget: 2000,
  budget: 1600,
  depth: 1,
  role: 0,
  position: 1,
  inject: true,
  injectFloors: true,
  injectMonths: true,
  injectYears: true,
  injectEvents: true,
  anniversaryDays: 7,
  injectMode: "slot",
  autoHide: true,
  autoExtract: true,
  pluginDisabled: false,
  taskRetention: 20,
  summaryMode: "extract",
  deliveryMode: "independent",
  apiMode: "follow",
  selectedPromptIds: null,
  archivePromptIds: [],
  promptOverrides: {},
  reminderDates: true,
  reminderContext: true,
  reminderManual: true,
  timeAnchor: "",
  timeTag: "",
  timePattern: "",
  hideExempt: [],
  monthAge: 3,
  yearAge: 24,
  remind: 50,
  profile: "",
  promptMode: "builtin",
  preset: "",
  promptIds: [],
  prompt:
    "忠实记录本楼实际发生的剧情，按已知正文提取时间、地点、出场人物与连贯叙事摘要；缺失依据的要素留空不编造，不分析情感、不把未来计划写成事实。",
  monthPrompt:
    "整理成连贯的月份剧情，合并重复日常，保留事件经过、实际结果及重要关联细节。",
  yearPrompt: "整理为精炼的年度经历，保留重要事件经过、结果与有意义的细节。",
  excludeTags: "think,thinking,options,ooc,drama,mutter,btztl,back_to_index2",
  tagFilterMode: "blacklist",
  whitelistTags: "",
  whitelistFallback: "cleaned",
  keepTag: "",
  excluded: [],
  rules: {
    default: {
      type: "tag",
      tag: "summary",
      group: 1,
      multiple: "review",
      version: 1,
    },
  },
  anniversaryInject: false,
};
const FORMAT_VERSION = "1.5";

export function fresh(owner) {
  return {
    schema: 1,
    formatVersion: FORMAT_VERSION,
    bookId: uid(),
    owner,
    revision: 0,
    activeBranchId: DEFAULT_BRANCH_ID,
    branches: [
      {
        id: DEFAULT_BRANCH_ID,
        name: "主时间线",
        parentBranchId: null,
        forkedFromSourceId: null,
        forkedAtIndex: null,
        createdAt: Date.now(),
        archivedHeadIndex: -1,
        archivedSignature: [],
      },
    ],
    branchAlert: null,
    records: [],
    archives: [],
    archiveDrafts: [],
    exportSnapshots: [],
    events: [],
    anniversaries: [],
    tombstones: [],
    tasks: [],
    logs: [],
    undo: [],
    growthCorrections: {},
    settings: clone(defaults),
  };
}

export function migrateDb(db, { readOnly = false } = {}) {
  if (!db || typeof db !== "object") return db;
  if (db.formatVersion != null && !/^1\.[0-5]$/.test(String(db.formatVersion)))
    throw Object.assign(Error("不支持的手账格式，已停止迁移"), { code: "UNSUPPORTED_FORMAT" });
  if (readOnly) db = clone(db);
  db.activeBranchId = db.activeBranchId || DEFAULT_BRANCH_ID;
  if (!Array.isArray(db.branches) || !db.branches.length) {
    db.branches = [
      {
        id: db.activeBranchId,
        name: "主时间线",
        parentBranchId: null,
        forkedFromSourceId: null,
        forkedAtIndex: null,
        createdAt: Date.now(),
        archivedHeadIndex: -1,
        archivedSignature: [],
      },
    ];
  } else if (!db.branches.some((b) => b.id === db.activeBranchId)) {
    db.branches.push({
      id: db.activeBranchId,
      name: "主时间线",
      parentBranchId: null,
      forkedFromSourceId: null,
      forkedAtIndex: null,
      createdAt: Date.now(),
      archivedHeadIndex: -1,
      archivedSignature: [],
    });
  }
  db.branchAlert ??= null;
  sanitizeMemories(db);
  for (const r of db.records ?? []) {
    if (!r) continue;
    if (!r.branchId && db.branches.length > 1) r.branchUnverified = true;
    r.branchId ??= db.activeBranchId;
    r.orderKey ??= r.sourceId ?? r.id;
    r.displayOnly ??= Boolean(r.rule || r.method === "extract");
    r.sourceState ??= "unverified";
    r.contentVersion ??= r.hash;
    r.sourceIds ??= r.sourceId ? [r.sourceId] : [];
    r.floorRange ??= [r.index ?? 0, r.index ?? 0];
    r.compositeKey = makeCompositeKey(r.sourceId, r.contentVersion, r.branchId);
    r.archivedState ??= "archived";
    if (!r.structured && typeof r.text === "string" && r.text) {
      const parsed = parseStructuredSummary(r.text, r.date?.value ?? "");
      r.structured = {
        time: parsed.time,
        location: parsed.location,
        people: parsed.people,
      };
    }
  }
  for (const a of db.archives ?? []) {
    if (a && !a.branchId) a.branchId = db.activeBranchId;
  }
  for (const t of db.tombstones ?? []) {
    if (t && !t.branchId) t.branchId = db.activeBranchId;
  }
  for (const task of db.tasks ?? []) {
    if (task && !task.branchId) task.branchId = db.activeBranchId;
  }
  db.formatVersion = FORMAT_VERSION;
  return db;
}
export const fingerprint = digest;
export function sanitizeMemories(db) {
  const sanitize = (item) => {
    if (!item) return;
    if (typeof item.text === "string") item.text = stripThinkAndReasoning(item.text);
    if (typeof item.rawOutput === "string") item.rawOutput = stripThinkAndReasoning(item.rawOutput);
    if (item.structured) {
      item.structured.time = sanitizeStructuredField(item.structured.time);
      item.structured.location = sanitizeStructuredField(item.structured.location);
      item.structured.people = sanitizePeopleList(item.structured.people);
    }
  };
  for (const collection of [db.records, db.archives, db.archiveDrafts, db.events]) for (const item of collection ?? []) sanitize(item);
  for (const task of db.tasks ?? []) {
    if (typeof task.raw === "string") task.raw = stripThinkAndReasoning(task.raw);
    for (const item of [...(task.details ?? []), ...(task.drafts ?? [])]) sanitize(item);
  }
}
const sourceHashCache = new WeakMap(),
  sourceIdentityCache = new WeakMap();
export function hiddenOwner(message) {
  return (
    message.extra?.storyJournalHidden === true ||
    (message.swipe_info ?? []).some(
      (s) => s?.extra?.storyJournalHidden === true,
    )
  );
}
export function setOwnedHidden(message, value) {
  message.extra ??= {};
  const extras = [
    message.extra,
    ...(message.swipe_info ?? [])
      .filter((x) => x && typeof x === "object")
      .map((x) => x.extra ?? (x.extra = {})),
  ];
  for (const extra of extras) {
    if (value) extra.storyJournalHidden = true;
    else delete extra.storyJournalHidden;
  }
}
const SYSTEM_MESSAGE_TYPES = new Set([
  "generic",
  "help",
  "welcome",
  "comment",
  "narrator",
  "slash_commands",
  "hotkeys",
  "macros",
  "group",
  "welcome_prompt",
  "assistant_note",
  "apple",
]);

export function isTrueSystemMessage(m) {
  if (!m) return false;
  if (hiddenOwner(m)) return false;
  if (m.is_user) return false;
  const role = String(m.role ?? "").trim().toLowerCase();
  if (["system", "tool", "function"].includes(role)) return true;
  if (!m.is_system) return false;
  const extraType = String(m.extra?.type ?? "").trim().toLowerCase();
  if (SYSTEM_MESSAGE_TYPES.has(extraType) || /^(?:tool|function)$/.test(extraType))
    return true;
  // System notices may have swipes too; their presence is not a role marker.
  if (/^(?:\[system\]|system)$/i.test(String(m.name ?? "").trim())) return true;
  // A hidden auxiliary floor can consist entirely of status/tool output. Keep
  // explicit assistant replies and ordinary manually hidden narrative intact.
  return role !== "assistant" && !cleanPreviewSnippet(m.mes);
}

const MANUAL_SUMMARY_HEADING_RE =
  /^(?:#{1,4}\s*)?(?:(?:【|\[)(?:前情提要|剧情总结|阶段总结|本轮总结|手动总结|历史摘要|剧情摘要|摘要总结|Story\s+Summary|Recap)(?:】|\])|(?:前情提要|剧情总结|阶段总结|本轮总结|手动总结|历史摘要|剧情摘要|摘要总结|Story\s+Summary|Recap)\s*[:：]?(?:\s|$))/i;
const MANUAL_SUMMARY_ONLY_TAG_RE =
  /<(?:manual_summary|recap|前情提要|总结)[^>]*>[\s\S]*?<\/(?:manual_summary|recap|前情提要|总结)>/gi;

export function isManualSummaryFloor(source) {
  if (!source) return false;
  if (source.manualSummary === true) return true;
  if (source.index === 0) return false;
  const body = String(source.raw ?? "");
  if (!body.includes("<")) return MANUAL_SUMMARY_HEADING_RE.test(body.trim());
  const raw = body
    .replace(/<!--[\s\S]*?-->/g, "")
    .trim();
  if (!raw) return false;
  const unwrapped = raw
    .replace(/^<user[_-]?input\b[^>]*>([\s\S]*)<\/user[_-]?input>$/i, "$1")
    .trim();
  if (MANUAL_SUMMARY_HEADING_RE.test(unwrapped)) {
    return true;
  }
  if (MANUAL_SUMMARY_ONLY_TAG_RE.test(unwrapped)) {
    const rest = unwrapped.replace(MANUAL_SUMMARY_ONLY_TAG_RE, "").trim();
    if (!rest || rest.length <= 16) return true;
  }
  if (source.user || isUserInputSource(source)) {
    if (/<summary\b[^>]*>[\s\S]*?<\/summary>/i.test(unwrapped)) {
      const rest = unwrapped
        .replace(/<summary\b[^>]*>[\s\S]*?<\/summary>/gi, "")
        .trim();
      if (!rest) return true;
    }
  }
  return false;
}

export async function sources(chat, { readOnly = false } = {}) {
  const seen = new Set();
  const duplicates = new Set();
  const rows = await Promise.all(
    chat.map(async (m, index) => {
      const original = m;
      if (readOnly) m = clone(m);
      m.extra ??= {};
      let id =
        sourceIdentityCache.get(original) ??
        m.extra.storyJournalId ??
        (m.swipe_info ?? []).find((x) => x?.extra?.storyJournalId)?.extra
          .storyJournalId ??
        uid();
      if (seen.has(id)) { duplicates.add(id); id = uid(); duplicates.add(id); }
      seen.add(id);
      sourceIdentityCache.set(original, id);
      m.extra.storyJournalId = id;
      for (const info of m.swipe_info ?? []) {
        if (!info || typeof info !== "object") continue;
        info.extra ??= {};
        info.extra.storyJournalId = id;
      }
      const owned = hiddenOwner(m);
      if (owned && m.is_system) m.extra.storyJournalHidden = true;
      const trueSystem = isTrueSystemMessage(m);
      const snapshot = {
        id,
        index,
        name: String(m.name ?? ""),
        raw: String(m.mes ?? ""),
        user: !!m.is_user,
        system: !!m.is_system,
        hidden: !!m.is_system,
        systemType: String(m.extra?.type ?? ""),
        isTrueSystem: trueSystem,
        owned,
      };
      snapshot.manualSummary = isManualSummaryFloor(snapshot);
      const cached = sourceHashCache.get(original);
      const hash =
        cached?.raw === snapshot.raw
          ? cached.hash
          : await fingerprint(snapshot.raw);
      sourceHashCache.set(original, { raw: snapshot.raw, hash });
      return { ...snapshot, hash };
    }),
  );
  for (const row of rows) if (duplicates.has(row.id)) row.ambiguous = true;
  return rows;
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function extract(raw, rule) {
  const sourceText = stripThinkAndReasoning(raw);
  let re;
  if (rule.type === "tag") {
    const t = escape(rule.tag);
    re = new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${t}\\s*>`, "gi");
  } else if (rule.type === "markers")
    re = new RegExp(
      escape(rule.start) + "([\\s\\S]*?)" + escape(rule.end),
      "g",
    );
  else
    re = new RegExp(rule.pattern, (rule.flags ?? "").replace(/g/g, "") + "g");
  const matches = [...sourceText.matchAll(re)]
    .map((m) => {
      const inner = m[Number(rule.group ?? 1)]?.trim();
      if (!inner) return "";
      return rule.type === "tag" ? stripNestedTags(inner) : inner;
    })
    .filter(Boolean);
  if (!matches.length) throw Error("没有完整可用摘要");
  if (matches.length > 1 && (rule.multiple ?? "review") === "review")
    throw Error("匹配多份摘要，需要核对");
  return rule.multiple === "last"
    ? matches.at(-1)
    : rule.multiple === "join"
      ? matches.join("\n")
      : matches[0];
}
function parseTagList(value) {
  if (Array.isArray(value)) {
    return value.map((x) => String(x ?? "").trim()).filter(Boolean);
  }
  return String(value ?? "")
    .split(/[,，;；\r\n]+/)
    .map((x) => x.trim().replace(/^<|\/?>$/g, "").trim())
    .filter(Boolean);
}

function stripNoiseAndExcludeTags(text, excludeList) {
  let t = String(text ?? "");
  // Strip HTML comments and non-narrative directive markers like <Request:...> and <back_to_index2>
  t = t
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<Request:[^>]*>/gi, "")
    .replace(
      /<back_to_index2\b[^>]*>(?:[\s\S]*?<\/back_to_index2\s*>)?/gi,
      "",
    );
  for (const tag of excludeList) {
    const esc = escape(tag);
    // Remove paired blocks <tag ...>...</tag>
    t = t.replace(
      new RegExp(`<${esc}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${esc}\\s*>`, "gi"),
      "",
    );
    // Remove standalone / self-closing / stray tags like <back_to_index2> or <btztl/>
    t = t.replace(new RegExp(`<\\/?${esc}(?:\\s[^>]*)?\\/?>`, "gi"), "");
  }
  return t.replace(/\n{3,}/g, "\n\n").trim();
}

export function clean(raw, s = defaults) {
  let t = stripThinkAndReasoning(raw);
  const excludeList = parseTagList(
    s?.excludeTags ?? defaults.excludeTags,
  );
  const whitelistList = parseTagList(s?.whitelistTags ?? "");
  const isWhitelistMode =
    s?.tagFilterMode === "whitelist" && whitelistList.length > 0;

  if (isWhitelistMode) {
    const union = whitelistList.map((tag) => escape(tag)).join("|");
    const re = new RegExp(
      `<(${union})(?:\\s[^>]*)?>([\\s\\S]*?)<\\/\\1\\s*>`,
      "gi",
    );
    const extracted = [];
    for (const m of t.matchAll(re)) {
      const inner = stripNoiseAndExcludeTags(m[2], excludeList);
      if (inner) extracted.push(inner);
    }
    if (extracted.length) {
      return extracted.join("\n").trim();
    }
    if (s?.whitelistFallback === "strict") {
      throw Error("正文白名单标签未匹配");
    }
    return stripNoiseAndExcludeTags(t, excludeList);
  }

  if (s?.keepTag) {
    const x = t.match(
      new RegExp(
        "<" +
          escape(s.keepTag) +
          "(?:\\s[^>]*)?>([\\s\\S]*?)<\\/" +
          escape(s.keepTag) +
          "\\s*>",
        "i",
      ),
    );
    if (!x) throw Error("正文保留范围未匹配");
    t = x[1];
  }
  return stripNoiseAndExcludeTags(t, excludeList);
}

const COMMON_HTML_TAGS = new Set([
  "p",
  "br",
  "hr",
  "b",
  "i",
  "u",
  "s",
  "em",
  "strong",
  "span",
  "div",
  "a",
  "img",
  "ul",
  "ol",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "code",
  "pre",
  "table",
  "tr",
  "td",
  "th",
  "font",
  "center",
  "small",
  "sub",
  "sup",
  "style",
  "script",
]);
const KNOWN_NOISE_TAGS = new Set([
  "think",
  "thinking",
  "options",
  "ooc",
  "drama",
  "mutter",
  "btztl",
  "back_to_index2",
  "status",
  "status_bar",
  "statusbar",
  "hud",
  "details",
  "summary",
]);

export function scanChatTags(src = []) {
  const counts = new Map();
  for (const s of src ?? []) {
    const raw = String(s?.raw ?? "");
    const seenInFloor = new Set();
    for (const m of raw.matchAll(/<([A-Za-z\u4e00-\u9fff][\w\u4e00-\u9fff-]*)(?:\s[^>]*)?>/g)) {
      const tag = m[1];
      const lower = tag.toLowerCase();
      if (COMMON_HTML_TAGS.has(lower) || lower === "request") continue;
      if (seenInFloor.has(tag)) continue;
      seenInFloor.add(tag);
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .map(([tag, count]) => ({
      tag,
      count,
      isNoise: KNOWN_NOISE_TAGS.has(tag.toLowerCase()),
    }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}
export const dateInfo = recognizeDate;
function recordContentVersionMatch(r, by) {
  const ids =
    Array.isArray(r.sourceIds) && r.sourceIds.length
      ? r.sourceIds
      : r.sourceId
        ? [r.sourceId]
        : [];
  if (!ids.length) return { status: "missing", primary: null, resolved: [], currentVersion: "" };
  const resolved = ids.map((id) => by.get(id));
  if (resolved.some((x) => !x)) {
    return { status: "missing", primary: by.get(r.sourceId) ?? null, resolved: [], currentVersion: "" };
  }
  const expectedVersion = r.contentVersion ?? r.hash;
  const currentVersion =
    resolved.length === 1
      ? resolved[0].hash
      : resolved.map((x) => x.hash).join("+");
  const matches =
    currentVersion === expectedVersion;
  return {
    status: matches ? "match" : "changed",
    primary: by.get(r.sourceId) ?? resolved.at(-1),
    resolved,
    currentVersion,
  };
}

export function buildRpTurns(db, src = []) {
  return collectTurns(db, src);
}

// Reconciliation only needs full turn objects for recorded primary IDs.
// Visit all boundaries so single-source eligibility stays identical.
function collectTurns(db, src, wanted, singles) {
  const branchId = activeBranchId(db);
  const excludedIds = db?.settings?.excludedSourceIds
    ? new Set(db.settings.excludedSourceIds)
    : null;
  const excludedIndexes = new Set(db?.settings?.excluded ?? []);
  const isExcluded = (s) =>
    excludedIds ? excludedIds.has(s.id) : excludedIndexes.has(s.index);

  const turns = [];
  let pendingUsers = [];

  for (const s of src ?? []) {
    if (!s) continue;
    // Never skip user-hidden RP floors (s.hidden / s.system without isTrueSystem).
    // Only skip genuine SillyTavern system notices, explicitly excluded floors,
    // and user manually-inserted summary floors.
    if (s.isTrueSystem || isExcluded(s) || isManualSummaryFloor(s)) continue;

    if (s.index === 0) {
      singles?.add(s.id);
      if (wanted && !wanted.has(s.id)) continue;
      turns.push({
        turnIndex: 0,
        isOpening: true,
        sources: [s],
        primary: s,
        userSources: [],
        id: s.id,
        sourceId: s.id,
        sourceIds: [s.id],
        index: s.index,
        startIndex: s.index,
        endIndex: s.index,
        hash: s.hash,
        primaryHash: s.hash,
        contentVersion: s.hash,
        branchId,
        compositeKey: makeCompositeKey(s.id, s.hash, branchId),
        raw: s.raw,
        user: !!s.user,
      });
      continue;
    }

    if (s.user || isUserInputSource(s)) {
      pendingUsers.push(s);
      continue;
    }

    if (!pendingUsers.length) singles?.add(s.id);
    if (wanted && !wanted.has(s.id)) {
      pendingUsers = [];
      continue;
    }
    const turnSources = [...pendingUsers, s];
    pendingUsers = [];
    const contentVersion =
      turnSources.length === 1
        ? s.hash
        : turnSources.map((x) => x.hash).join("+");
    turns.push({
      turnIndex: turns.length,
      isOpening: false,
      sources: turnSources,
      primary: s,
      userSources: turnSources.slice(0, -1),
      id: s.id,
      sourceId: s.id,
      sourceIds: turnSources.map((x) => x.id),
      index: s.index,
      startIndex: turnSources[0].index,
      endIndex: s.index,
      hash: contentVersion,
      primaryHash: s.hash,
      contentVersion,
      branchId,
      compositeKey: makeCompositeKey(s.id, contentVersion, branchId),
      raw: turnSources.map((x) => x.raw).join("\n"),
      user: false,
    });
  }

  for (const turn of turns) {
    turn.bookId = db?.bookId;
    turn.sourceRefs = turn.sources.map(({id, hash}) => ({id, hash}));
  }
  turns.trailingUsers = pendingUsers;
  return turns;
}

export function isTurnTombstoned(db, turn, branchId = activeBranchId(db)) {
  const version = turn.contentVersion ?? turn.hash;
  return (db?.tombstones ?? []).some(
    (t) =>
      (!t.branchId || t.branchId === branchId) &&
      t.sourceId === turn.primary.id &&
      (t.hash === version || t.hash === turn.primary.hash),
  );
}

export function findTurnRecord(db, turn, branchId = activeBranchId(db)) {
  const version = turn.contentVersion ?? turn.hash;
  if (turn.bookId && turn.bookId !== db.bookId || turn.branchId !== branchId) return null;
  return db.records.find(r => !r.imported && r.valid &&
    (r.branchId ?? DEFAULT_BRANCH_ID) === branchId &&
    r.sourceId === turn.sourceId && (r.contentVersion ?? r.hash) === version &&
    r.sourceState === "complete" && r.bookId === db.bookId && sameSources(r, turn)) ?? null;
}

function sameSources(r, turn) {
  return (!r.sourceRefs || r.sourceRefs.length === turn.sources.length) &&
    r.sourceIds?.length === turn.sourceIds.length &&
    r.sourceIds.every((id, i) => id === turn.sourceIds[i] &&
      (!r.sourceRefs || (r.sourceRefs[i]?.id === id && r.sourceRefs[i]?.hash === turn.sources[i].hash)));
}

export function isTurnArchived(db, turn, branchId = activeBranchId(db)) {
  // Preserve legacy reading history without automatically paying to regenerate it.
  return !!findTurnRecord(db, turn, branchId) || db.records.some(r =>
    !r.imported && r.valid && r.branchId === branchId &&
    r.sourceId === turn.sourceId && (r.contentVersion === turn.primaryHash || r.contentVersion === turn.contentVersion));
}

export function pendingTurns(db, src = [], start = 0, end = src.length - 1) {
  const branchId = activeBranchId(db);
  return buildRpTurns(db, src).filter(
    (turn) =>
      turn.endIndex >= start &&
      turn.startIndex <= end &&
      !isTurnTombstoned(db, turn, branchId) &&
      !isTurnArchived(db, turn, branchId),
  );
}

export function detectTimelineState(db, src = []) {
  return timelineState(db, src, new Map((src ?? []).map((x) => [x.id, x])));
}
function timelineState(db, src, by) {
  const branchId = activeBranchId(db);
  const excluded = new Set(db?.settings?.excludedSourceIds ?? []);
  const branchRecords = (db?.records ?? []).filter(
    (r) =>
      !r.imported &&
      (r.branchId ?? DEFAULT_BRANCH_ID) === branchId &&
      !excluded.has(r.sourceId),
  );
  // Deduplicate by sourceId (preferring the latest record for each sourceId in this branch)
  const latestBySource = new Map();
  for (const r of branchRecords) {
    const prev = latestBySource.get(r.sourceId);
    if (!prev || (r.updatedAt ?? 0) >= (prev.updatedAt ?? 0)) {
      latestBySource.set(r.sourceId, r);
    }
  }
  const uniqueArchived = [...latestBySource.values()].sort(
    (a, b) => (a.index ?? 0) - (b.index ?? 0),
  );
  if (!uniqueArchived.length) {
    return {
      kind: "normal",
      branchId,
      totalArchived: 0,
      matchedCount: 0,
      missing: [],
      changed: [],
      lastMatchedIndex: -1,
      hasNewTailAfterRollback: false,
    };
  }
  const missing = [];
  const changed = [];
  let matchedCount = 0;
  let lastMatchedIndex = -1;
  const archivedSourceIds = new Set(
    uniqueArchived.flatMap((r) =>
      Array.isArray(r.sourceIds) && r.sourceIds.length ? r.sourceIds : [r.sourceId],
    ),
  );
  for (const r of uniqueArchived) {
    const check = recordContentVersionMatch(r, by);
    if (check.status === "missing") {
      missing.push({ sourceId: r.sourceId, hash: r.hash, index: r.index });
    } else if (check.status === "changed") {
      changed.push({ sourceId: r.sourceId, hash: r.hash, index: check.primary?.index ?? r.index });
    } else {
      matchedCount++;
      const idx = check.primary?.index ?? r.index;
      if (idx > lastMatchedIndex) lastMatchedIndex = idx;
    }
  }
  const hasNewTailAfterRollback =
    missing.length > 0 &&
    src.some((s) => s.index > lastMatchedIndex && !archivedSourceIds.has(s.id));
  const kind =
    missing.length > 0
      ? hasNewTailAfterRollback
        ? "diverged"
        : "rollback"
      : changed.length > 0
        ? "modified_archived"
        : "normal";
  return {
    kind,
    branchId,
    totalArchived: uniqueArchived.length,
    matchedCount,
    missing,
    changed,
    lastMatchedIndex,
    hasNewTailAfterRollback,
  };
}

function refreshBranchSignature(db, src) {
  const branchId = activeBranchId(db);
  const branch = (db.branches ?? []).find((b) => b.id === branchId);
  if (!branch) return;
  const validRecs = (db.records ?? [])
    .filter(
      (r) =>
        !r.imported &&
        (r.branchId ?? DEFAULT_BRANCH_ID) === branchId &&
        r.valid,
    )
    .sort((a, b) => a.index - b.index);
  if (validRecs.length >= (branch.archivedSignature?.length ?? 0)) {
    branch.archivedSignature = validRecs.map((r) => ({
      sourceId: r.sourceId,
      hash: r.hash,
      index: r.index,
    }));
    branch.archivedHeadIndex = validRecs.at(-1)?.index ?? -1;
  }
}

export function forkMemoryBranch(db, src = [], options = {}) {
  migrateDb(db);
  repairTurnProvenance(db, src);
  const prevBranchId = activeBranchId(db);
  const state = detectTimelineState(db, src);
  const newBranchId = "branch-" + uid();
  const branchNumber = db.branches.length + 1;
  const by = new Map((src ?? []).map((x) => [x.id, x]));
  const matchingPrefix = (db.records ?? []).filter(
    (r) =>
      !r.imported &&
      (r.branchId ?? DEFAULT_BRANCH_ID) === prevBranchId &&
      recordContentVersionMatch(r, by).status === "match",
  );
  const forkedFrom = matchingPrefix
    .slice()
    .sort((a, b) => (by.get(b.sourceId)?.index ?? -1) - (by.get(a.sourceId)?.index ?? -1))[0];
  const newBranch = {
    id: newBranchId,
    name: options.name || `剧情分支 #${branchNumber}`,
    parentBranchId: prevBranchId,
    forkedFromSourceId: forkedFrom?.sourceId ?? null,
    forkedAtIndex: forkedFrom ? by.get(forkedFrom.sourceId).index : state.lastMatchedIndex,
    createdAt: Date.now(),
    reason: options.reason || "回退后产生新剧情分支",
    archivedHeadIndex: forkedFrom ? by.get(forkedFrom.sourceId).index : -1,
    archivedSignature: [],
  };
  db.branches.push(newBranch);

  // Inherit consistent matching prefix records into the new branch under new composite keys;
  // all old-branch records remain completely preserved under prevBranchId!
  const idRemap = new Map();
  for (const r of matchingPrefix) {
    const s = by.get(r.sourceId);
    const check = recordContentVersionMatch(r, by);
    const nextId = uid();
    idRemap.set(r.id, nextId);
    const ver = check.currentVersion || s.hash;
    db.records.push({
      ...clone(r),
      id: nextId,
      index: s.index,
      branchId: newBranchId,
      hash: ver,
      contentVersion: ver,
      sourceIds: [...(r.sourceIds?.length ? r.sourceIds : [s.id])],
      primaryHash: r.primaryHash ?? s.hash,
      compositeKey: makeCompositeKey(s.id, ver, newBranchId),
      inheritedFrom: r.id,
      valid: true,
      updatedAt: Date.now(),
    });
  }

  // Inherit valid archives whose ALL sources were inherited cleanly into the new branch.
  for (const a of db.archives ?? []) {
    if ((a.branchId ?? DEFAULT_BRANCH_ID) !== prevBranchId || !a.sources?.length) continue;
    if (!a.sources.every((x) => idRemap.has(x.id))) continue;
    db.archives.push({
      ...clone(a),
      id: uid(),
      branchId: newBranchId,
      sources: a.sources.map((x) => ({ ...x, id: idRemap.get(x.id) })),
      inheritedFrom: a.id,
      valid: true,
    });
  }

  db.activeBranchId = newBranchId;
  db.branchAlert = null;
  reconcile(db, src);
  log(
    db,
    "分支",
    `已建立新记忆分支「${newBranch.name}」（继承 ${matchingPrefix.length} 条一致历史摘要，保留原分支版本）`,
  );
  return newBranch;
}

export function switchMemoryBranch(db, src = [], branchId) {
  migrateDb(db);
  if (!db.branches.some((b) => b.id === branchId)) {
    throw Error("目标记忆分支不存在");
  }
  db.activeBranchId = branchId;
  db.branchAlert = null;
  reconcile(db, src);
  log(db, "分支", `已切换至记忆分支：${branchId}`);
  return db;
}

export function slidingWindowState(db, src = []) {
  const branchId = activeBranchId(db);
  const n = Number(db?.settings?.window ?? 5);
  const windowSize = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 5;
  const turns = buildRpTurns(db, src);
  const cutoffTurn = Math.max(0, turns.length - windowSize);
  const windowTurns = turns.slice(cutoffTurn);
  const outsideTurns = turns.slice(0, cutoffTurn);

  // O(R + T) indexed lookup instead of O(T * R) repeated linear scans
  const recordsBySource = new Map();
  for (const r of db?.records ?? []) {
    if (!r || r.imported || !r.valid || (r.branchId ?? DEFAULT_BRANCH_ID) !== branchId) continue;
    let bucket = recordsBySource.get(r.sourceId);
    if (!bucket) recordsBySource.set(r.sourceId, (bucket = []));
    bucket.push(r);
  }
  const tombstonesBySource = new Map();
  for (const t of db?.tombstones ?? []) {
    if (!t || (t.branchId && t.branchId !== branchId)) continue;
    let bucket = tombstonesBySource.get(t.sourceId);
    if (!bucket) tombstonesBySource.set(t.sourceId, (bucket = []));
    bucket.push(t);
  }
  const isTurnHandled = (turn) => {
    const tBucket = tombstonesBySource.get(turn.primary.id);
    if (tBucket) {
      const version = turn.contentVersion ?? turn.hash;
      if (tBucket.some((t) => t.hash === version || t.hash === turn.primary.hash)) return true;
    }
    if (turn.bookId && turn.bookId !== db.bookId) return false;
    if (turn.branchId !== branchId) return false;
    const rBucket = recordsBySource.get(turn.sourceId);
    if (!rBucket) return false;
    const version = turn.contentVersion ?? turn.hash;
    return rBucket.some((r) => {
      if (r.contentVersion === turn.primaryHash || r.contentVersion === turn.contentVersion) return true;
      return (r.contentVersion ?? r.hash) === version &&
        r.sourceState === "complete" && r.bookId === db.bookId && sameSources(r, turn);
    });
  };

  const slidOutPendingTurns = [];
  const allPendingTurns = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (isTurnHandled(turn)) continue;
    allPendingTurns.push(turn);
    if (i < cutoffTurn) slidOutPendingTurns.push(turn);
  }

  const cutoff =
    windowTurns.length > 0 ? windowTurns[0].startIndex : turns.trailingUsers[0]?.index ?? src.length;
  const windowFloors = src.slice(cutoff);
  const outsideFloors = src.slice(0, cutoff);
  const slidOutPending = slidOutPendingTurns.map((t) => t.primary);
  const defaultRange = {
    start: allPendingTurns[0]?.startIndex ?? Math.max(0, src.length - 1),
    end: allPendingTurns.at(-1)?.endIndex ?? Math.max(0, src.length - 1),
    hasPending: allPendingTurns.length > 0,
    pendingCount: allPendingTurns.length,
    pendingTurns: allPendingTurns.length,
  };
  return {
    trailingUsers: turns.trailingUsers,
    windowSize,
    cutoff,
    cutoffTurn,
    turns,
    windowTurns,
    outsideTurns,
    windowFloors,
    outsideFloors,
    slidOutPending,
    slidOutPendingTurns,
    pendingTurns: allPendingTurns,
    defaultRange,
  };
}

export function reconcile(db, src, { readOnly = false } = {}) {
  if (readOnly) db = clone(db);
  invalidateDerivedCache(db);
  selectionIndex(db, src);
  return db;
}

function reconcileSources(db, src) {
  sanitizeMemories(db);
  repairTurnProvenance(db, src);
  const branchId = activeBranchId(db);
  const by = new Map(src.map((x) => [x.id, x]));
  const excludedSet = new Set(db.settings.excludedSourceIds ?? []);
  for (const r of db.records) {
    if (r.imported) continue;
    const recBranch = r.branchId ?? DEFAULT_BRANCH_ID;
    r.branchId = recBranch;
    r.contentVersion ??= r.hash;
    r.sourceIds ??= r.sourceId ? [r.sourceId] : [];
    r.compositeKey = makeCompositeKey(r.sourceId, r.contentVersion, recBranch);
    const check = recordContentVersionMatch(r, by);
    const anyExcluded = r.sourceIds.some((id) => excludedSet.has(id));
    r.valid =
      recBranch === branchId &&
      (!r.bookId || r.bookId === db.bookId) &&
      (r.sourceIds.length <= 1 || r.sourceState !== "unverified") &&
      check.status === "match" &&
      !anyExcluded;
    if (check.primary) r.index = check.primary.index;
    if (check.resolved.length) {
      r.floorRange = [
        check.resolved[0].index,
        check.resolved.at(-1).index,
      ];
    }
    if (r.date?.anchor) {
      const a = by.get(r.date.anchor.sourceId);
      r.date.anchorInvalid = !a || a.hash !== r.date.anchor.hash;
    }
  }
  refreshDerived(db);
  const state = timelineState(db, src, by);
  if (state.kind === "rollback") {
    db.branchAlert = {
      kind: "rollback",
      branchId,
      missingCount: state.missing.length,
      lastMatchedIndex: state.lastMatchedIndex,
      message: `检测到对话已大幅回退至已归档楼层（缺失 ${state.missing.length} 条已归档摘要）。历史版本已完整保留，建议进行记忆重整或新建记忆分支。`,
      at: Date.now(),
    };
  } else if (state.kind === "diverged") {
    db.branchAlert = {
      kind: "diverged",
      branchId,
      missingCount: state.missing.length,
      lastMatchedIndex: state.lastMatchedIndex,
      message: `检测到回退后产生了新的剧情走向（涉及 ${state.missing.length} 条历史已归档摘要）。建议建立新的记忆分支以隔离旧分支摘要。`,
      at: Date.now(),
    };
  } else {
    db.branchAlert = null;
    refreshBranchSignature(db, src);
  }
  // A middle record can be rebound without changing the array or revision.
  const sourcesCurrent = sourceGuard(src);
  const provenance = db.records.map(r => ({
    record:r, id:r.id, primary:r.sourceId, ids:r.sourceIds?.slice(),
    version:r.contentVersion ?? r.hash, branch:r.branchId, book:r.bookId,
    imported:r.imported, primaryHash:r.primaryHash, unverified:r.branchUnverified,
    evidence:r.pendingEvidence, refs:r.sourceRefs?.map(v => [v?.id, v?.hash]), anchor:r.date?.anchor?.sourceId,
    anchorHash:r.date?.anchor?.hash,
  }));
  function current() {
    if (db.records.length !== provenance.length || !sourcesCurrent()) return false;
    for (let i = 0; i < provenance.length; i++) {
      const x = provenance[i], r = db.records[i];
      if (x.record !== r || x.id !== r.id || x.primary !== r.sourceId ||
          x.version !== (r.contentVersion ?? r.hash) || x.branch !== r.branchId ||
          x.book !== r.bookId || x.imported !== r.imported || x.primaryHash !== r.primaryHash ||
          x.unverified !== r.branchUnverified || x.evidence !== r.pendingEvidence ||
          x.refs?.length !== r.sourceRefs?.length ||
          x.anchor !== r.date?.anchor?.sourceId || x.anchorHash !== r.date?.anchor?.hash ||
          x.ids?.length !== r.sourceIds?.length) return false;
      for (let k = 0; k < (x.refs?.length ?? 0); k++)
        if (x.refs[k][0] !== r.sourceRefs[k]?.id || x.refs[k][1] !== r.sourceRefs[k]?.hash) return false;
      for (let k = 0; k < (x.ids?.length ?? 0); k++)
        if (x.ids[k] !== r.sourceIds[k]) return false;
    }
    return true;
  }
  return { by, lines: new WeakMap(), current,
    scopes: new Map(), counters: new WeakMap(), fills: new WeakMap() };
}
function bindRevisions(db) {
  const by = new Map(db.records.map(r => [r.id, r.revision]));
  for (const item of [...db.events, ...db.anniversaries]) {
    if (!item.sources?.length) continue;
    item.sourceRevisions ??= item.sources.map(id => ({id, revision: by.get(id)}));
  }
}

function refreshDerived(db) {
  bindRevisions(db);
  const branchId = activeBranchId(db);
  const valid = new Map(
    db.records.filter((r) => r.valid).map((r) => [r.id, r]),
  );
  for (const a of [...db.archives, ...(db.archiveDrafts ?? [])]) {
    const arcBranch = a.branchId ?? DEFAULT_BRANCH_ID;
    a.branchId = arcBranch;
    a.valid =
      (a.imported || arcBranch === branchId) &&
      a.sources.length > 0 &&
      a.sources.every(
        (x) =>
          valid.has(x.id) && valid.get(x.id).revision === x.revision &&
          !valid.get(x.id)?.date?.anchorInvalid,
      );
  }
  for (const a of db.archives)
    a.needsUpdate =
      !a.imported && a.kind !== "range" && (a.branchId ?? DEFAULT_BRANCH_ID) === branchId &&
      db.records.some(
        (r) =>
          r.valid &&
          !r.retired &&
          (!a.scopeKey || a.scopeKey === (a.period?.length === 4 ? "year:" : "month:") + a.period + ":" + floorScope(r).scopeKey) &&
          r.date.value.startsWith(a.period ?? "\u0000") &&
          !a.sources.some((s) => s.id === r.id),
      );
  const matches = item => (!item.branchId || item.branchId === branchId) &&
    (item.sources ?? []).every(id => valid.has(id) &&
      item.sourceRevisions.some(x => x.id === id && x.revision === valid.get(id).revision));
  for (const e of db.events)
    e.valid = !e.retired && e.sources.length > 0 && matches(e);
  for (const a of db.anniversaries)
    a.valid = matches(a) && (!a.eventId || db.events.some(e => e.id === a.eventId && e.valid));
}

const singleTurnSources = new WeakMap();

function repairTurnProvenance(db, src) {
  const wanted = new Set(db.records.map(r => r.sourceId)), singles = new Set();
  const turns = new Map(collectTurns(db, src, wanted, singles).map(t => [t.sourceId, t]));
  // Only legacy turns without sourceRefs need a secondary hash frequency map.
  const counts = new Map(), hashes = db.records.some(r => !r.sourceRefs) ? new Map() : null;
  for (const s of src) {
    counts.set(s.id, (counts.get(s.id) ?? 0) + 1);
    if (hashes) hashes.set(s.hash, (hashes.get(s.hash) ?? 0) + 1);
  }
  for (const s of src) {
    singleTurnSources.delete(s);
    if (!s.ambiguous && counts.get(s.id) === 1 && singles.has(s.id))
      singleTurnSources.set(s, db);
  }
  for (const r of db.records) {
    if (r.imported || (r.branchId ?? DEFAULT_BRANCH_ID) !== activeBranchId(db)) continue;
    const turn = turns.get(r.sourceId);
    r.sourceState = "unverified";
    r.displayOnly ??= Boolean(r.rule || r.method === "extract");
    if (!turn || r.branchUnverified || (r.bookId && r.bookId !== db.bookId) ||
        turn.sources.some(s => !s.id || !s.hash || counts.get(s.id) !== 1 || s.ambiguous) ||
        (r.primaryHash && r.primaryHash !== turn.primaryHash) ||
        (r.contentVersion ?? r.hash) !== turn.contentVersion) continue;
    if (!sameSources(r, turn)) {
      if (r.sourceIds?.length && (r.sourceIds.length !== 1 || r.sourceIds[0] !== turn.sourceId)) continue;
      if (!r.sourceRefs && turn.userSources.some(s => hashes.get(s.hash) !== 1)) continue;
      if (!sameSources({...r, sourceIds: turn.sourceIds}, turn)) continue;
      r.sourceIds = [...turn.sourceIds];
      r.pendingEvidence = true;
    }
    if (!r.sourceRefs || !r.bookId || !r.primaryHash) r.pendingEvidence = true;
    r.primaryHash ??= turn.primaryHash;
    r.sourceRefs ??= turn.sourceRefs;
    r.bookId ??= db.bookId;
    r.sourceState = r.pendingEvidence ? "pending" : "complete";
  }
}

// Only the caller with a verified server snapshot can release repaired evidence.
export function confirmEvidence(db, stored) {
  if (!stored || !db.bookId || stored.bookId !== db.bookId || stored.owner !== db.owner ||
      stored.revision !== db.revision || activeBranchId(stored) !== activeBranchId(db)) return 0;
  let count = 0;
  for (const r of db.records) {
    if (!r.valid || r.branchId !== activeBranchId(db) || r.sourceState !== "pending") continue;
    if (!stored.records?.some(x => x.id === r.id && x.revision === r.revision &&
        x.branchId === r.branchId && x.contentVersion === r.contentVersion &&
        JSON.stringify(x.sourceIds) === JSON.stringify(r.sourceIds) &&
        JSON.stringify(x.sourceRefs) === JSON.stringify(r.sourceRefs))) continue;
    delete r.pendingEvidence;
    r.sourceState = "complete";
    count++;
  }
  return count;
}

export function contextEligible(db, r, { allowRetired = false } = {}) {
  return Boolean(r?.valid && !r.imported && !r.displayOnly && (!r.retired || allowRetired) &&
    r.branchId === activeBranchId(db) && r.bookId === db.bookId &&
    r.sourceState === "complete" && !r.date?.anchorInvalid && (r.text?.trim() || (allowRetired && r.retired)));
}
function selectionIndex(db, src) {
  const read = () => getOrBuildDerived(db, src, () => reconcileSources(db, src), "selection");
  const index = read();
  if (index.current()) return index;
  invalidateDerivedCache(db);
  return read();
}

export function active(db, src) {
  selectionIndex(db, src);
  return db.records.filter((r) => r.valid && !r.retired);
}
export function upsert(db, sOrTurn, text, extra = {}) {
  const isTurn = Boolean(sOrTurn?.primary && Array.isArray(sOrTurn?.sources));
  const primary = isTurn ? sOrTurn.primary : sOrTurn;
  const turnSources = isTurn ? sOrTurn.sources : [primary];
  const sourceIds = turnSources.map((x) => x.id);
  const contentVersion = isTurn
    ? sOrTurn.contentVersion
    : (extra.contentVersion ?? primary.hash);
  const combinedRaw = isTurn
    ? sOrTurn.raw
    : String(primary.raw ?? "");
  const floorRange = isTurn
    ? [sOrTurn.startIndex, sOrTurn.endIndex]
    : [primary.index, primary.index];
  const branchId = extra.branchId ?? activeBranchId(db);
  const compositeKey = makeCompositeKey(primary.id, contentVersion, branchId);
  const old = db.records.find(
    (r) =>
      r.sourceId === primary.id &&
      (r.contentVersion === contentVersion ||
        r.hash === contentVersion ||
        r.hash === primary.hash) &&
      (r.branchId ?? DEFAULT_BRANCH_ID) === branchId &&
      !r.imported,
  );
  if (isTurn && (sOrTurn.branchId !== branchId || branchId !== activeBranchId(db) ||
      sOrTurn.bookId && sOrTurn.bookId !== db.bookId)) return false;
  if (isTurn && (new Set(sourceIds).size !== sourceIds.length ||
      turnSources.some(s => !s.id || !s.hash || s.ambiguous) ||
      primary.id !== sourceIds.at(-1) || contentVersion !== turnSources.map(s => s.hash).join("+")))
    return false;
  if (old?.manual || old?.protected) return false;
  if (
    db.tombstones.some(
      (t) =>
        t.sourceId === primary.id &&
        (t.hash === contentVersion || t.hash === primary.hash) &&
        (!t.branchId || t.branchId === branchId),
    )
  )
    return false;
  const parsed = parseStructuredSummary(
    extra.structured ? { ...extra.structured, text } : text,
  );
  const cleanText = stripThinkAndReasoning(parsed.text || text);
  if (!cleanText) throw Error("没有完整可用摘要");
  const previous = db.records
    .filter(
      (r) =>
        r.valid &&
        !r.imported &&
        (r.branchId ?? DEFAULT_BRANCH_ID) === branchId &&
        r.index < primary.index &&
        r.date.value &&
        !r.date.conflict &&
        !r.date.anchorInvalid,
    )
    .sort((a, b) => b.index - a.index)[0];
  const anchor = previous?.date.value ?? db.settings.timeAnchor ?? "";
  // Extract explicitly written time/location/people from status bar & raw text as reliable non-fabricated fallback
  const rawMeta = extractRawMetadata(combinedRaw, cleanText, anchor);
  const effectiveTimeText = parsed.time || rawMeta.time;
  let date = detectStoryDate(
    combinedRaw,
    effectiveTimeText ? `${effectiveTimeText} ${cleanText}` : cleanText,
    anchor,
  );
  if (date.inferred || date.historicalCandidates?.length) {
    if (previous)
      date.anchor = { sourceId: previous.sourceId, hash: previous.primaryHash ?? previous.hash };
  }
  if (db.settings.timeTag || db.settings.timePattern) {
    try {
      const rule = db.settings.timePattern
        ? {
            type: "regex",
            pattern: db.settings.timePattern,
            flags: "",
            group: 1,
            multiple: "review",
          }
        : {
            type: "tag",
            tag: db.settings.timeTag,
            group: 1,
            multiple: "review",
          };
      const status = dateInfo(extract(combinedRaw, rule), anchor);
      if (status.value) {
        let body = combinedRaw;
        if (db.settings.timeTag)
          body = body.replace(
            new RegExp(
              "<" +
                escape(db.settings.timeTag) +
                "[^>]*>[\\s\\S]*?<\\/" +
                escape(db.settings.timeTag) +
                ">",
              "g",
            ),
            "",
          );
        const narrative = dateInfo(body, anchor);
        const compatible =
          !narrative.value ||
          narrative.value.startsWith(status.value) ||
          status.value.startsWith(narrative.value);
        date = compatible
          ? {
              ...(narrative.value.length > status.value.length
                ? narrative
                : status),
              source: "状态栏/正文核对",
              conflict: narrative.conflict || false,
            }
          : {
              ...narrative,
              conflict: true,
              candidates: [narrative, status],
              basis: "正文与状态栏日期冲突",
            };
      }
    } catch (e) {
      date = { ...date, statusError: e.message };
    }
  }
  const structured = {
    time:
      parsed.time ||
      (date.value && !date.conflict ? date.value : "") ||
      rawMeta.time,
    location: parsed.location || rawMeta.location,
    people: parsed.people.length ? parsed.people : rawMeta.people,
  };
  const r = {
    id: old?.id ?? uid(),
    sourceId: primary.id,
    sourceIds,
    index: primary.index,
    floorRange,
    isOpening: isTurn ? !!sOrTurn.isOpening : primary.index === 0,
    turnIndex: isTurn ? sOrTurn.turnIndex : undefined,
    hash: contentVersion,
    primaryHash: primary.hash,
    contentVersion,
    branchId,
    compositeKey,
    archivedState: "archived",
    text: cleanText,
    structured,
    revision: (old?.revision ?? 0) + 1,
    date,
    valid: true,
    manual: false,
    protected: false,
    createdAt: old?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    ...extra,
    bookId: db.bookId,
    sourceId: primary.id,
    orderKey: primary.id,
    sourceRefs: turnSources.map(({id, hash}) => ({id, hash})),
    sourceState: (isTurn || singleTurnSources.get(primary) === db) ? "complete" : "unverified",
    pendingEvidence: false,
    displayOnly: extra.displayOnly ?? (extra.rule || extra.method === "extract" ? true : old?.displayOnly ?? false),
    text: cleanText,
    sourceIds,
    floorRange,
    branchId,
    hash: contentVersion,
    primaryHash: primary.hash,
    contentVersion,
    compositeKey,
    structured: extra.structured
      ? {
          time: sanitizeStructuredField(extra.structured.time) || structured.time,
          location: sanitizeStructuredField(extra.structured.location) || structured.location,
          people: sanitizePeopleList(extra.structured.people).length
            ? sanitizePeopleList(extra.structured.people)
            : structured.people,
        }
      : structured,
  };
  const hasEpistemic = Boolean(
    extra.epistemic ||
      extra.factKind !== undefined ||
      extra.occurredDate !== undefined ||
      extra.toldDate !== undefined ||
      extra.targetDateText !== undefined ||
      extra.participants !== undefined ||
      extra.knownBy !== undefined ||
      extra.quotes !== undefined ||
      (parsed.parseTier === "json_strict" || parsed.parseTier === "json_salvaged"),
  );
  const implicitSpeakers = Array.isArray(extra.implicitSpeakers)
    ? extra.implicitSpeakers
    : [primary?.name].filter(Boolean);
  const rawEpistemic = extra.epistemic && typeof extra.epistemic === "object"
    ? extra.epistemic
    : parsed.epistemic;
  const mergedParticipants =
    Array.isArray(extra.participants) && extra.participants.length
      ? extra.participants
      : Array.isArray(rawEpistemic?.participants) && rawEpistemic.participants.length
        ? rawEpistemic.participants
        : structured.people;
  const mergedKnownBy =
    Array.isArray(extra.knownBy) && extra.knownBy.length
      ? extra.knownBy
      : Array.isArray(rawEpistemic?.knownBy) && rawEpistemic.knownBy.length
        ? rawEpistemic.knownBy
        : [];
  const epistemic = hasEpistemic
    ? sanitizeEpistemicEntry(
        {
          toldDate: extra.toldDate ?? parsed.toldDate ?? (date?.value && !date.conflict ? date.value : null),
          occurredDate: extra.occurredDate ?? parsed.occurredDate ?? null,
          factKind: extra.factKind ?? parsed.factKind ?? "fact",
          targetDateText: extra.targetDateText ?? parsed.targetDateText ?? null,
          summary: cleanText,
          ...(extra.epistemic && typeof extra.epistemic === "object"
            ? extra.epistemic
            : {}),
          participants: mergedParticipants,
          knownBy: mergedKnownBy,
          quotes: extra.quotes ?? rawEpistemic?.quotes ?? parsed.quotes ?? [],
          ...(extra.factKind !== undefined ? { factKind: extra.factKind } : {}),
          ...(extra.occurredDate !== undefined ? { occurredDate: extra.occurredDate } : {}),
          ...(extra.quotes !== undefined ? { quotes: extra.quotes } : {}),
        },
        {
          rawMes: combinedRaw,
          currentStoryDate: date?.value && !date.conflict ? date.value : anchor || null,
          aliasMap: extra.aliasMap,
          implicitSpeakers,
        },
      )
    : undefined;
  if (epistemic) {
    const legacyUnverified = Boolean(rawEpistemic?.legacyUnverifiedEpistemic);
    r.schemaVersion = 2;
    r.factKind = epistemic.factKind;
    r.toldDate = epistemic.toldDate;
    r.occurredDate = epistemic.occurredDate;
    r.targetDateText = epistemic.targetDateText;
    r.items = Array.isArray(extra.items) ? extra.items : (parsed.items ?? []);
    r.quotes = epistemic.quotes;
    r.epistemic = {
      ...epistemic,
      legacyUnverifiedEpistemic: legacyUnverified,
    };
    if ("knownBy" in r) r.knownBy = [...epistemic.knownBy];
    if ("participants" in r) r.participants = [...epistemic.participants];
  }
  if (old) {
    bindRevisions(db);
    Object.assign(old, r);
    refreshDerived(db);
  }
  else db.records.push(r);
  refreshBranchSignature(db, turnSources);
  return r;
}
export function pending(db, src, start = 0, end = src.length - 1) {
  return pendingTurns(db, src, start, end);
}
export function validateBatch(raw, targets) {
  const cleaned = stripThinkAndReasoning(raw)
    .replace(/^\s*```(?:json|markdown|md|xml|text)?\s*/i, "")
    .replace(/\s*```\s*$/i, "")
    .trim();
  if (!cleaned) {
    return { good: [], errors: targets.map((t) => t.id), unknown: [] };
  }

  let parsed = tolerantParseJson(cleaned);

  // Normalize single object into 1-element array when there is 1 target
  if (parsed && !Array.isArray(parsed) && typeof parsed === "object") {
    if (
      targets.length === 1 &&
      (!parsed.id || parsed.id === targets[0].id)
    ) {
      parsed = [{ ...parsed, id: parsed.id || targets[0].id }];
    } else if (parsed.id) {
      parsed = [parsed];
    } else {
      parsed = null;
    }
  }

  // Fallback 1: Single target with plain text / tagged block / paragraph output (never hard-fail JSON.parse!)
  if (!Array.isArray(parsed) && targets.length === 1) {
    const structured = parseStructuredSummary(cleaned);
    if (structured.text) {
      return {
        good: [
          {
            id: targets[0].id,
            text: structured.text,
            time: structured.time,
            location: structured.location,
            people: structured.people,
            structured: {
              time: structured.time,
              location: structured.location,
              people: structured.people,
            },
            toldDate: structured.toldDate,
            occurredDate: structured.occurredDate,
            factKind: structured.factKind,
            targetDateText: structured.targetDateText,
            items: structured.items,
            quotes: structured.quotes,
            epistemic: structured.epistemic,
          },
        ],
        errors: [],
        unknown: [],
      };
    }
    return { good: [], errors: [targets[0].id], unknown: [] };
  }

  // Fallback 2: Multi-target plain text / tagged blocks / per-floor sections (zero JSON.parse hard crash!)
  if (!Array.isArray(parsed)) {
    const good = [];
    const errors = [];
    // Try extracting repeated summary tag blocks matching target count
    const tagBlocks = [
      ...cleaned.matchAll(
        /<(summary|anusa_summary|story_summary|recap|摘要|总结)([^>]*)>([\s\S]*?)<\/\1\s*>/gi,
      ),
    ];
    if (tagBlocks.length === targets.length) {
      for (let i = 0; i < targets.length; i++) {
        const s = parseStructuredSummary(tagBlocks[i][0]);
        if (s.text) {
          good.push({
            id: targets[i].id,
            text: s.text,
            time: s.time,
            location: s.location,
            people: s.people,
            structured: { time: s.time, location: s.location, people: s.people },
          });
        } else {
          errors.push(targets[i].id);
        }
      }
      return { good, errors, unknown: [] };
    }

    // Try matching sections containing target IDs or floor headings ("第 X 楼")
    const sections = cleaned
      .split(/\n(?=(?:#{1,4}\s*)?(?:【|\[)?(?:第\s*\d+(?:\s*[-–—]\s*\d+)?\s*楼|回合\s*\d+|ID\s*[:：])|---+)/i)
      .map((x) => x.trim())
      .filter(Boolean);
    if (sections.length > 1) {
      const used = new Set();
      for (const t of targets) {
        let matchIdx = sections.findIndex(
          (sec, idx) => !used.has(idx) && sec.includes(t.id),
        );
        if (matchIdx < 0 && t.index !== undefined && t.index !== null) {
          const floorRe = new RegExp(`第\\s*${t.index}\\s*楼|第\\s*\\d+\\s*[-–—]\\s*${t.index}\\s*楼`);
          matchIdx = sections.findIndex((sec, idx) => !used.has(idx) && floorRe.test(sec));
        }
        if (matchIdx >= 0) {
          used.add(matchIdx);
          const body = sections[matchIdx]
            .replace(/^(?:#{1,4}\s*)?(?:【|\[)?(?:第\s*\d+(?:\s*[-–—]\s*\d+)?\s*楼[^】\]\n]*(?:】|\])?|回合\s*\d+[^\n]*)\s*/i, "")
            .trim();
          const s = parseStructuredSummary(body);
          if (s.text) {
            good.push({
              id: t.id,
              text: s.text,
              time: s.time,
              location: s.location,
              people: s.people,
              structured: { time: s.time, location: s.location, people: s.people },
            });
            continue;
          }
        }
        errors.push(t.id);
      }
      if (good.length) return { good, errors, unknown: [] };
    }

    return { good: [], errors: targets.map((t) => t.id), unknown: [] };
  }

  const good = [],
    errors = [];
  for (const t of targets) {
    const xs = parsed.filter(
      (x) => x && typeof x === "object" && (x.id === t.id || (targets.length === 1 && !x.id)),
    );
    const rawText = xs[0]?.text ?? xs[0]?.summary ?? xs[0]?.content;
    if (xs.length !== 1 || typeof rawText !== "string" || !rawText.trim()) {
      errors.push(t.id);
    } else {
      const structured = parseStructuredSummary({
        ...xs[0],
        text: rawText.trim(),
      });
      good.push({
        ...xs[0],
        id: t.id,
        text: structured.text,
        time: structured.time,
        location: structured.location,
        people: structured.people,
        structured: {
          time: structured.time,
          location: structured.location,
          people: structured.people,
        },
        toldDate: structured.toldDate,
        occurredDate: structured.occurredDate,
        factKind: structured.factKind,
        targetDateText: structured.targetDateText,
        items: structured.items,
        quotes: structured.quotes,
        epistemic: structured.epistemic,
      });
    }
  }
  return {
    good,
    errors,
    unknown: parsed
      .filter(
        (x) =>
          !x ||
          typeof x !== "object" ||
          (x.id && !targets.some((t) => t.id === x.id)) ||
          (!x.id && targets.length > 1),
      )
      .map((x) => x?.id ?? "invalid"),
  };
}
export function checkpoint(db, reason) {
  db.undo = db.undo.filter((x) => Date.now() - x.at < 7 * 86400000).slice(-4);
  db.undo.push({
    at: Date.now(),
    reason,
    data: clone({
      records: db.records,
      archives: db.archives,
      events: db.events,
      anniversaries: db.anniversaries,
      tombstones: db.tombstones,
    }),
  });
}
export function log(db, type, text) {
  db.logs = db.logs.filter((x) => Date.now() - x.at < 7 * 86400000).slice(-199);
  db.logs.push({ at: Date.now(), type, text: String(text).slice(0, 1000) });
}
export function metabolism(db, now) {
  const current = Number(now.slice(0, 4)) * 12 + Number(now.slice(5, 7) || 1);
  return db.records
    .filter((r) => r.valid && !r.retired)
    .map((r) => {
      const related = db.events.filter(
        (e) => e.valid && e.sources.includes(r.id),
      );
      const meaningful =
        r.protected ||
        r.manual ||
        related.some((e) => e.protected || e.manual || e.importance >= 3) ||
        db.anniversaries.some(
          (a) => a.valid && (a.sources ?? []).includes(r.id),
        );
      const known = /^\d{4}/.test(r.date.value) && !r.date.conflict;
      const age = known
        ? current -
          (Number(r.date.value.slice(0, 4)) * 12 +
            Number(r.date.value.slice(5, 7) || 1))
        : 0;
      const archive = db.archives.find(
        (a) =>
          a.valid &&
          a.sources.some((s) => s.id === r.id && s.revision === r.revision),
      );
      const action =
        !meaningful && known && age > db.settings.yearAge && archive
          ? "retire"
          : !meaningful && known && age >= db.settings.monthAge && archive
            ? "compress"
            : "keep";
      return {
        id: r.id,
        revision: r.revision,
        hash: r.hash,
        action,
        archiveId: archive?.id,
        reason: meaningful
          ? "人工保护、重要事件或纪念日关联"
          : !known
            ? "日期未确定，保留"
            : !archive
              ? "缺少有效归档，保留原记忆"
              : action === "retire"
                ? "久远普通细节已有归档承接"
                : action === "compress"
                  ? "以有效年月叙事承接，折叠楼层细节"
                  : "仍在保留范围",
      };
    });
}
export function retire(db, plan) {
  checkpoint(db, "自然代谢");
  for (const p of plan) {
    const r = db.records.find((x) => x.id === p.id);
    if (!r || !r.valid || r.manual || r.protected || r.retired) continue;
    if (
      p.revision !== undefined &&
      (p.revision !== r.revision || p.hash !== r.hash)
    )
      continue;
    if (
      db.events.some(
        (e) =>
          e.valid &&
          e.sources.includes(r.id) &&
          (e.protected || e.manual || e.importance >= 3),
      ) ||
      db.anniversaries.some((a) => a.valid && (a.sources ?? []).includes(r.id))
    )
      continue;
    const cover = db.archives.find(
      (a) =>
        a.valid &&
        a.sources.some((s) => s.id === r.id && s.revision === r.revision),
    );
    if (!cover) continue;
    if (p.action === "compress") {
      r.compressedBy = cover.id;
      continue;
    }
    if (p.action !== "retire") continue;
    const rBranch = r.branchId ?? DEFAULT_BRANCH_ID;
    if (
      !db.tombstones.some(
        (t) =>
          t.sourceId === r.sourceId &&
          t.hash === r.hash &&
          (t.branchId ?? DEFAULT_BRANCH_ID) === rBranch,
      )
    )
      db.tombstones.push({
        sourceId: r.sourceId,
        hash: r.hash,
        branchId: rBranch,
        compositeKey: makeCompositeKey(r.sourceId, r.hash, rBranch),
        reason: p.reason,
      });
    r.text = "";
    r.retired = true;
  }
  for (const event of db.events) {
    if (
      event.retired ||
      event.manual ||
      event.protected ||
      event.importance >= 3 ||
      db.anniversaries.some((a) => a.valid && a.eventId === event.id)
    )
      continue;
    if (
      event.sources.length &&
      event.sources.every((id) =>
        db.records.some((r) => r.id === id && r.retired),
      )
    ) {
      event.text = "";
      event.retired = true;
      event.valid = false;
    }
  }
}
export function exportBook(db) {
  const safe = (r) => ({ ...clone(r), text: stripThinkAndReasoning(r.text) });
  const records = db.records.filter((r) => r.valid && !r.retired).map(safe);
  const archives = db.archives.filter((a) => a.valid).map(safe),
    events = db.events.filter((e) => e.valid).map(safe),
    anniversaries = db.anniversaries.filter((a) => a.valid).map(clone);
  const referenced = new Set([
    ...archives.flatMap((a) => a.sources.map((s) => s.id)),
    ...(db.archiveDrafts ?? []).flatMap((a) => a.sources.map((s) => s.id)),
    ...events.flatMap((e) => e.sources),
    ...anniversaries.flatMap((a) => a.sources ?? []),
  ]);
  const provenance = db.records
    .filter((r) => r.valid && r.retired && referenced.has(r.id))
    .map((r) => ({
      id: r.id,
      sourceId: r.sourceId,
      hash: r.hash,
      index: r.index,
      revision: r.revision,
      date: clone(r.date),
      origin: r.origin,
    }));
  return {
    format: "story-journal",
    schema: 1,
    owner: db.bookId ?? db.owner,
    records,
    provenance,
    archives,
    archiveDrafts: (db.archiveDrafts ?? []).filter((a) => a.valid).map(safe),
    events,
    anniversaries,
  };
}
export function importBook(db, p) {
  validateBook(p);
  const copy = clone(db);
  const counts = mergeBook(copy, p, uid);
  checkpoint(db, "导入");
  for (const key of ["records", "archives", "archiveDrafts", "events", "anniversaries"])
    db[key] = copy[key];
  return counts;
}
export function health(db, src) {
  reconcile(db, src);
  const win = slidingWindowState(db, src);
  return {
    存档: db.owner,
    当前分支: activeBranchId(db),
    分支数量: (db.branches ?? []).length,
    窗口长度N: win.windowSize,
    大总结阈值M: Number(db.settings?.consolidateThreshold ?? 20),
    滑出待摘要: win.slidOutPendingTurns.length,
    有效摘要: db.records.filter((x) => x.valid && !x.retired).length,
    失效摘要: db.records.filter((x) => !x.valid).length,
    待摘要回合: win.pendingTurns.length,
    待摘要: pending(db, src).length,
    待核对日期: db.records.filter((x) => x.date?.conflict).length,
    失效归档: db.archives.filter((x) => !x.valid).length,
    断开事件: db.events.filter((x) => !x.valid).length,
    字节数: new TextEncoder().encode(JSON.stringify(db)).length,
  };
}

// Retain ordering only while every record and its sort key still match.
// Live availability, exclusions and archive permissions are checked on every call.
function orderedFloors(index, records) {
  const old = index.order;
  if (old && old.refs.length === records.length &&
      records.every((r,i) => old.refs[i] === r && old.keys[i] === r.index)) return old.sorted;
  const sorted = records.slice().sort((a,b) => b.index - a.index);
  index.order = { refs: records.slice(), keys: records.map(r => r.index), sorted };
  return sorted;
}

function floorVisibility(index, db, speaker, opts) {
  const group = opts.failClosedOnMissingSpeaker;
  if (!group && !speaker) return () => true;
  const scope = JSON.stringify([group, typeof speaker, String(speaker),
    db.archives.map(a => [a.id, !!blockedArchive(a)])]);
  const visible = lruValue(index.scopes, scope, () => new WeakMap());
  return r => {
    const ep = r.epistemic;
    const sig = JSON.stringify([r.valid, r.displayOnly, r.restricted, r.scopeKind,
      r.knownBy === undefined, r.knownBy, r.participants, !!ep, ep?.restricted,
      ep && Object.hasOwn(ep, "knownBy"), ep?.knownBy === undefined, ep?.knownBy, ep?.participants]);
    const cached = visible.get(r);
    if (cached?.sig === sig) return cached.ok;
    const ok = group
      ? (!ep && r.knownBy === undefined && !r.restricted && !r.scopeKind) || visibleFloor(r, speaker)
      : canSpeakerKnow(r, speaker, opts);
    visible.set(r, { sig, ok });
    return ok;
  };
}

// Select representations as one coverage chain. Coverage is committed only after a
// representation fits the budget, so a rejected year falls back to month/floor.
export async function chooseLayers(db, src, count, available = null, owner = db) {
  if (db.settings.pluginDisabled || db.settings.summaryMode === "disabled") {
    return { text: "", tokens: 0, chosen: [], omitted: [], sourceIds: [], emptyReason: "插件或上下文注入已停用" };
  }
  return fillLayers(db, src, count, available, owner, true);
}

async function fillLayers(db, src, count, available, owner, speculate) {
  const index = selectionIndex(owner, src);
  const { by: indices, lines } = index;
  const rawWindow = Number(db?.settings?.window ?? 5);
  const windowSize = Number.isFinite(rawWindow) ? Math.max(0, Math.trunc(rawWindow)) : 5;
  const recent = new Set();
  if (windowSize > 0) {
    const tail = buildTailWindowTurns(db, src, windowSize);
    for (const t of tail) {
      for (const s of t.sources) recent.add(s.id);
    }
    for (const s of tail.trailingUsers ?? []) recent.add(s.id);
  }

  const {sortTimeline} = await import("./reading.js");
  const activeSpeaker = db.activeSpeaker ?? null;
  const epOpts = { failClosedOnMissingSpeaker: Boolean(db.failClosedOnMissingSpeaker || db.isGroupChat || db.isGroup || (db.groupId != null && db.groupId !== "")) };
  const checkSpeaker = Boolean(activeSpeaker || epOpts.failClosedOnMissingSpeaker);
  const excludedSet = new Set(db.settings.excludedSourceIds ?? []);

  const allowed = floorVisibility(index, db, activeSpeaker, epOpts);
  const budgetLimit = Number(db.settings.budget ?? 0);
  // Only replay when every record was selected as a candidate. Re-authorize
  // each one in DB order before reusing the sorted result, including omissions.
  const plain = db.records.length > 32 && !db.archives.length && !db.events.length &&
    (!db.settings.anniversaryInject || !db.anniversaries.length) && db.settings.injectFloors !== false;
  const saved = plain && index.fills.get(count);
  if (saved && saved.budget === budgetLimit && saved.rows.length === db.records.length &&
      db.records.every((r,i) => {
        const x = saved.rows[i];
        return x.record === r && x.id === r.id && x.index === r.index && x.revision === r.revision &&
          !r.sources && !r.reminder && contextEligible(db, r) && allowed(r) &&
          r.sourceIds?.length === 1 && x.source === r.sourceIds[0] &&
          !recent.has(x.source) && !excludedSet.has(x.source) &&
          (available === null || available.has(x.source)) &&
          x.text === r.text && x.order === r.orderKey &&
          x.date === (r.date?.value ?? r.period) && x.conflict === r.date?.conflict &&
          x.historical === !!r.date?.historicalCandidates?.length &&
          x.time === r.structured?.time && x.kind === (r.epistemic?.factKind ?? r.epistemic?.epistemic?.factKind);
      })) {
    const measured = await count(saved.text);
    if (measured === saved.tokens && measured <= budgetLimit) {
      const rows = structuredClone(saved.segments);
      return {
        text: saved.text, tokens: measured, segments: rows, chosen: rows.map(x => x.id),
        sourceIds: [...new Set(rows.flatMap(x => x.sourceIds))],
        omitted: saved.omitted.map(x => ({ ...x })), emptyReason: "",
        label: "预计层级承接；以生成时请求副本的覆盖核验为准",
        position: db.settings.position, depth: db.settings.depth, role: db.settings.role,
      };
    }
    index.counters.delete(count);
    index.fills.delete(count);
  }
  const rs = db.records.filter(r => r.valid && !r.retired);
  const eligibleIds = new Set();
  const records = new Map();
  const epistemicBlocked = [];
  for (const r of db.records) {
    records.set(r.id, r);
    // Unmarked legacy floors retain their original public delivery contract.
    const speakerOk = allowed(r);
    if (checkSpeaker && r.valid && !speakerOk) {
      epistemicBlocked.push({ id: r.id, reason: "当前角色不知情" });
    }
    if (
      speakerOk &&
      contextEligible(db, r, { allowRetired: true }) &&
      r.sourceIds?.length &&
      r.sourceIds.every(id => indices.has(id) && !recent.has(id) &&
        (available === null || available.has(id)) && !excludedSet.has(id))
    ) {
      eligibleIds.add(r.id);
    }
  }
  const rsById = db.events.length ? new Map(rs.map(r => [r.id, r])) : null;
  const eligible = orderedFloors(index, rs).filter(r =>
    eligibleIds.has(r.id) ||
    (r.imported && !r.displayOnly && (!checkSpeaker || canSpeakerKnow(r, activeSpeaker, epOpts))),
  );
  const now =
    rs
      .filter((r) => !r.imported && r.date.value)
      .sort((a, b) => b.index - a.index)[0]?.date.value ?? "";
  const monthNumber = (v) =>
    Number(v.slice(0, 4)) * 12 + Number(v.slice(5, 7) || 1);
  // Legacy standalone month projections have no replacement authority.
  const standalone = a => !db.requireCompleteSources && !a.kind && !a.bookId && a.period && available === null && a.sources.every(x=>{
    const r = records.get(x.id);
    return r?.valid && r.bookId === db.bookId && r.branchId === activeBranchId(db) && !excludedSet.has(r.sourceId) && !r.displayOnly && !r.retired && !recent.has(r.sourceId) &&
      r.revision === x.revision && r.sourceIds?.length === 1 && indices.has(r.sourceId);
  });
  const archives = db.archives
    .filter(
      (a) =>
        a.valid && !a.displayOnly &&
        !((a.dirtyFloors?.length || a.dirtyRecordIds?.length) && !a.manual && !a.protected && !a.manualLock) &&
        (a.period?.length === 4
          ? db.settings.injectYears !== false
          : db.settings.injectMonths !== false) &&
        a.sources.length &&
        !blockedArchive(a) &&
        (!checkSpeaker || filterConsolidatedForSpeaker([a], {
          speaker: activeSpeaker, isGroup: epOpts.failClosedOnMissingSpeaker, recordsById: records,
        }).length) &&
        (a.sources.every(x => eligibleIds.has(x.id) && records.get(x.id).revision === x.revision) || standalone(a)) &&
        (a.kind === "range" || !now ||
          monthNumber(now) - monthNumber(a.period) >=
            (a.period?.length === 4
              ? db.settings.yearAge
              : db.settings.monthAge)),
    )
    .sort(
      (a, b) =>
        (a.period?.length ?? 0) - (b.period?.length ?? 0) || String(b.period ?? "").localeCompare(String(a.period ?? "")),
    );
  const events = db.events.filter(
    (e) =>
      e.valid &&
      db.settings.injectEvents !== false &&
      e.importance >= 3 &&
      e.sources.every((id) => eligibleIds.has(id)) &&
      (!checkSpeaker || canSpeakerKnowWithSources(e, activeSpeaker, records, epOpts)) &&
      !e.sources.some((id) =>
        recent.has(rsById.get(id)?.sourceId),
      ),
  );
  const archivesSet = new Set(archives);
  const eventsSet = new Set(events);
  const candidates = [
    ...archives,
    ...(db.settings.injectFloors === false
      ? []
      : eligible),
    ...events,
  ];

  const covered = new Set(), omitted = [...epistemicBlocked];
  let segments = [], text = "", tokens = 0;
  if (db.settings.anniversaryInject)
    for (const a of db.anniversaries.filter(a => a.valid && anniversaryNear(a, now, db.settings.anniversaryDays)))
      candidates.push({id:a.id,date:{value:a.date},text:"重要日期："+a.name, reminder:true});

  function render(rows) {
    let previous = "";
    return rows.map(row => {
      const prefix = row.date && previous !== row.date ? row.date+" " : "";
      previous = row.date;
      return prefix + row.line + "\n";
    }).join("");
  }
  const simple = plain && candidates.length === db.records.length && records.size === db.records.length &&
    candidates.every(r => !r.imported && !r.sources && !r.reminder && r.sourceIds?.length === 1);
  const snapshot = simple && db.records.map(r => ({
    record: r, id: r.id, revision: r.revision, source: r.sourceIds[0], text: r.text,
    index: r.index, order: r.orderKey, date: r.date?.value ?? r.period, conflict: r.date?.conflict,
    historical: !!r.date?.historicalCandidates?.length, time: r.structured?.time,
    kind: r.epistemic?.factKind ?? r.epistemic?.epistemic?.factKind,
  }));
  // Store the common prefix once, not thousands of full prompts. Only reuse
  // exact measurements for the same tokenizer, prefix and suffix.
  const previous = index.counters.get(count);
  let probes, probeSize = -1;
  function probe(suffix, prepend = false) {
    if (probeSize !== segments.length || probes?.prepend !== prepend) {
      probeSize = segments.length;
      probes = previous?.prefix === text && previous.prepend === prepend ? previous : { prefix: text, prepend, values: new Map() };
      index.counters.set(count, probes);
    }
    if (probes.values.has(suffix)) return probes.values.get(suffix);
    return Promise.resolve(count(prepend ? suffix + text : text + suffix)).then(n => {
      if (Number.isFinite(n) && probes.values.size < 8192) probes.values.set(suffix, n);
      return n;
    });
  }
  function floorBody(r, date) {
    let body = stripThinkAndReasoning(r.text).trim();
    if (date && body.startsWith(date)) body = body.slice(date.length).trimStart();
    if (r.epistemic) {
      const claimPrefix = formatClaimPrefix(r.epistemic);
      if (claimPrefix && !body.startsWith(claimPrefix)) body = claimPrefix + body;
    }
    return body;
  }
  const segDates = new Set();
  const timedByDate = new Map();
  const untimedDates = new Set();
  const segOrder = (a, b) => {
    const ad = a.date || "\uffff", bd = b.date || "\uffff";
    if (ad !== bd) return ad < bd ? -1 : 1;
    if (!untimedDates.has(a.date)) {
      const as = timedByDate.get(a) ?? null, bs = timedByDate.get(b) ?? null;
      if (as !== null && bs !== null && as !== bs) return as - bs;
    }
    if (a.index !== b.index) return a.index - b.index;
    const ak = String(a.orderKey ?? a.id ?? ""), bk = String(b.orderKey ?? b.id ?? "");
    return ak < bk ? -1 : ak > bk ? 1 : 0;
  };
  const segStartOf = (seg) => {
    if (seg.date.length !== 10) return null;
    const t = String(seg.structured?.time ?? "").trim();
    const m = t.match(/^(?:(\d{4}-\d{2}-\d{2})[ T])?([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?=$|\s|[-~至–—])/);
    return m && (!m[1] || m[1] === seg.date) ? Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0) : null;
  };
  const insertPos = (list, seg) => {
    let lo = 0, hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (segOrder(list[mid], seg) <= 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  // Batch the first ordinary floors only. A failed speculative batch is
  // replayed in original priority order, so a large row cannot starve a fallback.
  let batching = speculate && !archives.length && !events.length && (!db.settings.anniversaryInject || !db.anniversaries.length) &&
    budgetLimit > 128 && candidates.length > 32;
  let estimated = 0;
  const replay = () => fillLayers(db, src, count, available, owner, false);
  for (const r of candidates) {
    if (!budgetLimit || tokens >= budgetLimit) {
      omitted.push({id:r.id,reason:"预算不足，下级记录仍可候选"});
      continue;
    }
    const isArchive = archivesSet.has(r);
    const isEvent = eventsSet.has(r);
    const supplemental = (isArchive && standalone(r) && r.sources.some(x=>!eligibleIds.has(x.id))) || isEvent || r.reminder || r.imported;
    // Replay only the cheap budget probe. Recheck permissions above and
    // always ask the current tokenizer before skipping a candidate.
    const probing = tokens > 0 && budgetLimit - tokens <= 64;
    const cached = probing && lines.get(r);
    const date = r.date?.conflict || r.date?.anchorInvalid ? "" : r.date?.value ?? r.period ?? "";
    let probed = false;
    // In a descending single-floor run the next undated floor is
    // prepended. Probe the exact chronological block before allocating
    // ranges, revision arrays and segments for thousands of rejected rows.
    const floor = simple && probing && !date ? indices.get(r.sourceIds[0])?.index : null;
    if (Number.isInteger(floor) && floor < segments[0]?.index && !segments[0].date) {
      const body = floorBody(r, date);
      if (!body) continue;
      const n = await probe("【" + floor + "楼】" + body + "\n", true);
      if (!Number.isFinite(n) || n < 0 || n > budgetLimit) {
        omitted.push({id:r.id,reason:"预算不足，下级记录仍可候选"});
        continue;
      }
      probed = true;
    }
    if (!probed && cached && !supplemental && !isArchive && !r.sources && !covered.has(r.id) &&
        cached.text === r.text && cached.date === date && cached.kind === (r.epistemic?.factKind ?? r.epistemic?.epistemic?.factKind) &&
        cached.ep === !!r.epistemic && cached.source === r.sourceIds?.[0] && r.sourceIds.length === 1 &&
        cached.floor === indices.get(cached.source)?.index) {
      const est = await probe((date && !segDates.has(date) ? date + " " : "") + cached.line);
      if (!Number.isFinite(est) || est > budgetLimit) {
        omitted.push({id:r.id,reason:"预算不足，下级记录仍可候选"});
        continue;
      }
      probed = true;
    }
    const ids = r.sources?.map(x => typeof x === "string" ? x : x.id) ?? [r.id];
    if (!supplemental && ids.some(id => covered.has(id))) {
      omitted.push({id:r.id,reason:"已由上级归档覆盖"});
      continue;
    }
    const refs = ids.map(id => records.get(id)).filter(Boolean);
    const sourceIds = supplemental ? [] : [...new Set(refs.flatMap(x => x.sourceIds))];
    const floors = sourceIds.map(id => indices.get(id)?.index).sort((a,b)=>a-b);
    const ranges = [];
    for (const floor of floors) {
      if (ranges.at(-1)?.[1]+1 === floor) ranges.at(-1)[1] = floor;
      else ranges.push([floor,floor]);
    }
    const label = ranges.map(([a,b])=>a===b?a:a+"–"+b).join("、");
    let body = floorBody(r, date);
    if (isArchive && (r.dirtyFloors?.length || r.dirtyRecordIds?.length) && db.errata) {
      const dFloors = new Set(r.dirtyFloors ?? []);
      const dIds = new Set(r.dirtyRecordIds ?? []);
      const errLines = Object.values(db.errata)
        .filter((e) => e && ((e.recordId && dIds.has(e.recordId)) || (Number.isInteger(e.floor) && dFloors.has(e.floor))))
        .map((e) => `[勘误·覆盖前文关于#${e.floor ?? e.recordId}的说法] ${e.correctedSummary}`.trim());
      if (errLines.length) body = [body, ...errLines].filter(Boolean).join("\n");
    }
    if (!body || (isEvent && text.includes(body))) continue;
    const segment = {id:r.id,date,index:floors[0] ?? r.index ?? -1,sourceIds,ranges,
      revisions:refs.map(x=>[x.id,x.revision]), structured:{time:r.structured?.time},
      orderKey:r.orderKey, line:(label?"【"+label+"楼】":"")+body};
    if (r.date?.historicalCandidates?.length) segment.structured.time = "";
    const segStart = segStartOf(segment);
    // Cheap additive token pre-check before rebuilding full rendered output when nearly full
    const minExtra = (date && !segDates.has(date) ? date + " " : "") + segment.line + "\n";
    if (probing && !probed) {
      if (!isArchive && !supplemental && !r.sources && sourceIds.length === 1) {
        lines.set(r, { text:r.text, date, kind:r.epistemic?.factKind ?? r.epistemic?.epistemic?.factKind, ep:!!r.epistemic,
          source:sourceIds[0], floor:floors[0], line:segment.line + "\n" });
      }
      const est = await probe(minExtra);
      if (!Number.isFinite(est) || est > budgetLimit) {
        omitted.push({id:r.id,reason:"预算不足，下级记录仍可候选"});
        continue;
      }
    }
    const prevUntimed = untimedDates.has(date);
    if (segStart === null) untimedDates.add(date);
    else timedByDate.set(segment, segStart);
    const needFullResort = segStart === null && !prevUntimed && segDates.has(date);
    const next = needFullResort
      ? sortTimeline([...segments, segment])
      : (() => {
          const copy = segments.slice();
          copy.splice(insertPos(copy, segment), 0, segment);
          return copy;
        })();
    const output = !needFullResort && next[0] === segment && !date
      ? segment.line + "\n" + text : render(next);
    if (batching) {
      const bounds = estimateFastTokenBounds(minExtra);
      const remaining = budgetLimit - estimated - 64;
      // No estimate is a proof for a custom tokenizer. A predicted miss
      // ends batching and falls through to the exact admission check.
      if (bounds.minTok > remaining) batching = false;
      else if (bounds.maxTok <= remaining) {
        estimated += bounds.estTok;
        segments = next;
        if (date) segDates.add(date);
        text = output;
        if (!supplemental) ids.forEach(id => covered.add(id));
        continue;
      }
      batching = false;
      if (segments.length) {
        tokens = await count(text);
        if (!Number.isFinite(tokens) || tokens < 0 || tokens >= budgetLimit - 64) return replay();
      }
    }
    const n = await count(output);
    if (!Number.isFinite(n) || n < 0 || n > budgetLimit) {
      if (!prevUntimed && segStart === null) untimedDates.delete(date);
      timedByDate.delete(segment);
      omitted.push({id:r.id,reason:"预算不足，下级记录仍可候选"});
      continue;
    }
    segments = next;
    if (date) segDates.add(date);
    text = output;
    tokens = n;
    if (!supplemental || isArchive) ids.forEach(id=>covered.add(id));
  }
  // The final timeline sort can change tokenization. Verify the actual block
  // including labels, date prefixes and newlines, even on a warm cache hit.
  const priority = segments.slice();
  while (segments.length) {
    segments = sortTimeline(segments);
    text = render(segments);
    tokens = await count(text);
    if (Number.isFinite(tokens) && tokens >= 0 && tokens <= budgetLimit) break;
    if (batching) return replay();
    const last = priority.pop();
    omitted.push({ id: last.id, reason: "预算不足，下级记录仍可候选" });
    segments = segments.filter(x => x !== last);
    text = "";
    tokens = 0;
  }
  if (snapshot && text) index.fills.set(count, {
    budget: budgetLimit, rows: snapshot, text, tokens, segments: structuredClone(segments),
    omitted: omitted.slice(epistemicBlocked.length).map(x => ({ ...x })),
  });
  const sourceIds = new Set(segments.flatMap(x=>x.sourceIds));
  return {
    text,segments,chosen:segments.map(x=>x.id),
    emptyReason: text ? "" : !rs.length ? "没有有效摘要" : !eligible.length
      ? (rs.every((r) => recent.has(r.sourceId)) ? `所有已归档摘要均在最近 ${db.settings.window} 回合窗口内` : "本次请求没有可承接的摘要来源")
      : omitted.some((x) => /预算/.test(x.reason)) ? "记忆预算不足" : "没有可用的记忆文本",
    tokens,
    omitted,
    sourceIds: [...sourceIds],
    label: "预计层级承接；以生成时请求副本的覆盖核验为准",
    position: db.settings.position,
    depth: db.settings.depth,
    role: db.settings.role,
  };
}

export const selection = chooseLayers;

export function pruneRecovery(db, now = Date.now()) {
  db.undo = db.undo.filter((x) => now - x.at < 7 * 86400000).slice(-5);
  db.logs = db.logs.filter((x) => now - x.at < 7 * 86400000).slice(-200);
  const currentBranch = activeBranchId(db);
  const knownBranches = new Set((db.branches ?? []).map((b) => b.id));
  const kept = new Map();
  db.records = db.records.filter((r) => {
    if (r.valid || r.manual || r.protected || r.imported) return true;
    // Preserve archived records belonging to historical memory branches!
    if (r.branchId && r.branchId !== currentBranch && knownBranches.has(r.branchId)) {
      return true;
    }
    const at = r.updatedAt ?? r.createdAt ?? now;
    if (now - at > 7 * 86400000) return false;
    const n = kept.get(r.sourceId) ?? 0;
    kept.set(r.sourceId, n + 1);
    return n < 3;
  });
}

export function currentStoryDate(db, src = []) {
  const datedSources = sourceDates(db, src);
  for (const source of [...datedSources].reverse()) {
    if (source.excluded) continue;
    const r = (db.records ?? []).find(
      (r) =>
        r.valid &&
        !r.imported &&
        r.sourceId === source.id &&
        r.hash === source.hash,
    );
    if (r) {
      if (r.date?.value && !r.date.conflict && !r.date.anchorInvalid)
        return r.date.value;
      continue;
    }
    const date = source.date;
    if (date?.value && !date.conflict && !date.anchorInvalid) return date.value;
  }
  return (
    (db.records ?? [])
      .filter(
        (r) =>
          r.valid &&
          !r.imported &&
          r.date?.value &&
          !r.date.conflict &&
          !r.date.anchorInvalid,
      )
      .sort((a, b) => b.index - a.index)[0]?.date.value ?? ""
  );
}

export function anniversaryNear(item, now, days = 7) {
  if (now.length !== 10 || item.date?.length !== 10) return false;
  const current = Date.parse(now + "T00:00:00Z");
  if (item.repeat === "once")
    return (
      Math.abs(Date.parse(item.date + "T00:00:00Z") - current) <=
      days * 86400000
    );
  const year = Number(now.slice(0, 4)),
    tail = item.date.slice(4);
  return [-1, 0, 1].some((delta) => {
    const text = String(year + delta) + tail,
      dt = new Date(text + "T00:00:00Z");
    return (
      dt.toISOString().slice(0, 10) === text &&
      Math.abs(dt.getTime() - current) <= days * 86400000
    );
  });
}
