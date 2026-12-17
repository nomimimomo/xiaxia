import { activeBranchId, contextEligible } from "./model.js";
import { sortTimeline } from "./reading.js";
import { validDate } from "./time.js";

export const importantWords =
  /生日|相识|初遇|求婚|结婚|婚礼|离别|忌日|逝世|去世|死亡|分手|决裂|失去|重逢|毕业|周年/;

const DAY_MS = 86400000;

function parseUtcDay(iso) {
  return Date.parse(iso + "T00:00:00Z");
}

function nextAnnualDate(monthDay, nowIso) {
  const nowMs = parseUtcDay(nowIso);
  const startYear = Number(nowIso.slice(0, 4));
  // Search up to 8 years ahead so Feb 29 finds the next leap year without faking Feb 28.
  for (let delta = 0; delta <= 8; delta++) {
    const candidate = String(startYear + delta).padStart(4, "0") + "-" + monthDay;
    if (!validDate(candidate)) continue;
    const ms = parseUtcDay(candidate);
    if (ms >= nowMs) return { date: candidate, daysLeft: Math.round((ms - nowMs) / DAY_MS) };
  }
  return null;
}

export function importantCandidates(db) {
  const linked = new Set((db.anniversaries ?? []).flatMap((a) => a.sources ?? []));
  const records = (db.records ?? []).filter(
    (r) =>
      r.valid &&
      !r.retired &&
      r.date?.value?.length === 10 &&
      !r.date.conflict &&
      !r.date.anchorInvalid &&
      !linked.has(r.id) &&
      !db.settings?.dismissedDates?.includes(r.id) &&
      importantWords.test(r.text),
  );
  const archived = (db.archives ?? [])
    .filter((a) => a.valid && importantWords.test(a.text))
    .flatMap((a) => {
      const lines = a.text.split(/[。！？\n]/);
      return lines.flatMap((text, index) => {
        const value = text.match(/\b\d{4}-\d{2}-\d{2}\b/)?.[0];
        const id = a.id + ":" + index;
        if (
          !value ||
          !validDate(value) ||
          !importantWords.test(text) ||
          db.settings?.dismissedDates?.includes(id) ||
          (db.anniversaries ?? []).some(
            (x) =>
              x.date === value &&
              x.sources?.some((s) => a.sources.some((v) => v.id === s)),
          )
        )
          return [];
        return [
          { id, text, date: { value }, sources: a.sources.map((x) => x.id) },
        ];
      });
    });
  return [...records, ...archived];
}

export function datesOn(db, date) {
  if (!date || date.length !== 10 || !validDate(date)) return [];
  return (db.anniversaries ?? []).filter(
    (a) =>
      a.valid &&
      (a.repeat === "year"
        ? (a.date?.length === 10 && a.date.slice(4) === date.slice(4)) ||
          (a.date?.length === 5 && a.date === date.slice(5))
        : a.date === date),
  );
}

const solar = {
  "01-01": "元旦",
  "02-14": "情人节",
  "03-08": "妇女节",
  "05-01": "劳动节",
  "06-01": "儿童节",
  "10-01": "国庆节",
  "12-25": "圣诞节",
};

const lunar = {
  "1-1": "春节",
  "1-15": "元宵节",
  "5-5": "端午节",
  "7-7": "七夕",
  "8-15": "中秋节",
  "9-9": "重阳节",
  "12-8": "腊八节",
};

export function holidaysOn(date) {
  if (typeof date !== "string" || date.length !== 10 || !validDate(date)) return [];
  const result = solar[date.slice(5)] ? [solar[date.slice(5)]] : [];
  try {
    const parts = new Intl.DateTimeFormat("en-u-ca-chinese", {
      month: "numeric",
      day: "numeric",
      timeZone: "UTC",
    }).formatToParts(new Date(date + "T12:00:00Z"));
    const month = parts.find((x) => x.type === "month")?.value,
      day = parts.find((x) => x.type === "day")?.value;
    if (lunar[month + "-" + day]) result.push(lunar[month + "-" + day]);
  } catch {
    /* Unsupported calendar leaves solar holidays available. */
  }
  return result;
}

export function unarchivedRecords(db) {
  const records = db.records.filter(r => contextEligible(db, r));
  const byId = new Map(records.map(r => [r.id,r]));
  const covered = new Set();
  for (const a of db.archives ?? []) {
    if (!a.valid || a.imported || a.displayOnly || (a.branchId ?? "main") !== activeBranchId(db) ||
        !a.sources?.every(s => byId.has(s.id) && byId.get(s.id).revision === s.revision)) continue;
    for (const s of a.sources) covered.add(byId.get(s.id).sourceId);
  }
  const unique = new Map();
  for (const r of records) {
    if (covered.has(r.sourceId)) continue;
    if (!unique.has(r.sourceId) || unique.get(r.sourceId).revision < r.revision)
      unique.set(r.sourceId, r);
  }
  return sortTimeline([...unique.values()]);
}

function formatCountdownLabel(name, daysLeft) {
  if (daysLeft === null) return "剧情日期待确认";
  if (daysLeft === 0) return `今天是${name}`;
  if (daysLeft > 0) return `离${name}还有${daysLeft}天`;
  return `已经过去${Math.abs(daysLeft)}天`;
}

export function countdownDates(db, now = "", options = {}) {
  const hasFullNow = typeof now === "string" && now.length === 10 && validDate(now);
  const items = [];
  const seenKeys = new Set();

  const evaluate = ({
    id,
    name,
    date,
    repeat = "year",
    kind = "anniversary",
    eventId = "",
    sources = [],
    source = "",
  }) => {
    const cleanDate = String(date ?? "").trim();
    const md =
      cleanDate.length === 10 && validDate(cleanDate)
        ? cleanDate.slice(5)
        : /^\d{2}-\d{2}$/.test(cleanDate) && validDate("2024-" + cleanDate)
          ? cleanDate
          : "";
    const dedupeKey = `${name}:${md || cleanDate}`;
    if (seenKeys.has(dedupeKey)) return;
    seenKeys.add(dedupeKey);

    let daysLeft = null;
    let nextDate = "";
    if (hasFullNow) {
      if (repeat === "once") {
        if (cleanDate.length === 10 && validDate(cleanDate)) {
          daysLeft = Math.round((parseUtcDay(cleanDate) - parseUtcDay(now)) / DAY_MS);
          nextDate = cleanDate;
        }
      } else if (md) {
        const next = nextAnnualDate(md, now);
        if (next) {
          daysLeft = next.daysLeft;
          nextDate = next.date;
        }
      }
    }
    items.push({
      id,
      name,
      date: cleanDate,
      nextDate,
      repeat,
      kind,
      eventId,
      sources,
      source,
      daysLeft,
      label: formatCountdownLabel(name, daysLeft),
    });
  };

  for (const a of db?.anniversaries ?? []) {
    if (!a?.valid) continue;
    evaluate({
      id: a.id,
      name: a.name,
      date: a.date,
      repeat: a.repeat ?? "year",
      kind: "anniversary",
      eventId: a.eventId ?? "",
      sources: a.sources ?? [],
    });
  }

  for (const profile of options.profiles ?? []) {
    if (!profile?.name || !profile?.birthday) continue;
    const md = profile.birthday.length === 10 ? profile.birthday.slice(5) : profile.birthday;
    const alreadyInAnniversaries = (db?.anniversaries ?? []).some(
      (a) =>
        a.valid &&
        /生日/.test(a.name || "") &&
        (a.name.includes(profile.name) || a.people?.includes(profile.name)) &&
        ((a.date?.length === 10 && a.date.slice(5) === md) || a.date === md),
    );
    if (alreadyInAnniversaries) continue;
    evaluate({
      id: "birthday:" + profile.name,
      name: `${profile.name}的生日`,
      date: profile.birthday,
      repeat: "year",
      kind: "birthday",
      source: "角色设定",
    });
  }

  for (const cardDate of options.cardDates ?? []) {
    if (!cardDate?.name || !cardDate?.date) continue;
    const md = cardDate.date.length === 10 ? cardDate.date.slice(5) : cardDate.date;
    const alreadyInAnniversaries = (db?.anniversaries ?? []).some(
      (a) =>
        a.valid &&
        a.name === cardDate.name &&
        ((a.date?.length === 10 && a.date.slice(5) === md) || a.date === md),
    );
    if (alreadyInAnniversaries) continue;
    evaluate({
      id: cardDate.id,
      name: cardDate.name,
      date: cardDate.date,
      repeat: cardDate.repeat ?? "year",
      kind: cardDate.kind ?? "card",
      source: cardDate.source ?? "角色设定",
    });
  }

  if (options.includeHolidays && hasFullNow) {
    const horizon = Math.max(1, Math.min(90, Number(options.holidayDays) || 30));
    const baseMs = parseUtcDay(now);
    for (let offset = 0; offset <= horizon; offset++) {
      const iso = new Date(baseMs + offset * DAY_MS).toISOString().slice(0, 10);
      for (const holiday of holidaysOn(iso)) {
        evaluate({
          id: `holiday:${iso}:${holiday}`,
          name: holiday,
          date: iso,
          repeat: "once",
          kind: "holiday",
        });
      }
    }
  }

  const rank = (item) => {
    if (item.daysLeft === null) return 2;
    if (item.daysLeft >= 0) return 0;
    return 1;
  };
  items.sort((a, b) => {
    const ra = rank(a),
      rb = rank(b);
    if (ra !== rb) return ra - rb;
    if (ra === 0) return a.daysLeft - b.daysLeft;
    if (ra === 1) return b.daysLeft - a.daysLeft;
    return String(a.name).localeCompare(String(b.name));
  });
  return items;
}
