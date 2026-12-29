import { isUserInputSource, cleanPreviewSnippet } from "./new-date.js";
import { parseStructuredSummaryV2 } from "./summary-parser-v2.js";

export const KEY = "storyJournal";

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
  let out = "", inString = false, escaped = false;
  const stack = [];
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (!inString) {
      if (ch === '"') inString = true;
      if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
      if (ch === stack.at(-1)) stack.pop();
      out += ch;
    } else if (escaped) {
      out += ch;
      escaped = false;
    } else if (ch === '"') {
      // Unescaped prose quotes inside a value must not end the string.
      let j = i + 1;
      while (j < src.length && /\s/.test(src[j])) j++;
      inString = j < src.length && !',}]:'.includes(src[j]);
      out += inString ? '\\"' : '"';
    } else {
      escaped = ch === "\\";
      out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : ch;
    }
  }
  if (inString) {
    if (escaped) out += "\\";
    out += '"';
  }
  out = out.replace(/,\s*([}\]])/g, "$1").replace(/,\s*$/, "");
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
  const objectStartRe = /\{\s*"(?:id|sourceId|time|date|location|place|people|characters|text|summary|content)"\s*:/g;
  const starts = [...src.matchAll(objectStartRe)].map((m) => m.index);
  if (!starts.length) return null;
  for (let i = 0; i < starts.length; i++) {
    const seg = src.slice(starts[i], i + 1 < starts.length ? starts[i + 1] : src.length);
    const pickStr = (keys) => {
      for (const k of keys) {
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

function label(pattern, value = "(.+)") {
  return new RegExp(String.raw`^(?:[-*•]\s*)?(?:\*\*|__)?(?:(?:【|\[)${pattern}(?:】|\])\s*[:：]?|${pattern}(?:\*\*|__)?\s*[:：])\s*${value}$`, "i");
}
const inlineTime = label("(?:当前|剧情|故事)?(?:时间|日期)");
const inlinePlace = label("(?:当前|剧情)?(?:地点|位置|场景)");
const inlinePeople = label("(?:出场|在场|相关)?(?:人物|角色)");
const summaryLabel = label("(?:摘要(?:内容|正文)?|剧情(?:摘要|概述|总结)?|事件(?:经过|概要)?|总结(?:内容)?)", "(.*)");
const timeLabel = label("(?:当前|剧情|故事)?(?:时间|日期|Time|Date)");
const placeLabel = label("(?:当前|剧情)?(?:地点|位置|场景|Location|Place)");
const peopleLabel = label("(?:出场|在场|相关)?(?:人物|角色|Characters?|People)");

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
        const tm = seg.match(inlineTime);
        if (tm) {
          if (!time) time = sanitizeStructuredField(tm[1]);
          consumed++;
          continue;
        }
        const lm = seg.match(inlinePlace);
        if (lm) {
          if (!location) location = sanitizeStructuredField(lm[1]);
          consumed++;
          continue;
        }
        const pm = seg.match(inlinePeople);
        if (pm) {
          if (!people.length) people = sanitizePeopleList(pm[1]);
          consumed++;
          continue;
        }
      }
      if (consumed > 0 && consumed === segments.length) continue;
    }

    const timeMatch = trimmed.match(timeLabel);
    if (timeMatch && !time) {
      time = sanitizeStructuredField(timeMatch[1]);
      continue;
    }
    const locMatch = trimmed.match(placeLabel);
    if (locMatch && !location) {
      location = sanitizeStructuredField(locMatch[1]);
      continue;
    }
    const pplMatch = trimmed.match(peopleLabel);
    if (pplMatch && !people.length) {
      people = sanitizePeopleList(pplMatch[1]);
      continue;
    }
    const sumMatch = trimmed.match(summaryLabel);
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


export function hiddenOwner(message) {
  return (
    message.extra?.storyJournalHidden === true ||
    (message.swipe_info ?? []).some(
      (s) => s?.extra?.storyJournalHidden === true,
    )
  );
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
  if (/^(?:\[system\]|system)$/i.test(String(m.name ?? "").trim())) return true;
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

// Shared implementation details for model.js only.
export { collectTurns, sanitizeStructuredField, sanitizePeopleList };
