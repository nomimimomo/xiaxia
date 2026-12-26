import { isIsoDate } from "./epistemic.js";

export const SUMMARY_JSON_PROMPT_V2 = [
  "仅基于给定对话输出单个 JSON 对象（不要 Markdown 围栏或多余解释）。未明确提及的字段直接省略，严禁编造日期或填写 unknown/未知/无：",
  '{"summary":"1-3句客观摘要","toldDate":"讲述日YYYY-MM-DD","occurredDate":"发生日YYYY-MM-DD","factKind":"fact|promise|plan|rumor|wish|prediction","targetDateText":"约定原话时间","participants":["在场人"],"knownBy":["知情人"],"location":["地点"],"items":["关键物品"],"quotes":["极短关键原话"]}',
  "规则：仅已发生事实标 fact；承诺/计划/传闻/愿望/预测按实际标 factKind 且不得将目标日写为 occurredDate。",
].join("\n");

const VALID_FACT_KINDS = new Set([
  "fact",
  "promise",
  "plan",
  "rumor",
  "wish",
  "prediction",
]);

const PLACEHOLDER_RE =
  /^(?:unknown|n\/a|na|none|null|undefined|tbd|待定|未知|不详|未提及|无|暂无|-+)$/i;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * 剥离 <think>/<thinking>/<milktea>/<reasoning>/<analysis>（含未闭合截断尾块）与 Markdown 代码围栏。
 */
export function stripReasoningAndFences(raw) {
  let s = String(raw ?? "");
  s = s.replace(/<(think|thinking|milktea|reasoning|analysis)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  s = s.replace(/<(think|thinking|milktea|reasoning|analysis)\b[^>]*>[\s\S]*$/gi, "");
  s = s.replace(/```(?:json|markdown|md|xml|text)?\s*([\s\S]*?)```/gi, "$1");
  return s.trim();
}

function cleanScalar(val) {
  if (val == null) return null;
  const s = String(val).trim();
  if (!s) return null;
  return PLACEHOLDER_RE.test(s.normalize("NFKC").trim()) ? null : s;
}

function cleanDate(val) {
  const s = cleanScalar(val);
  if (!s || !ISO_DATE_RE.test(s)) return null;
  return isIsoDate(s) ? s : null;
}

function cleanList(val, maxItems = 12) {
  const arr = Array.isArray(val)
    ? val
    : typeof val === "string"
      ? val.split(/[、,，;；]/)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const s = cleanScalar(item);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function unescapeJsonStringFragment(s) {
  return String(s ?? "")
    .replace(/\\"/g, '"')
    .replace(/\\n/g, " ")
    .replace(/\\r/g, "")
    .replace(/\\t/g, " ")
    .replace(/\\\\/g, "\\");
}

/**
 * Tier 2：残缺/截断 JSON 的无 eval 字段级确定性抢救。
 */
function salvageTruncatedJson(text) {
  const start = text.indexOf("{");
  if (start === -1) return null;
  const slice = text.slice(start);
  const trimmed = slice.replace(/,\s*$/, "");

  for (const suffix of ["", "}", '"}', "]}", '"]}', '""}']) {
    try {
      const parsed = JSON.parse(trimmed + suffix);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      /* 继续逐字段抢救 */
    }
  }

  const obj = {};
  for (const key of [
    "summary",
    "text",
    "toldDate",
    "occurredDate",
    "factKind",
    "targetDateText",
  ]) {
    const m = slice.match(
      new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)(?:"|$)`),
    );
    if (m) obj[key] = unescapeJsonStringFragment(m[1]);
  }
  for (const key of [
    "participants",
    "knownBy",
    "people",
    "location",
    "items",
    "quotes",
  ]) {
    const m = slice.match(new RegExp(`"${key}"\\s*:\\s*\\[([^\\]]*)`));
    if (m) {
      obj[key] = [...m[1].matchAll(/"((?:[^"\\]|\\.)+)"/g)].map((x) =>
        unescapeJsonStringFragment(x[1]),
      );
    }
  }
  return obj.summary || obj.text ? obj : null;
}

/**
 * Tier 3：兼容用户自定义旧提示词（半结构化行标签）。
 */
function parseLegacyLabeledText(text) {
  const obj = {};
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const body = [];
  for (const line of lines) {
    const m = line.match(
      /^(?:[*#>\s【\[]*)(日期|时间|发生日|讲述日|人物|知情|地点|物品|摘要)(?:[\s*】\]]*)[:：]\s*(.+)$/,
    );
    if (!m) {
      body.push(line);
      continue;
    }
    const [, k, v] = m;
    if (k === "日期" || k === "时间" || k === "发生日") obj.occurredDate = v;
    else if (k === "讲述日") obj.toldDate = v;
    else if (k === "人物") obj.participants = v;
    else if (k === "知情") obj.knownBy = v;
    else if (k === "地点") obj.location = v;
    else if (k === "物品") obj.items = v;
    else if (k === "摘要") obj.summary = v;
  }
  if (!obj.summary && body.length) obj.summary = body.join(" ");
  if (Object.keys(obj).length <= 1 && !lines.some((l) => /^(?:[*#>\s【\[]*)(日期|时间|发生日|讲述日|人物|知情|地点|物品|摘要)(?:[\s*】\]]*)[:：]/.test(l))) {
    return null;
  }
  return obj.summary ? obj : null;
}

/**
 * 四级容错摘要解析器（零 eval、零抛错）：
 * - Tier 1: json_strict
 * - Tier 2: json_salvaged
 * - Tier 3: legacy_labeled
 * - Tier 4: plain_fallback
 */
export function parseStructuredSummaryV2(raw, fallback = {}) {
  let parsed = null;
  let parseTier = "plain_fallback";
  let cleaned = "";
  let truncated = false;
  let needsReview = false;
  let invalidJsonStructure = false;

  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    parsed = raw;
    cleaned = stripReasoningAndFences(raw.summary ?? raw.text ?? raw.content ?? "");
    const directSummary = cleanScalar(raw.summary ?? raw.text ?? raw.content);
    if (directSummary) {
      parseTier = "json_strict";
    } else {
      parseTier = "invalid_json_structure";
      invalidJsonStructure = true;
      needsReview = true;
    }
  } else {
    cleaned = stripReasoningAndFences(raw);

    // Tier 1: 标准 JSON
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        const candidate = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsed = candidate;
          const directSummary = cleanScalar(
            candidate.summary ?? candidate.text ?? candidate.content,
          );
          if (directSummary) {
            parseTier = "json_strict";
          } else {
            parseTier = "invalid_json_structure";
            invalidJsonStructure = true;
            needsReview = true;
          }
        }
      } catch {
        /* fall through */
      }
    }

    // Tier 2: 截断 JSON 抢救
    if (!parsed) {
      parsed = salvageTruncatedJson(cleaned);
      if (parsed) {
        parseTier = "json_salvaged";
        truncated = true;
        needsReview = true;
      }
    }

    // Tier 3: 旧版标签兼容
    if (!parsed) {
      parsed = parseLegacyLabeledText(cleaned);
      if (parsed) parseTier = "legacy_labeled";
    }
  }

  // Tier 4: 纯文本兜底（invalid_json_structure 严禁回退为原始 JSON 字符串）
  const summary = invalidJsonStructure
    ? ""
    : cleanScalar(parsed?.summary ?? parsed?.text ?? parsed?.content) ||
      cleanScalar(cleaned) ||
      cleanScalar(fallback.summary) ||
      "";

  const rawKind = cleanScalar(parsed?.factKind)?.toLowerCase();
  const factKind = rawKind && VALID_FACT_KINDS.has(rawKind) ? rawKind : "fact";

  const rawOccurred = parsed?.occurredDate ?? null;
  const occurredIso = cleanDate(rawOccurred) ?? cleanDate(fallback.occurredDate);
  const targetDateText =
    cleanScalar(parsed?.targetDateText) ??
    (factKind !== "fact" ? cleanScalar(rawOccurred) : null);

  const participants = cleanList(parsed?.participants ?? parsed?.people);
  const knownBy = cleanList(parsed?.knownBy);
  const hasEpistemic = participants.length > 0 || knownBy.length > 0;

  return {
    parseTier,
    truncated,
    needsReview,
    summary,
    toldDate: cleanDate(parsed?.toldDate) ?? cleanDate(fallback.toldDate),
    occurredDate: factKind === "fact" ? occurredIso : null,
    factKind,
    targetDateText,
    location: cleanList(parsed?.location ?? parsed?.place, 8),
    items: cleanList(parsed?.items, 10),
    quotes: cleanList(parsed?.quotes, 4),
    epistemic: hasEpistemic
      ? {
          participants,
          knownBy: knownBy.length ? knownBy : participants,
          legacyUnverifiedEpistemic: false,
        }
      : {
          participants: [],
          knownBy: [],
          legacyUnverifiedEpistemic: true,
        },
  };
}
