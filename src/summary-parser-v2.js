import { extractAndRepairModelJson, splitModelEnvelope } from "./model-json-repair.js";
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


const tagNames = new Set(["think", "thinking", "thought", "reasoning", "seed:think", "milktea", "reflection", "analysis"]);

// Both searches advance monotonically, even for malformed or interleaved tags.
export function stripReasoningBlocksLinear(rawText) {
  const raw = typeof rawText === "string" ? rawText : "";
  const stack = [], parts = [];
  let start = 0, hadReasoning = false;
  let angle = raw.indexOf("<"), bracket = raw.indexOf("[");
  while (angle >= 0 || bracket >= 0) {
    const pos = bracket < 0 || angle >= 0 && angle < bracket ? angle : bracket;
    const square = pos === bracket;
    const close = raw[pos + 1] === "/";
    let end = pos + (close ? 2 : 1);
    const delimiter = square ? "]" : ">";
    let name;
    if (raw.startsWith("<seed:think>", pos)) {
      name = "seed:think";
      end = pos + 12;
    } else if (square) {
      if (raw.slice(end, end + 8).toLowerCase() === "thought]") {
        name = "[thought]";
        end += 8;
      }
    } else {
      while (end < raw.length && /\s/.test(raw[end])) end++;
      const first = end;
      while (end < raw.length && end - first < 10) {
        const c = raw.charCodeAt(end) | 32;
        if ((c < 97 || c > 122) && c !== 58) break;
        end++;
      }
      const token = raw.slice(first, end).toLowerCase();
      if (tagNames.has(token) && (end === raw.length || /[\s>]/.test(raw[end]))) {
        name = token;
        while (end < raw.length && raw[end] !== "<" && raw[end] !== ">") end++;
        if (raw[end] === ">") end++;
      }
    }
    if (name) {
      hadReasoning = true;
      if (!stack.length) parts.push(raw.slice(start, pos));
      if (!close) stack.push(name);
      else if (stack.at(-1) === name && raw[end - 1] === delimiter) stack.pop();
      else if (!stack.length) parts.length = 0;
      start = end;
    }
    if (angle >= 0 && angle < end) angle = raw.indexOf("<", end);
    if (bracket >= 0 && bracket < end) bracket = raw.indexOf("[", end);
  }
  if (!stack.length) parts.push(raw.slice(start));
  return { text: parts.join("").trim(), hadReasoning, unclosedReasoning: stack.length > 0 };
}

function visibleContent(value, state) {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(item => visibleContent(item, state)).join("");
  if (!value || typeof value !== "object") return "";
  if (value.thought === true || /^(reasoning|thinking|reasoning_text)$/i.test(value.type)) {
    state.stripped = true;
    return "";
  }
  return visibleContent(value.text ?? value.content ?? value.parts ?? "", state);
}

export function summaryEnvelope(response) {
  const raw = response?.response?.data ?? response?.data ?? response?.response ?? response;
  const choice = raw?.choices?.[0];
  const message = choice?.message ?? raw;
  const state = { stripped: false };
  const body = visibleContent(raw?.candidates?.[0]?.content ?? message?.content ?? choice?.text ?? message, state);
  const visible = stripReasoningBlocksLinear(body);
  return { ...visible, finishReason: choice?.finish_reason ?? raw?.finish_reason ?? raw?.finishReason,
    hadReasoning: visible.hadReasoning || state.stripped ||
      Boolean(message?.reasoning || message?.reasoning_content || raw?.reasoning || raw?.reasoning_content) };
}

export function classifyParseOutcome(response, parsed = {}) {
  const visible = parsed?.unclosedReasoning != null && typeof parsed.text === "string"
    ? parsed : summaryEnvelope(response);
  const finish = visible.finishReason ?? parsed?.finishReason ?? response?.finish_reason;
  const onlyThought = !visible.text && (visible.hadReasoning || parsed?.hadReasoning || parsed?.reasoning);
  if (!onlyThought && !visible.unclosedReasoning && !parsed?.unclosedReasoning && !/^length$/i.test(finish))
    return "OK";
  const text = splitModelEnvelope(visible.text).text;
  if (text) {
    try {
      const data = JSON.parse(text);
      if (data && typeof data === "object") return "OK";
    } catch {
      if (extractAndRepairModelJson(text).ok) return "OK";
    }
  }
  return "REASONING_EXHAUSTED";
}

function envelopeOf(source) {
  const visible = stripReasoningBlocksLinear(String(source ?? ""));
  const envelope = splitModelEnvelope(visible.text);
  return { text: envelope.text, unclosed: visible.unclosedReasoning || envelope.unclosed };
}

/**
 * 剥离 <think>/<thinking>/<milktea>/<reasoning>/<analysis>（含未闭合截断尾块）与 Markdown 代码围栏。
 */
export function stripReasoningAndFences(raw) {
  return envelopeOf(raw).text;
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
  let invalidJsonStructure = false;

  const direct = raw && typeof raw === "object" && !Array.isArray(raw);
  const source = direct ? raw.summary ?? raw.text ?? raw.content : raw;
  const envelope = envelopeOf(source);
  const cleaned = envelope.text;
  // Legacy prose and balanced [label] lines have no JSON envelope.
  const prose = !/[{}\[\]]/.test(cleaned.replace(/\[[^\[\]{}\r\n]*\]/g, ""));
  const result = direct || (prose && !envelope.unclosed) ? null : extractAndRepairModelJson(cleaned);
  // Preview a complete prefix, but never commit through an open reasoning tail.
  const prefix = !direct && envelope.unclosed ? extractAndRepairModelJson(cleaned) : result;
  let truncated = envelope.unclosed || Boolean(result?.truncated);
  let needsReview = truncated;
  if (direct || prefix?.ok) {
    parsed = direct ? { ...raw, summary: cleaned } : prefix.data;
    if (cleanScalar(parsed.summary ?? parsed.text ?? parsed.content)) {
      parseTier = "json_strict";
    } else {
      parseTier = "invalid_json_structure";
      invalidJsonStructure = true;
      needsReview = true;
    }
  } else {
    if (result?.reason === "UNRECOVERABLE_SYNTAX") needsReview = true;
    // Tier 2: 截断 JSON 抢救
    parsed = salvageTruncatedJson(cleaned);
    if (parsed) {
      parseTier = "json_salvaged";
      truncated = true;
      needsReview = true;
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

  const kinds = [parsed?.factKind, parsed?.kind].map(k => cleanScalar(k)?.toLowerCase());
  const factKind = kinds.find(k => k !== "fact" && VALID_FACT_KINDS.has(k))
    ?? inferClaim(summary, parsed?.targetDateText);

  const rawOccurred = parsed?.occurredDate ?? null;
  const occurredIso = cleanDate(rawOccurred) ?? cleanDate(fallback.occurredDate);
  const targetDateText =
    cleanScalar(parsed?.targetDateText) ??
    (factKind !== "fact" ? cleanScalar(rawOccurred) : null);

  const participants = cleanList(parsed?.participants ?? parsed?.people);
  const knownBy = cleanList(parsed?.knownBy);
  const hasEpistemic = Array.isArray(parsed?.knownBy) || participants.length > 0 || knownBy.length > 0;

  return {
    parseTier,
    ...(prefix?.repaired ? { repaired: true } : {}),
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
          knownBy: Array.isArray(parsed?.knownBy) || knownBy.length ? knownBy : participants,
          legacyUnverifiedEpistemic: false,
        }
      : {
          participants: [],
          knownBy: [],
          legacyUnverifiedEpistemic: true,
        },
  };
}

function inferClaim(summary, target) {
  if (/听说|据说|传闻|据传|听人说|\brumou?r\b/i.test(summary)) return "rumor";
  if (/希望|但愿|盼着|要是能|\b(?:wish|hope)\b/i.test(summary)) return "wish";
  if (/预言|预测|预计|\bpredicts?\b/i.test(summary)) return "prediction";
  if (/答应|承诺|约定|^([^，。；]*约好)|说好|一言为定|到时候我|我保证|\b(?:promise[ds]?|I'll)\b/i.test(summary)) return "promise";
  if (cleanScalar(target) || /计划|打算|准备去|明天|下周再|改天|有空再|等.+再|以后一定|\b(?:tomorrow|next week|plans? to)\b/i.test(summary)) return "plan";
  return "fact";
}
