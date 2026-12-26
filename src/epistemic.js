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
  if (!s) return null;
  if (PLACEHOLDER_RE.test(s.normalize("NFKC").trim())) return null;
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

function mentionsEntity(normMes, who, aliasMap, implicitSet, allowSingleCharParticipant = false) {
  const normWho = normalizeText(who);
  if (!normWho) return false;
  if (implicitSet.has(normWho)) return true;
  const candidates = collectCandidateNames(who, aliasMap);
  for (const name of candidates) {
    if (implicitSet.has(name)) return true;
    // 单字姓名避免与普通词子串误匹配；仅在核验显式参与者或 implicitSpeakers 时允许字面命中
    if (name.length === 1 && /[\u4e00-\u9fff]/.test(name)) {
      if (allowSingleCharParticipant && normMes && normMes.includes(name)) return true;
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

  const inputParticipants = cleanStringList(input.participants);
  const inputKnownBy = cleanStringList(input.knownBy);
  const hadExplicitRestriction = inputParticipants.length > 0 || inputKnownBy.length > 0;

  // 2. 知情边界收紧：原楼非空时，participants 与 knownBy 均须有原楼文本或隐式在场依据
  const normMes = normalizeText(rawMes);
  const implicitSet = new Set(
    cleanStringList(implicitSpeakers).map((s) => normalizeText(s)).filter(Boolean),
  );
  const verifiedParticipants = normMes
    ? inputParticipants.filter((who) => mentionsEntity(normMes, who, aliasMap, implicitSet, true))
    : [...inputParticipants];
  const participantSet = new Set(verifiedParticipants);
  const verifiedKnown = [...verifiedParticipants];
  const seenKnown = new Set(verifiedKnown);
  for (const who of inputKnownBy) {
    if (seenKnown.has(who)) continue;
    if (participantSet.has(who) || !normMes || mentionsEntity(normMes, who, aliasMap, implicitSet, false)) {
      seenKnown.add(who);
      verifiedKnown.push(who);
    }
  }
  entry.participants = verifiedParticipants;
  entry.knownBy = verifiedKnown;
  if (hadExplicitRestriction && verifiedKnown.length === 0) {
    entry.restricted = true;
  }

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

/**
 * 统一人物知情可见性判断：
 * 当条目带非空 knownBy 且指定 activeSpeakerId 时，仅在角色属于 knownBy 或 participants 时放行。
 * 旧存档未标记知情人时默认返回 true，避免破坏既有行为。
 */
export function canSpeakerKnow(entry, activeSpeakerId, options = {}) {
  if (!entry) return false;
  const ep = entry.epistemic && typeof entry.epistemic === "object" ? entry.epistemic : null;
  const knownList =
    Array.isArray(ep?.knownBy) && ep.knownBy.length > 0
      ? ep.knownBy
      : Array.isArray(entry.knownBy) && entry.knownBy.length > 0
        ? entry.knownBy
        : [];
  const restricted = Boolean(ep?.restricted || entry.restricted);
  const isRestricted = restricted || knownList.length > 0;
  const speaker = cleanPlaceholder(activeSpeakerId);
  if (!speaker) {
    if (options.failClosedOnMissingSpeaker === true && isRestricted) return false;
    return !restricted;
  }
  if (restricted && knownList.length === 0) return false;
  if (!isRestricted) return true;
  const normSpeaker = normalizeText(speaker);
  const participants = Array.isArray(ep?.participants) && ep.participants.length > 0
    ? ep.participants
    : !ep && Array.isArray(entry.participants)
      ? entry.participants
      : [];
  const pool = [...knownList, ...participants];
  return pool.some((who) => normalizeText(who) === normSpeaker);
}

/**
 * 含来源继承的统一知情判断：
 * - 先核验条目自身权限；
 * - 若带非空 sources 引用，逐条校验来源记录存在、修订一致且当前角色有权知情（缺失/冲突一律拒绝）；
 * - 若仅带 sourceFloors，则检查覆盖楼层对应记录的知情权限。
 */
export function canSpeakerKnowWithSources(item, activeSpeakerId, recordsById, options = {}) {
  if (!canSpeakerKnow(item, activeSpeakerId, options)) return false;
  const sources = item?.sources;
  if (Array.isArray(sources) && sources.length > 0) {
    for (const ref of sources) {
      const id = typeof ref === "string" ? ref : ref?.id;
      const rev = typeof ref === "object" && ref ? ref.revision : undefined;
      const rec = recordsById?.get?.(id);
      if (!rec) return false;
      if (rev !== undefined && rec.revision !== rev) return false;
      if (!canSpeakerKnow(rec, activeSpeakerId, options)) return false;
    }
    return true;
  }
  const floors = item?.sourceFloors;
  if (Array.isArray(floors) && floors.length > 0 && recordsById?.values) {
    const floorSet = new Set(floors);
    for (const rec of recordsById.values()) {
      const f = Number.isInteger(rec?.index) ? rec.index : rec?.floor;
      if (Number.isInteger(f) && floorSet.has(f)) {
        if (!canSpeakerKnow(rec, activeSpeakerId, options)) return false;
      }
    }
  }
  return true;
}
