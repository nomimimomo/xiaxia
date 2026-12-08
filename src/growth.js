import { currentStoryDate } from "./model.js";
import { sourceDates } from "./new-date.js";
import { validDate } from "./time.js";

// Growth & age tracking strictly follows known story & character-card facts:
// - Never fabricates birth years or ages when evidence is missing.
// - Ignores ages mentioned in memories/recalls, hypotheticals, future plans, or other characters.
// - Filters milestones per-clause by character ownership so different characters do not share unrelated excerpts.
// - Advances age strictly by story date and birthday, never by real-world calendar time.

const RECALL_OR_HYPOTHETICAL =
  /回忆|想起|记得|曾经|当年|小时候|那时候|那时|那年|从前|以前|如果|假如|要是|假设|若|万一|希望|愿望|梦想|计划|打算|将来|以后|未来|总有一天|到时候|预言|预测|明年|后年|下个月/;

const OTHER_PERSON_SUBJECT =
  /母亲|妈妈|父亲|爸爸|爷爷|奶奶|外公|外婆|哥哥|姐姐|弟弟|妹妹|朋友|同学|同事|邻居|老板|老师|医生|陌生人|女孩|男孩|老人|孩子|对方|别人|旁人/;

const MILESTONE_RE =
  /入学|开学|毕业|升学|考上|录取|入职|转正|升职|调职|离职|辞职|创业|开业|退休|搬家|搬到|移居|同居|订婚|结婚|婚礼|生子|产子|分手|离婚|重逢|成年/;

const ENGLISH_MONTHS = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

const pad = (n) => String(n).padStart(2, "0");

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripFormatting(text) {
  return String(text ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[*_`~#]+/g, "")
    .replace(/[【】\[\]（）()]/g, " ")
    .replace(/[０-９]/g, (c) => String(c.charCodeAt(0) - 65296));
}

function normalizeMonthDay(m, d) {
  const mm = Number(m),
    dd = Number(d);
  if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
    const md = `${pad(mm)}-${pad(dd)}`;
    if (validDate(`2024-${md}`)) return md;
  }
  return "";
}

export function parseBirthdayFromText(text) {
  const s = stripFormatting(text);
  // 1) Full YYYY-MM-DD / YYYY年M月D日 / YYYY.M.D / YYYY/M/D with explicit birthday label
  const full = s.match(
    /(?:阳历生日|公历生日|生日|生辰|出生日期|出生于|生于|birthday|birth\s*date|dob)\s*[:：是为]?\s*(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?/i,
  );
  if (full) {
    const iso = `${full[1]}-${pad(full[2])}-${pad(full[3])}`;
    if (validDate(iso)) return iso;
  }
  // 2) MM-DD / M月D日 / M.D / M/D with explicit birthday label
  const md = s.match(
    /(?:阳历生日|公历生日|生日|生辰|出生日期|出生于|生于|birthday|birth\s*date|dob)\s*[:：是为]?\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?/i,
  );
  if (md) {
    const res = normalizeMonthDay(md[1], md[2]);
    if (res) return res;
  }
  // 3) English month name after Birthday / DOB (e.g. "Birthday: May 12, 2005" or "Birthday: 12 May")
  const eng = s.match(
    /(?:birthday|birth\s*date|dob)\s*[:：]?\s*(?:([A-Za-z]+)\s+(\d{1,2})(?:\s*,?\s*(\d{4}))?|(\d{1,2})\s+([A-Za-z]+)(?:\s*,?\s*(\d{4}))?)/i,
  );
  if (eng) {
    const mName = (eng[1] || eng[5] || "").toLowerCase();
    const mNum = ENGLISH_MONTHS[mName];
    const day = eng[2] || eng[4];
    const year = eng[3] || eng[6];
    if (mNum && day) {
      const mds = normalizeMonthDay(mNum, day);
      if (mds) {
        if (year && validDate(`${year}-${mds}`)) return `${year}-${mds}`;
        return mds;
      }
    }
  }
  // 4) Date preceding "出生" / "生日" (e.g. "2008年5月12日出生" or "5月12日生日")
  const fullBefore = s.match(
    /(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?\s*(?:出生|生日)/,
  );
  if (fullBefore) {
    const iso = `${fullBefore[1]}-${pad(fullBefore[2])}-${pad(fullBefore[3])}`;
    if (validDate(iso)) return iso;
  }
  const mdBefore = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(?:出生|生日)/);
  if (mdBefore) {
    const res = normalizeMonthDay(mdBefore[1], mdBefore[2]);
    if (res) return res;
  }
  return "";
}

function parseCardInitialAge(text) {
  const s = stripFormatting(text);
  const labeled = s.match(
    /(?:当前年龄|实际年龄|年龄|芳龄|现年|岁数|age)\s*[:：是为]?\s*(\d{1,3})\s*(?:周?岁|years?\s*old)?\b/i,
  );
  if (labeled) {
    const n = Number(labeled[1]);
    if (Number.isSafeInteger(n) && n >= 0 && n <= 200) return n;
  }
  for (const clause of s.split(/[。！？!?\n;；]/)) {
    const trimmed = clause.trim();
    if (!trimmed || RECALL_OR_HYPOTHETICAL.test(trimmed)) continue;
    if (OTHER_PERSON_SUBJECT.test(trimmed)) continue;
    const m = trimmed.match(/(?:今年|目前|现年|年仅)?\s*(\d{1,3})\s*周?岁/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n >= 0 && n <= 200) return n;
    }
  }
  return null;
}

function collectCharacterBookText(activeChar) {
  const entries = activeChar?.data?.character_book?.entries;
  if (!entries) return "";
  const list = Array.isArray(entries) ? entries : Object.values(entries);
  return list
    .filter((e) => e && e.enabled !== false && e.disable !== true && typeof e.content === "string")
    .map((e) => `${e.comment || e.name || ""}\n${e.content}`)
    .join("\n");
}

function collectWorldLoreText(ctx) {
  const parts = [];
  const buckets = [
    ctx?.worldInfo?.entries,
    ctx?.chatLore,
    ctx?.characterLore,
    ctx?.globalLore,
  ];
  for (const bucket of buckets) {
    if (!bucket) continue;
    const list = Array.isArray(bucket) ? bucket : Object.values(bucket);
    for (const e of list) {
      if (!e || typeof e !== "object") continue;
      if (e.storyJournalMemory) continue; // Never re-parse our own injected summaries
      if (e.enabled === false || e.disable === true) continue;
      if (typeof e.content === "string" && e.content.trim()) {
        parts.push(`${e.comment || e.name || ""}\n${e.content}`);
      }
    }
  }
  return parts.join("\n");
}

function collectActiveCharacterCardText(activeChar, ctx = null) {
  if (!activeChar || typeof activeChar !== "object") return collectWorldLoreText(ctx);
  return [
    activeChar.description,
    activeChar.personality,
    activeChar.scenario,
    activeChar.data?.description,
    activeChar.data?.personality,
    activeChar.data?.scenario,
    collectCharacterBookText(activeChar),
    collectWorldLoreText(ctx),
  ]
    .filter((x) => typeof x === "string" && x.trim())
    .join("\n");
}

export function storyElapsedSpan(startDate, endDate) {
  const a = String(startDate ?? "").trim();
  const b = String(endDate ?? "").trim();
  if (!validDate(a) || !validDate(b)) return { days: null, label: "" };
  if (a.length === 10 && b.length === 10) {
    const startMs = Date.parse(a + "T00:00:00Z");
    const endMs = Date.parse(b + "T00:00:00Z");
    if (endMs < startMs) return { days: null, label: "" };
    const totalDays = Math.round((endMs - startMs) / 86400000);
    if (totalDays === 0) return { days: 0, label: "剧情同一天" };
    if (totalDays < 31) return { days: totalDays, label: `剧情已过 ${totalDays} 天` };
    const [sy, sm, sd] = a.split("-").map(Number);
    const [ey, em, ed] = b.split("-").map(Number);
    let years = ey - sy;
    let months = em - sm;
    let days = ed - sd;
    if (days < 0) {
      months -= 1;
      const prevMonthDays = new Date(Date.UTC(ey, em - 1, 0)).getUTCDate();
      days += prevMonthDays;
    }
    if (months < 0) {
      years -= 1;
      months += 12;
    }
    const parts = [];
    if (years > 0) parts.push(`${years} 年`);
    if (months > 0) parts.push(`${months} 个月`);
    if (years === 0 && days > 0) parts.push(`${days} 天`);
    return {
      days: totalDays,
      label: parts.length ? `剧情已过 ${parts.join(" ")}` : `剧情已过 ${totalDays} 天`,
    };
  }
  if (a.length >= 7 && b.length >= 7) {
    const sm = Number(a.slice(0, 4)) * 12 + Number(a.slice(5, 7));
    const em = Number(b.slice(0, 4)) * 12 + Number(b.slice(5, 7));
    if (em < sm) return { days: null, label: "" };
    const diff = em - sm;
    if (diff === 0) return { days: 0, label: "同一剧情月份" };
    const years = Math.floor(diff / 12);
    const months = diff % 12;
    const parts = [];
    if (years > 0) parts.push(`${years} 年`);
    if (months > 0) parts.push(`${months} 个月`);
    return { days: null, label: `剧情已过约 ${parts.join(" ")}` };
  }
  const sy = Number(a.slice(0, 4));
  const ey = Number(b.slice(0, 4));
  if (ey < sy) return { days: null, label: "" };
  const diffYears = ey - sy;
  return {
    days: null,
    label: diffYears === 0 ? "同一剧情年份" : `剧情已跨越 ${diffYears} 年`,
  };
}

function collectUserPersonaText(ctx) {
  const pu = ctx?.powerUserSettings;
  if (!pu || typeof pu !== "object") return "";
  const parts = [];
  if (typeof pu.persona_description === "string" && pu.persona_description.trim()) {
    parts.push(pu.persona_description);
  }
  const activeKey = pu.default_persona;
  if (
    activeKey &&
    pu.persona_descriptions &&
    typeof pu.persona_descriptions[activeKey]?.description === "string"
  ) {
    parts.push(pu.persona_descriptions[activeKey].description);
  }
  return [...new Set(parts)].join("\n");
}

// Extract only lines/sections scoped to a named character when multiple characters appear in one card.
function scopeTextForName(fullText, name, otherNames) {
  const raw = String(fullText ?? "");
  if (!raw.trim() || !name) return raw;
  const others = otherNames.filter((n) => n && n !== name);
  if (!others.length) return raw;
  const lines = raw.split(/\r?\n/);
  const kept = [];
  let currentSectionOwner = "";
  for (const line of lines) {
    const clean = stripFormatting(line).trim();
    if (!clean) continue;
    const mentionsSelf = clean.includes(name);
    const mentionsOther = others.find((o) => clean.includes(o));
    // Section header check (short heading line containing a character name)
    if (clean.length <= 28 && mentionsSelf && !mentionsOther) {
      currentSectionOwner = name;
      kept.push(line);
      continue;
    }
    if (clean.length <= 28 && mentionsOther && !mentionsSelf) {
      currentSectionOwner = mentionsOther;
      continue;
    }
    if (mentionsSelf) {
      kept.push(line);
    } else if (mentionsOther) {
      continue;
    } else if (!currentSectionOwner || currentSectionOwner === name) {
      kept.push(line);
    }
  }
  return kept.join("\n");
}

export function calculateAge(birthDate, currentDate) {
  const b = String(birthDate ?? "").trim();
  const now = String(currentDate ?? "").trim();
  if (!validDate(now) || b.length !== 10 || !validDate(b)) return null;
  const by = Number(b.slice(0, 4)),
    bm = Number(b.slice(5, 7)),
    bd = Number(b.slice(8, 10));
  const ny = Number(now.slice(0, 4));
  if (ny < by) return null;
  if (now.length === 10) {
    const nm = Number(now.slice(5, 7)),
      nd = Number(now.slice(8, 10));
    const passed = nm > bm || (nm === bm && nd >= bd);
    const age = ny - by - (passed ? 0 : 1);
    return age >= 0 ? age : null;
  }
  if (now.length === 7) {
    const nm = Number(now.slice(5, 7));
    if (nm > bm) return ny - by;
    if (nm < bm) return ny - by - 1 >= 0 ? ny - by - 1 : null;
    // Same month without day precision: birthday timing cannot be fabricated.
    return null;
  }
  // Year-only story date cannot determine whether this year's birthday has passed.
  return null;
}

function advanceAgeFromAnchor(anchorAge, anchorDate, currentDate, birthday) {
  if (!Number.isSafeInteger(anchorAge) || !validDate(anchorDate) || !validDate(currentDate))
    return null;
  const ay = Number(anchorDate.slice(0, 4));
  const ny = Number(currentDate.slice(0, 4));
  if (ny < ay) return null;
  if (ay === ny && (!birthday || currentDate.length < 10 || anchorDate.length < 10))
    return anchorAge;

  const md = birthday.length === 10 ? birthday.slice(5) : birthday.length === 5 ? birthday : "";
  if (md && anchorDate.length === 10 && currentDate.length === 10) {
    const [bm, bd] = md.split("-").map(Number);
    const passedAt = (iso) => {
      const m = Number(iso.slice(5, 7)),
        d = Number(iso.slice(8, 10));
      return m > bm || (m === bm && d >= bd);
    };
    const birthYear = ay - anchorAge - (passedAt(anchorDate) ? 0 : 1);
    const computed = ny - birthYear - (passedAt(currentDate) ? 0 : 1);
    return computed >= 0 ? computed : null;
  }
  if (anchorDate.length === 10 && currentDate.length === 10) {
    const am = Number(anchorDate.slice(5, 7)),
      ad = Number(anchorDate.slice(8, 10));
    const nm = Number(currentDate.slice(5, 7)),
      nd = Number(currentDate.slice(8, 10));
    if (ny === ay && (nm > am || (nm === am && nd >= ad))) return anchorAge;
    return null;
  }
  if (ay === ny) return anchorAge;
  return null;
}

function extractExplicitAgeForName(text, name, isMainCharacter, otherNames) {
  const s = stripFormatting(text);
  const nameRe = name ? new RegExp(escapeRe(name)) : null;
  const others = otherNames.filter((x) => x && x !== name);
  for (const clause of s.split(/[。！？!?\n;；]/)) {
    const trimmed = clause.trim();
    if (!trimmed || !/\d{1,3}\s*周?岁/.test(trimmed)) continue;
    if (RECALL_OR_HYPOTHETICAL.test(trimmed)) continue;
    if (nameRe && nameRe.test(trimmed)) {
      const direct = trimmed.match(
        new RegExp(
          escapeRe(name) +
            "[^，,。！？；;]{0,16}?(?:今年|刚满|满|已经|现年|过完了|迎来|到了)?\\s*(\\d{1,3})\\s*周?岁",
        ),
      );
      if (direct) {
        const age = Number(direct[1]);
        if (Number.isSafeInteger(age) && age >= 0 && age <= 200) return age;
      }
    }
    if (
      isMainCharacter &&
      !others.some((o) => trimmed.includes(o)) &&
      !OTHER_PERSON_SUBJECT.test(trimmed)
    ) {
      const m = trimmed.match(/(?:今年|刚满|满|过完|迎来)\s*(\d{1,3})\s*周?岁/);
      if (m) {
        const age = Number(m[1]);
        if (Number.isSafeInteger(age) && age >= 0 && age <= 200) return age;
      }
    }
  }
  return null;
}

// Clause-level ownership filter: ensures character A's milestone is never copied onto character B.
function clauseBelongsToCandidate(clause, cand, otherNames, isUserFloor) {
  const clean = stripFormatting(clause).trim();
  if (!clean || !MILESTONE_RE.test(clean) || RECALL_OR_HYPOTHETICAL.test(clean))
    return false;

  const mentionsSelf = clean.includes(cand.name);
  const mentionedOthers = otherNames.filter((o) => o && o !== cand.name && clean.includes(o));

  if (mentionsSelf) {
    if (!mentionedOthers.length) return true;
    // Joint subject like "小夏和阿明搬家了" / "小夏与阿明重逢"
    const jointRe = new RegExp(
      `(?:${escapeRe(cand.name)}\\s*[和与跟同及、]\\s*(?:${mentionedOthers.map(escapeRe).join("|")})|(?:${mentionedOthers.map(escapeRe).join("|")})\\s*[和与跟同及、]\\s*${escapeRe(cand.name)})`,
    );
    if (jointRe.test(clean)) return true;
    // Otherwise require self to be the immediate subject before the milestone verb
    const selfSubject = new RegExp(
      `${escapeRe(cand.name)}[^，,。！？；;]{0,14}?(?:${MILESTONE_RE.source})`,
    );
    const otherSubject = new RegExp(
      `(?:${mentionedOthers.map(escapeRe).join("|")})[^，,。！？；;]{0,14}?(?:${MILESTONE_RE.source})`,
    );
    return selfSubject.test(clean) && !otherSubject.test(clean);
  }

  // Does not mention cand.name explicitly:
  if (mentionedOthers.length > 0 || OTHER_PERSON_SUBJECT.test(clean)) return false;

  // First-person "我" milestones belong ONLY to the user profile on user floors (or explicitly self-narrated user turns).
  const firstPerson = /(?:^|[，,、\s])我(?:今天|终于|刚|已经|也|决定|正式)?/.test(clean);
  if (firstPerson) {
    return cand.role === "user" && isUserFloor;
  }
  // Third-person unattributed milestones without other names belong ONLY to the active main character (never copied to user/related).
  if (cand.role === "character" && !isUserFloor) {
    return /^(?:她|他|两人|他们|她们)/.test(clean) || !/(?:^|[，,\s])你/.test(clean);
  }
  return false;
}

function collectBirthdayAnniversaries(db) {
  const map = new Map();
  for (const item of db?.anniversaries ?? []) {
    if (!item?.valid || !/生日/.test(item.name || "")) continue;
    const match = String(item.name).match(/^(.+?)(?:的)?生日$/);
    const who = (item.people || match?.[1] || "").trim();
    if (!who || !item.date) continue;
    if (item.date.length === 10 && validDate(item.date)) {
      map.set(who, item.date);
    } else if (/^\d{2}-\d{2}$/.test(item.date) && validDate("2024-" + item.date)) {
      if (!map.has(who)) map.set(who, item.date);
    }
  }
  return map;
}

export function extractCardImportantDates(ctx, profiles = []) {
  const activeChar =
    ctx?.characterId !== undefined &&
    ctx?.characterId !== null &&
    Array.isArray(ctx?.characters)
      ? ctx.characters[ctx.characterId]
      : null;
  const charName = activeChar?.name || ctx?.name2 || "";
  const results = [];
  const seen = new Set();

  const pushDate = (id, name, date, repeat = "year", kind = "card") => {
    if (!name || !date) return;
    const key = `${name}:${date.length === 10 ? date.slice(5) : date}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({ id, name, date, repeat, kind, source: "角色设定" });
  };

  // 1) Explicit birthdays already extracted on profiles (from character card / persona)
  for (const p of profiles) {
    if (p?.name && p?.birthday) {
      pushDate(`card-birthday:${p.name}`, `${p.name}的生日`, p.birthday, "year", "birthday");
    }
  }

  // 2) Other explicit labeled important dates in character card / world lore / persona
  const sources = [
    { owner: charName, text: collectActiveCharacterCardText(activeChar, ctx) },
    { owner: ctx?.name1 || "", text: collectUserPersonaText(ctx) },
  ];
  const labelRe =
    /(相识日|初遇日|结婚纪念日|恋爱纪念日|纪念日|忌日)\s*[:：是为]?\s*(?:(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?|(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?)/g;
  for (const src of sources) {
    const clean = stripFormatting(src.text);
    for (const m of clean.matchAll(labelRe)) {
      const label = m[1];
      let date = "";
      if (m[2] && m[3] && m[4]) {
        const iso = `${m[2]}-${pad(m[3])}-${pad(m[4])}`;
        if (validDate(iso)) date = iso;
      } else if (m[5] && m[6]) {
        date = normalizeMonthDay(m[5], m[6]);
      }
      if (!date) continue;
      const fullName = src.owner ? `${src.owner}·${label}` : label;
      pushDate(`card-date:${fullName}:${date}`, fullName, date, "year", "card");
    }
  }
  return results;
}

export function saveGrowthCorrection(db, name, patch = {}) {
  const cleanName = String(name ?? "").trim();
  if (!cleanName) throw Error("请指定人物名称");
  db.growthCorrections ??= {};
  const next = { ...(db.growthCorrections[cleanName] ?? {}) };
  if (patch.birthday !== undefined) {
    const b = String(patch.birthday ?? "").trim();
    if (
      b &&
      !(b.length === 10 && validDate(b)) &&
      !(/^\d{2}-\d{2}$/.test(b) && validDate("2024-" + b))
    )
      throw Error("生日格式无效，请使用 YYYY-MM-DD 或 MM-DD");
    next.birthday = b;
  }
  if (patch.initialAge !== undefined) {
    if (patch.initialAge === "" || patch.initialAge === null) {
      next.initialAge = null;
    } else {
      const n = Number(patch.initialAge);
      if (!Number.isSafeInteger(n) || n < 0 || n > 200)
        throw Error("年龄须为 0–200 的整数");
      next.initialAge = n;
    }
  }
  if (patch.anchorAge !== undefined) {
    if (patch.anchorAge === "" || patch.anchorAge === null) {
      next.anchorAge = null;
      next.anchorDate = "";
    } else {
      const n = Number(patch.anchorAge);
      if (!Number.isSafeInteger(n) || n < 0 || n > 200)
        throw Error("年龄须为 0–200 的整数");
      const d = String(patch.anchorDate ?? "").trim();
      if (d && !validDate(d)) throw Error("校正对应剧情日期无效");
      next.anchorAge = n;
      next.anchorDate = d;
    }
  }
  next.manual = true;
  db.growthCorrections[cleanName] = next;
  return next;
}

export function growthProfiles(db, src = [], ctx = {}) {
  if (!db) return [];
  const now = currentStoryDate(db, src);
  const birthdayMap = collectBirthdayAnniversaries(db);
  const corrections = db.growthCorrections ?? {};

  const activeChar =
    ctx?.characterId !== undefined &&
    ctx?.characterId !== null &&
    Array.isArray(ctx?.characters)
      ? ctx.characters[ctx.characterId]
      : null;

  const candidates = new Map();
  const addCandidate = (name, role, cardText = "") => {
    const clean = String(name ?? "").trim();
    if (!clean) return;
    if (!candidates.has(clean)) {
      candidates.set(clean, { name: clean, role, cardText });
    } else if (cardText && !candidates.get(clean).cardText) {
      candidates.get(clean).cardText = cardText;
    }
  };

  const charName = activeChar?.name || ctx?.name2 || "";
  if (charName) {
    addCandidate(charName, "character", collectActiveCharacterCardText(activeChar, ctx));
  }
  if (ctx?.name1) {
    addCandidate(
      ctx.name1,
      "user",
      [collectUserPersonaText(ctx), collectWorldLoreText(ctx)]
        .filter(Boolean)
        .join("\n"),
    );
  }
  for (const name of birthdayMap.keys()) addCandidate(name, "related", "");
  for (const name of Object.keys(corrections)) addCandidate(name, "related", "");

  if (!candidates.size) return [];

  const allNames = [...candidates.keys()];
  const srcById = new Map((src ?? []).map((s) => [s.id, s]));
  const validRecords = (db.records ?? [])
    .filter((r) => r.valid && !r.retired)
    .slice()
    .sort((a, b) => a.index - b.index);
  const rawTimeline = sourceDates(db, src).filter(
    (s) =>
      !s.excluded &&
      !validRecords.some((r) => !r.imported && r.sourceId === s.id),
  );
  const timeline = [
    ...validRecords.map((r) => ({
      index: r.index,
      sourceId: r.sourceId,
      date: r.date,
      text: r.text,
      isUser: !!srcById.get(r.sourceId)?.user,
    })),
    ...rawTimeline.map((s) => ({
      index: s.index,
      sourceId: s.id,
      date: s.date,
      text: s.raw.replace(/<[^>]+>/g, " "),
      isUser: !!s.user,
    })),
  ].sort((a, b) => a.index - b.index);

  const firstKnownDate =
    timeline.find(
      (item) =>
        item.date?.value && !item.date.conflict && !item.date.anchorInvalid,
    )?.date.value ?? "";

  const profiles = [];
  for (const cand of candidates.values()) {
    const corr = corrections[cand.name] ?? null;
    const scopedCard = scopeTextForName(cand.cardText, cand.name, allNames);
    const cardBirthday = parseBirthdayFromText(scopedCard);
    const cardInitialAge = parseCardInitialAge(scopedCard);
    const annBirthday = birthdayMap.get(cand.name) ?? "";
    const birthday = corr?.birthday || annBirthday || cardBirthday || "";
    const initialAge =
      corr?.initialAge !== undefined ? corr.initialAge : cardInitialAge;
    const isMain = cand.role === "character";

    let explicitAge = null;
    const changes = [];
    const seenChanges = new Set();

    for (const item of timeline) {
      const dateValue =
        item.date?.value && !item.date.conflict && !item.date.anchorInvalid
          ? item.date.value
          : "";
      const foundAge = extractExplicitAgeForName(
        item.text,
        cand.name,
        isMain && !item.isUser,
        allNames,
      );
      if (foundAge !== null) {
        explicitAge = {
          age: foundAge,
          date: dateValue,
          sourceId: item.sourceId,
          index: item.index,
        };
      }
      if (MILESTONE_RE.test(item.text)) {
        for (const clause of item.text.split(/[。！？!?\n]/)) {
          const c = clause.trim();
          if (!clauseBelongsToCandidate(c, cand, allNames, item.isUser)) continue;
          const key = `${dateValue}:${c.slice(0, 40)}`;
          if (seenChanges.has(key)) continue;
          seenChanges.add(key);
          changes.push({
            date: dateValue,
            text: c.slice(0, 120),
            sourceId: item.sourceId,
          });
        }
      }
    }

    let currentAge = null;
    let basis = "";
    let uncertain = false;

    if (corr?.anchorAge !== undefined && corr.anchorAge !== null) {
      if (corr.anchorDate && now) {
        currentAge = advanceAgeFromAnchor(
          corr.anchorAge,
          corr.anchorDate,
          now,
          birthday,
        );
        basis =
          currentAge !== null
            ? "人工校正并随剧情日期推算"
            : "缺少生日或完整剧情日期，暂不推算";
        uncertain = currentAge === null;
      } else if (!now || !corr.anchorDate) {
        currentAge = corr.anchorAge;
        basis = "人工校正";
      }
    } else if (birthday.length === 10 && now) {
      currentAge = calculateAge(birthday, now);
      if (currentAge !== null) basis = "按出生日期与当前剧情日期计算";
      else {
        uncertain = true;
        basis = "当前剧情日期精度不足，暂不推测是否已过生日";
      }
    } else if (explicitAge) {
      if (explicitAge.date && now) {
        currentAge = advanceAgeFromAnchor(
          explicitAge.age,
          explicitAge.date,
          now,
          birthday,
        );
        if (currentAge !== null) basis = "按剧情明确年龄与剧情时间推进";
        else {
          uncertain = true;
          basis = "跨年缺少可靠生日依据，保留待确认";
        }
      } else if (!now) {
        currentAge = explicitAge.age;
        basis = "剧情中明确提及";
      } else {
        uncertain = true;
        basis = "年龄出现楼层缺少可靠日期，保留待确认";
      }
    } else if (initialAge !== null) {
      if (firstKnownDate && now) {
        currentAge = advanceAgeFromAnchor(
          initialAge,
          firstKnownDate,
          now,
          birthday,
        );
        if (currentAge !== null) basis = "按角色设定年龄与剧情日期计算";
        else {
          uncertain = true;
          basis = "跨年缺少可靠生日依据，保留待确认";
        }
      } else {
        currentAge = initialAge;
        basis = "角色设定初始年龄";
      }
    }

    if (
      currentAge === null &&
      initialAge === null &&
      !birthday &&
      !explicitAge &&
      !changes.length &&
      !corr
    ) {
      continue;
    }

    const elapsed = storyElapsedSpan(firstKnownDate, now);

    profiles.push({
      name: cand.name,
      role: cand.role,
      initialAge,
      explicitAge,
      currentAge,
      birthday,
      birthYear: birthday.length === 10 ? Number(birthday.slice(0, 4)) : null,
      storyStartDate: firstKnownDate,
      storyCurrentDate: now,
      elapsedDays: elapsed.days,
      elapsedLabel: elapsed.label,
      manual: !!corr?.manual,
      uncertain,
      basis,
      changes: changes.slice(-12),
    });
  }

  return profiles;
}
