import { currentStoryDate } from "./model.js";
import { sourceDates } from "./new-date.js";
import { validDate } from "./time.js";

// Growth & age tracking strictly follows known story facts:
// - Never fabricates birth years or ages when evidence is missing.
// - Ignores ages mentioned in memories/recalls, hypotheticals, future plans, or other characters.
// - Advances age strictly by story date and birthday, never by real-world calendar time.

const RECALL_OR_HYPOTHETICAL =
  /回忆|想起|记得|曾经|当年|小时候|那时候|那时|那年|从前|以前|如果|假如|要是|假设|若|万一|希望|愿望|梦想|计划|打算|将来|以后|未来|总有一天|到时候|预言|预测|明年|后年|下个月/;

const OTHER_PERSON_SUBJECT =
  /母亲|妈妈|父亲|爸爸|爷爷|奶奶|外公|外婆|哥哥|姐姐|弟弟|妹妹|朋友|同学|同事|邻居|老板|老师|医生|陌生人|女孩|男孩|老人|孩子|对方|别人|旁人/;

const MILESTONE_RE =
  /入学|开学|毕业|升学|考上|录取|入职|转正|升职|调职|离职|辞职|创业|开业|退休|搬家|搬到|移居|同居|订婚|结婚|婚礼|生子|产子|分手|离婚|重逢|成年/;

const pad = (n) => String(n).padStart(2, "0");

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parseBirthday(text) {
  const s = String(text ?? "");
  const full = s.match(
    /(?:生日|出生(?:日期|于)?|生于)\s*[:：是为]?\s*(\d{4})\s*[年\-/.]\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?/,
  );
  if (full) {
    const iso = `${full[1]}-${pad(full[2])}-${pad(full[3])}`;
    if (validDate(iso)) return iso;
  }
  const md = s.match(
    /(?:生日|出生(?:日期|于)?|生于)\s*[:：是为]?\s*(\d{1,2})\s*[月\-/.]\s*(\d{1,2})\s*[日号]?/,
  );
  if (md) {
    const m = Number(md[1]),
      d = Number(md[2]);
    if (m >= 1 && m <= 12 && d >= 1 && d <= 31 && validDate(`2024-${pad(m)}-${pad(d)}`))
      return `${pad(m)}-${pad(d)}`;
  }
  const mdBefore = s.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(?:出生|生日)/);
  if (mdBefore) {
    const m = Number(mdBefore[1]),
      d = Number(mdBefore[2]);
    if (validDate(`2024-${pad(m)}-${pad(d)}`)) return `${pad(m)}-${pad(d)}`;
  }
  return "";
}

function parseCardInitialAge(text) {
  const s = String(text ?? "");
  const labeled = s.match(/(?:年龄|芳龄|现年|岁数)\s*[:：是为]?\s*(\d{1,3})\s*岁?/);
  if (labeled) {
    const n = Number(labeled[1]);
    if (Number.isSafeInteger(n) && n >= 0 && n <= 200) return n;
  }
  for (const clause of s.split(/[。！？!?\n;；]/)) {
    if (!clause.trim() || RECALL_OR_HYPOTHETICAL.test(clause)) continue;
    if (OTHER_PERSON_SUBJECT.test(clause)) continue;
    const m = clause.match(/(?:今年|目前|现年|年仅)?\s*(\d{1,3})\s*岁/);
    if (m) {
      const n = Number(m[1]);
      if (Number.isSafeInteger(n) && n >= 0 && n <= 200) return n;
    }
  }
  return null;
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
    // Without known birthday, cannot tell whether birthday occurred between different years.
    return null;
  }
  if (ay === ny) return anchorAge;
  return null;
}

function extractExplicitAgeForName(text, name, isMainCharacter, otherNames) {
  const s = String(text ?? "");
  const nameRe = name ? new RegExp(escapeRe(name)) : null;
  const others = otherNames.filter((x) => x && x !== name);
  for (const clause of s.split(/[。！？!?\n;；]/)) {
    const trimmed = clause.trim();
    if (!trimmed || !/\d{1,3}\s*岁/.test(trimmed)) continue;
    if (RECALL_OR_HYPOTHETICAL.test(trimmed)) continue;
    if (nameRe && nameRe.test(trimmed)) {
      const direct = trimmed.match(
        new RegExp(
          escapeRe(name) +
            "[^，,。！？；;]{0,16}?(?:今年|刚满|满|已经|现年|过完了|迎来|到了)?\\s*(\\d{1,3})\\s*岁",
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
      const m = trimmed.match(/(?:今年|刚满|满|过完|迎来)\s*(\d{1,3})\s*岁/);
      if (m) {
        const age = Number(m[1]);
        if (Number.isSafeInteger(age) && age >= 0 && age <= 200) return age;
      }
    }
  }
  return null;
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
    const cardText = [
      activeChar?.description,
      activeChar?.personality,
      activeChar?.data?.description,
      activeChar?.data?.personality,
    ]
      .filter(Boolean)
      .join("\n");
    addCandidate(charName, "character", cardText);
  }
  if (ctx?.name1) addCandidate(ctx.name1, "user", "");
  for (const name of birthdayMap.keys()) addCandidate(name, "related", "");
  for (const name of Object.keys(corrections)) addCandidate(name, "related", "");

  if (!candidates.size) return [];

  const allNames = [...candidates.keys()];
  const validRecords = (db.records ?? [])
    .filter((r) => r.valid && !r.retired)
    .slice()
    .sort((a, b) => a.index - b.index);
  const rawTimeline = sourceDates(db, src).filter(
    (s) =>
      !(db.settings?.excludedSourceIds ?? []).includes(s.id) &&
      !validRecords.some((r) => !r.imported && r.sourceId === s.id),
  );
  const timeline = [
    ...validRecords.map((r) => ({
      index: r.index,
      sourceId: r.sourceId,
      date: r.date,
      text: r.text,
    })),
    ...rawTimeline.map((s) => ({
      index: s.index,
      sourceId: s.id,
      date: s.date,
      text: s.raw.replace(/<[^>]+>/g, " "),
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
    const cardBirthday = parseBirthday(cand.cardText);
    const cardInitialAge = parseCardInitialAge(cand.cardText);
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
        isMain,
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
        const mentionsName = item.text.includes(cand.name);
        if (mentionsName || (isMain && !allNames.some((n) => n !== cand.name && item.text.includes(n)))) {
          for (const clause of item.text.split(/[。！？!?\n]/)) {
            const c = clause.trim();
            if (!c || !MILESTONE_RE.test(c) || RECALL_OR_HYPOTHETICAL.test(c)) continue;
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
        basis = currentAge !== null ? "人工校正并随剧情日期推算" : "缺少生日或完整剧情日期，暂不推算";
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
        if (currentAge !== null) basis = "按初始设定年龄与剧情日期计算";
        else {
          uncertain = true;
          basis = "跨年缺少可靠生日依据，保留待确认";
        }
      } else {
        currentAge = initialAge;
        basis = "角色资料初始年龄";
      }
    }

    // Only include profiles that actually have grounded info or are the active character/user with info.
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

    profiles.push({
      name: cand.name,
      role: cand.role,
      initialAge,
      explicitAge,
      currentAge,
      birthday,
      birthYear: birthday.length === 10 ? Number(birthday.slice(0, 4)) : null,
      manual: !!corr?.manual,
      uncertain,
      basis,
      changes: changes.slice(-12),
    });
  }

  return profiles;
}
