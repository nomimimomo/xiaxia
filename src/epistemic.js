export const FACT_KINDS = Object.freeze([
  "fact",
  "promise",
  "plan",
  "rumor",
  "wish",
  "prediction",
]);

const FACT_KIND_SET = new Set(FACT_KINDS);

const PLACEHOLDER_RE = /^(unknown|n\/a|none|null|undefined|未知|待定|不详|暂无|无明确依据)$/i;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FUTURE_MODAL_RE = /(约定|打算|计划|希望|发誓|预言|到时候|明天去|下周再|以后一定)/;
const COMPLETED_EVIDENCE_RE = /(已经|已完成|已落实|兑现了|做完了|如期完成|终于完成)/;

const CLAIM_PREFIX_MAP = Object.freeze({
  fact: "",
  promise: "[仅约定·未发生] ",
  plan: "[仅计划·未发生] ",
  rumor: "[传闻·未证实] ",
  wish: "[愿望·未发生] ",
  prediction: "[预言·未发生] ",
});

/**
 * 将占位词（unknown / 未知 / N/A / 待定 等）清洗为 null；其余返回 trim 后字符串。
 */
export function cleanPlaceholder(value) {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (!s || PLACEHOLDER_RE.test(s)) return null;
  return s;
}

/**
 * 严格校验 YYYY-MM-DD 公历日期格式。
 */
export function isIsoDate(value) {
  if (typeof value !== "string") return false;
  const s = value.trim();
  if (!ISO_DATE_RE.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * 归一化文本：全角转半角、去除多余空白并转小写，供原话与实体比对使用。
 */
export function normalizeText(value) {
  const s = String(value ?? "");
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code === 0x3000) out += " ";
    else if (code >= 0xff01 && code <= 0xff5e) out += String.fromCharCode(code - 0xfee0);
    else out += s[i];
  }
  return out.replace(/\s+/g, " ").trim().toLowerCase();
}

function cleanStringList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const cleaned = cleanPlaceholder(item);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

function collectCandidateNames(who, aliasMap) {
  const names = [who];
  if (aliasMap && typeof aliasMap === "object") {
    const aliases = aliasMap instanceof Map ? aliasMap.get(who) : aliasMap[who];
    if (Array.isArray(aliases)) {
      for (const a of aliases) {
        const cleaned = cleanPlaceholder(a);
        if (cleaned) names.push(cleaned);
      }
    }
  }
  return [...new Set(names.map((n) => normalizeText(n)).filter(Boolean))];
}

function mentionsEntity(normMes, who, aliasMap, implicitSet) {
  const normWho = normalizeText(who);
  if (!normWho) return false;
  if (implicitSet.has(normWho)) return true;
  const candidates = collectCandidateNames(who, aliasMap);
  for (const name of candidates) {
    if (implicitSet.has(name)) return true;
    // 单字姓名避免与普通词子串误匹配，除非被显式列为 implicitSpeaker
    if (name.length === 1 && /[\u4e00-\u9fff]/.test(name)) {
      if (implicitSet.has(name)) return true;
      continue;
    }
    if (normMes && normMes.includes(name)) return true;
  }
  return false;
}

function normalizeFactKind(kind) {
  const k = cleanPlaceholder(kind)?.toLowerCase() ?? "fact";
  return FACT_KIND_SET.has(k) ? k : "fact";
}

/**
 * 纯只读视图投影：绝不修改 raw 对象，绝不触发写盘。
 * 旧 v1 条目保守映射：toldDate = raw.date, occurredDate = null, knownBy = []。
 */
export function normalizeEntry(raw) {
  if (!raw || typeof raw !== "object") return null;

  const ep = raw.epistemic && typeof raw.epistemic === "object" ? raw.epistemic : null;
  const version = Number(raw.schemaVersion ?? ep?.schemaVersion ?? 1);
  if (version >= 2) {
    const src = ep ?? raw;
    return {
      ...raw,
      schemaVersion: 2,
      toldDate: cleanPlaceholder(src.toldDate),
      occurredDate: cleanPlaceholder(src.occurredDate),
      factKind: normalizeFactKind(src.factKind),
      targetDateText: cleanPlaceholder(src.targetDateText),
      participants: cleanStringList(src.participants),
      informant: cleanPlaceholder(src.informant),
      knownBy: cleanStringList(src.knownBy),
      quotes: Array.isArray(src.quotes)
        ? src.quotes.map((q) => cleanPlaceholder(q)).filter(Boolean).slice(0, 2)
        : [],
      legacyUnverifiedEpistemic: Boolean(src.legacyUnverifiedEpistemic),
    };
  }

  const rawDate = typeof raw.date === "string" ? raw.date : raw.date?.value ?? null;
  return {
    ...raw,
    schemaVersion: 1,
    toldDate: cleanPlaceholder(rawDate),
    occurredDate: null,
    factKind: "fact",
    targetDateText: null,
    participants: [],
    informant: null,
    knownBy: [],
    quotes: [],
    legacyUnverifiedEpistemic: true,
  };
}

/**
 * 确定性清洗与校验（不依赖 LLM 自觉）：
 * 1. 占位词全量清洗为 null；
 * 2. 未来日期/非事实/未遂情态拦截；
 * 3. 知情边界收紧（剔除无文本或隐式在场依据的第三方）；
 * 4. 原话子串真实性核验（4..60 字，至多 2 条）。
 */
export function sanitizeEpistemicEntry(
  draft,
  { rawMes = "", currentStoryDate = null, aliasMap = {}, implicitSpeakers = [] } = {},
) {
  const input = draft && typeof draft === "object" ? draft : {};
  const summaryText = String(input.summary ?? input.text ?? "").trim();
  const cleanCurrent = cleanPlaceholder(currentStoryDate);

  const entry = {
    ...input,
    schemaVersion: 2,
    toldDate: cleanPlaceholder(input.toldDate),
    occurredDate: cleanPlaceholder(input.occurredDate),
    factKind: normalizeFactKind(input.factKind),
    targetDateText: cleanPlaceholder(input.targetDateText),
    participants: cleanStringList(input.participants),
    informant: cleanPlaceholder(input.informant),
    knownBy: cleanStringList(input.knownBy),
    quotes: Array.isArray(input.quotes) ? input.quotes.slice() : [],
    legacyUnverifiedEpistemic: false,
  };

  // 1. 铁律：人无法得知未来的事情
  if (entry.factKind !== "fact") {
    if (entry.occurredDate) {
      entry.targetDateText = entry.targetDateText ?? entry.occurredDate;
    }
    entry.occurredDate = null;
  } else {
    const futureIso =
      isIsoDate(entry.occurredDate) &&
      isIsoDate(cleanCurrent) &&
      entry.occurredDate > cleanCurrent;
    const modalUnfulfilled =
      !entry.occurredDate &&
      FUTURE_MODAL_RE.test(summaryText) &&
      !COMPLETED_EVIDENCE_RE.test(summaryText);
    if (futureIso || modalUnfulfilled) {
      entry.factKind = "plan";
      if (entry.occurredDate) {
        entry.targetDateText = entry.targetDateText ?? entry.occurredDate;
      }
      entry.occurredDate = null;
    }
  }

  // 2. 知情边界收紧：仅允许在场者 + 有原楼文本/隐式在场依据者
  const normMes = normalizeText(rawMes);
  const implicitSet = new Set(
    cleanStringList(implicitSpeakers).map((s) => normalizeText(s)).filter(Boolean),
  );
  const participantSet = new Set(entry.participants);
  const verifiedKnown = [...entry.participants];
  const seenKnown = new Set(verifiedKnown);
  for (const who of entry.knownBy) {
    if (seenKnown.has(who)) continue;
    if (participantSet.has(who) || mentionsEntity(normMes, who, aliasMap, implicitSet)) {
      seenKnown.add(who);
      verifiedKnown.push(who);
    }
  }
  entry.knownBy = verifiedKnown;

  // 3. 原话真实性核验（归一化空白/全半角，长度 4..60，至多 2 条）
  const seenQuotes = new Set();
  const verifiedQuotes = [];
  for (const rawQuote of entry.quotes) {
    const q = cleanPlaceholder(rawQuote);
    if (!q) continue;
    if (q.length < 4 || q.length > 60) continue;
    const normQ = normalizeText(q);
    if (!normQ || !normMes || !normMes.includes(normQ)) continue;
    if (seenQuotes.has(normQ)) continue;
    seenQuotes.add(normQ);
    verifiedQuotes.push(q);
    if (verifiedQuotes.length >= 2) break;
  }
  entry.quotes = verifiedQuotes;

  return entry;
}

/**
 * 投递给 LLM 的事实状态前缀；fact 返回空串。
 */
export function formatClaimPrefix(entry) {
  const kind = normalizeFactKind(entry?.factKind ?? entry?.epistemic?.factKind);
  return CLAIM_PREFIX_MAP[kind] ?? "";
}
