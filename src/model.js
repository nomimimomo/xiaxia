import {detectStoryDate} from "./new-date.js";
import { mergeBook, validateBook } from "./transfer.js";
import { randomId, digest } from "./crypto.js";
import { recognizeDate } from "./time.js";
export const KEY = "storyJournal";
export const uid = randomId;
export const clone = (x) => structuredClone(x);
export const defaults = {
  window: 5,
  batch: 5,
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
  summaryMode: "extract",
  displayCount: 30,
  deliveryMode: "independent",
  archivePromptIds: [],
  promptOverrides: {},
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
  presetApi: "",
  promptIds: [],
  prompt:
    "忠实记录本楼实际发生的剧情，使用连贯自然语言，不分析情感、不把未来计划写成事实。",
  monthPrompt:
    "整理成连贯的月份剧情，合并重复日常，保留事件经过、实际结果及重要关联细节。",
  yearPrompt: "整理为精炼的年度经历，保留重要事件经过、结果与有意义的细节。",
  excludeTags: "think,thinking,options,ooc",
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
export function fresh(owner) {
  return {
    schema: 1,
    bookId: uid(),
    owner,
    revision: 0,
    records: [],
    archives: [],
    events: [],
    anniversaries: [],
    tombstones: [],
    tasks: [],
    logs: [],
    undo: [],
    settings: clone(defaults),
  };
}
export const fingerprint = digest;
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
export async function sources(chat) {
  const seen = new Set();
  return Promise.all(
    chat.map(async (m, index) => {
      m.extra ??= {};
      let id =
        sourceIdentityCache.get(m) ??
        m.extra.storyJournalId ??
        (m.swipe_info ?? []).find((x) => x?.extra?.storyJournalId)?.extra
          .storyJournalId ??
        uid();
      if (seen.has(id)) id = uid();
      seen.add(id);
      sourceIdentityCache.set(m, id);
      m.extra.storyJournalId = id;
      for (const info of m.swipe_info ?? []) {
        if (!info || typeof info !== "object") continue;
        info.extra ??= {};
        info.extra.storyJournalId = id;
      }
      const owned = hiddenOwner(m);
      if (owned && m.is_system) m.extra.storyJournalHidden = true;
      const snapshot = {
        id,
        index,
        raw: String(m.mes ?? ""),
        user: !!m.is_user,
        system: !!m.is_system,
        owned,
      };
      const cached = sourceHashCache.get(m);
      const hash =
        cached?.raw === snapshot.raw
          ? cached.hash
          : await fingerprint(snapshot.raw);
      sourceHashCache.set(m, { raw: snapshot.raw, hash });
      return { ...snapshot, hash };
    }),
  );
}
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function extract(raw, rule) {
  let re;
  if (rule.type === "tag") {
    const t = escape(rule.tag);
    re = new RegExp(`<${t}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${t}>`, "g");
  } else if (rule.type === "markers")
    re = new RegExp(
      escape(rule.start) + "([\\s\\S]*?)" + escape(rule.end),
      "g",
    );
  else
    re = new RegExp(rule.pattern, (rule.flags ?? "").replace(/g/g, "") + "g");
  const matches = [...raw.matchAll(re)]
    .map((m) => m[Number(rule.group ?? 1)]?.trim())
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
export function clean(raw, s) {
  let t = raw;
  if (s.keepTag) {
    const x = t.match(
      new RegExp(
        "<" +
          escape(s.keepTag) +
          "[^>]*>([\\s\\S]*?)<\\/" +
          escape(s.keepTag) +
          ">",
      ),
    );
    if (!x) throw Error("正文保留范围未匹配");
    t = x[1];
  }
  for (const tag of s.excludeTags
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean))
    t = t.replace(
      new RegExp(
        "<" + escape(tag) + "[^>]*>[\\s\\S]*?<\\/" + escape(tag) + ">",
        "gi",
      ),
      "",
    );
  return t.trim();
}
export const dateInfo = recognizeDate;
export function reconcile(db, src) {
  const by = new Map(src.map((x) => [x.id, x]));
  for (const r of db.records) {
    if (r.imported) continue;
    const s = by.get(r.sourceId);
    r.valid =
      !!s &&
      s.hash === r.hash &&
      !(db.settings.excludedSourceIds ?? []).includes(r.sourceId);
    r.index = s?.index ?? r.index;
    if (r.date?.anchor) {
      const a = by.get(r.date.anchor.sourceId);
      r.date.anchorInvalid = !a || a.hash !== r.date.anchor.hash;
    }
  }
  const valid = new Map(
    db.records.filter((r) => r.valid).map((r) => [r.id, r]),
  );
  for (const a of db.archives)
    a.valid =
      a.sources.length > 0 &&
      a.sources.every(
        (x) =>
          valid.get(x.id)?.revision === x.revision &&
          !valid.get(x.id)?.date?.anchorInvalid,
      );
  for (const a of db.archives)
    a.needsUpdate = db.records.some(
      (r) =>
        r.valid &&
        !r.retired &&
        r.date.value.startsWith(a.period) &&
        !a.sources.some((s) => s.id === r.id),
    );
  for (const e of db.events)
    e.valid =
      !e.retired &&
      e.sources.length > 0 &&
      e.sources.every((id) => valid.has(id));
  for (const a of db.anniversaries)
    a.valid =
      (!a.eventId || db.events.some((e) => e.id === a.eventId && e.valid)) &&
      (a.sources ?? []).every((id) => valid.has(id));
  return db;
}
export function active(db, src) {
  reconcile(db, src);
  return db.records.filter((r) => r.valid && !r.retired);
}
export function upsert(db, s, text, extra = {}) {
  const old = db.records.find(
    (r) => r.sourceId === s.id && r.hash === s.hash && !r.imported,
  );
  if (old?.manual) return false;
  if (db.tombstones.some((t) => t.sourceId === s.id && t.hash === s.hash))
    return false;
  const previous = db.records
    .filter(
      (r) =>
        r.valid &&
        !r.imported &&
        r.index < s.index &&
        r.date.value &&
        !r.date.conflict &&
        !r.date.anchorInvalid,
    )
    .sort((a, b) => b.index - a.index)[0];
  const anchor = previous?.date.value ?? db.settings.timeAnchor ?? "";
  let date = detectStoryDate(s.raw,text,anchor);
  if (date.inferred) {
    if (
      /计划|打算|希望|愿望|承诺|约定/.test(s.raw) &&
      /后|明天|下个月/.test(s.raw)
    )
      date = {
        value: "",
        precision: "unknown",
        basis: "未来计划不作为已发生日期",
      };
    else if (/回忆|想起|记得|曾经/.test(s.raw))
      date = {
        value: anchor,
        precision:
          anchor.length === 10 ? "day" : anchor.length === 7 ? "month" : "year",
        basis: "回忆行为沿用当前时间；被回忆事件日期单独核对",
        historicalCandidates: [date],
      };
    if (previous)
      date.anchor = { sourceId: previous.sourceId, hash: previous.hash };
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
      const status = dateInfo(extract(s.raw, rule), anchor);
      if (status.value) {
        let body = s.raw;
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
  const r = {
    id: old?.id ?? uid(),
    sourceId: s.id,
    index: s.index,
    hash: s.hash,
    text,
    revision: (old?.revision ?? 0) + 1,
    date,
    valid: true,
    manual: false,
    protected: false,
    createdAt: old?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    ...extra,
  };
  if (old) Object.assign(old, r);
  else db.records.push(r);
  return r;
}
export function pending(db, src, start = 0, end = src.length - 1) {
  return src.filter(
    (s) =>
      s.index >= start &&
      s.index <= end &&
      (!s.system || s.owned) &&
      !(db.settings.excludedSourceIds
        ? db.settings.excludedSourceIds.includes(s.id)
        : db.settings.excluded.includes(s.index)) &&
      !db.tombstones.some((t) => t.sourceId === s.id && t.hash === s.hash) &&
      !db.records.some(
        (r) =>
          !r.imported && r.sourceId === s.id && r.hash === s.hash && r.valid,
      ),
  );
}
export function validateBatch(raw, targets) {
  const parsed = JSON.parse(
    raw.replace(/^\s*```(?:json)?\s*/, "").replace(/\s*```\s*$/, ""),
  );
  if (!Array.isArray(parsed)) throw Error("批量输出必须为数组");
  const good = [],
    errors = [];
  for (const t of targets) {
    const xs = parsed.filter(
      (x) => x && typeof x === "object" && x.id === t.id,
    );
    if (xs.length !== 1 || typeof xs[0].text !== "string" || !xs[0].text.trim())
      errors.push(t.id);
    else good.push({ ...xs[0], text: xs[0].text.trim() });
  }
  return {
    good,
    errors,
    unknown: parsed
      .filter(
        (x) =>
          !x || typeof x !== "object" || !targets.some((t) => t.id === x.id),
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
    if (
      !db.tombstones.some((t) => t.sourceId === r.sourceId && t.hash === r.hash)
    )
      db.tombstones.push({
        sourceId: r.sourceId,
        hash: r.hash,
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
  const records = db.records.filter((r) => r.valid && !r.retired);
  const archives = db.archives.filter((a) => a.valid),
    events = db.events.filter((e) => e.valid),
    anniversaries = db.anniversaries.filter((a) => a.valid);
  const referenced = new Set([
    ...archives.flatMap((a) => a.sources.map((s) => s.id)),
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
      date: r.date,
      origin: r.origin,
    }));
  return {
    format: "story-journal",
    schema: 1,
    owner: db.bookId ?? db.owner,
    records,
    provenance,
    archives,
    events,
    anniversaries,
  };
}
export function importBook(db, p) {
  validateBook(p);
  const copy = clone(db);
  const counts = mergeBook(copy, p, uid);
  checkpoint(db, "导入");
  for (const key of ["records", "archives", "events", "anniversaries"])
    db[key] = copy[key];
  return counts;
}
export function health(db, src) {
  reconcile(db, src);
  return {
    存档: db.owner,
    有效摘要: db.records.filter((x) => x.valid && !x.retired).length,
    失效摘要: db.records.filter((x) => !x.valid).length,
    待摘要: pending(db, src).length,
    待核对日期: db.records.filter((x) => x.date?.conflict).length,
    失效归档: db.archives.filter((x) => !x.valid).length,
    断开事件: db.events.filter((x) => !x.valid).length,
    字节数: new TextEncoder().encode(JSON.stringify(db)).length,
  };
}

// Select representations as one coverage chain. Coverage is committed only after a
// representation fits the budget, so a rejected year falls back to month/floor.
export async function chooseLayers(db, src, count, available = null) {
  const rs = active(db, src),
    recent = new Set(
      (db.settings.window > 0 ? src.slice(-db.settings.window) : []).map(
        (x) => x.id,
      ),
    );
  const eligible = rs.filter(
    (r) =>
      !recent.has(r.sourceId) &&
      (r.imported || available === null || available.has(r.sourceId)),
  );
  const eligibleIds = new Set(
    db.records
      .filter(
        (r) =>
          r.valid &&
          !recent.has(r.sourceId) &&
          (r.imported || available === null || available.has(r.sourceId)),
      )
      .map((r) => r.id),
  );
  const now =
    rs
      .filter((r) => !r.imported && r.date.value)
      .sort((a, b) => b.index - a.index)[0]?.date.value ?? "";
  const monthNumber = (v) =>
    Number(v.slice(0, 4)) * 12 + Number(v.slice(5, 7) || 1);
  const archives = db.archives
    .filter(
      (a) =>
        a.valid &&
        (a.period.length === 4
          ? db.settings.injectYears !== false
          : db.settings.injectMonths !== false) &&
        a.sources.length &&
        a.sources.every((x) => eligibleIds.has(x.id)) &&
        (!now ||
          monthNumber(now) - monthNumber(a.period) >=
            (a.period.length === 4
              ? db.settings.yearAge
              : db.settings.monthAge)),
    )
    .sort(
      (a, b) =>
        a.period.length - b.period.length || b.period.localeCompare(a.period),
    );
  const events = db.events.filter(
    (e) =>
      e.valid &&
      db.settings.injectEvents !== false &&
      e.importance >= 3 &&
      e.sources.every((id) => eligibleIds.has(id)) &&
      !e.sources.some((id) =>
        recent.has(rs.find((r) => r.id === id)?.sourceId),
      ),
  );
  const candidates = [
    ...archives,
    ...(db.settings.injectFloors === false
      ? []
      : eligible.sort((a, b) => b.index - a.index)),
    ...events,
  ];
  const covered = new Set(),
    chosen = [],
    omitted = [],
    sourceIds = new Set();
  let text = "",
    tokens = 0;
  for (const r of candidates) {
    const ids = r.sources?.map((x) => (typeof x === "string" ? x : x.id)) ?? [
      r.id,
    ];
    const event = events.includes(r);
    if (!event && ids.some((id) => covered.has(id))) {
      omitted.push({ id: r.id, reason: "已由上级归档覆盖" });
      continue;
    }
    if (event && text.includes(r.text)) {
      omitted.push({ id: r.id, reason: "已包含同一事件正文" });
      continue;
    }
    const line = `${r.date?.conflict || r.date?.anchorInvalid ? "时间待核对" : (r.date?.value ?? r.period ?? "")} ${r.text}\n`;
    const n = await count(text + line);
    if (n > db.settings.budget) {
      omitted.push({ id: r.id, reason: "预算不足，下级记录仍可候选" });
      continue;
    }
    text += line;
    tokens = n;
    chosen.push(r.id);
    if (!event)
      for (const id of ids) {
        covered.add(id);
        const record = db.records.find((x) => x.id === id);
        if (record && !record.imported) sourceIds.add(record.sourceId);
      }
  }
  if (db.settings.anniversaryInject)
    for (const a of db.anniversaries.filter(
      (a) => a.valid && anniversaryNear(a, now, db.settings.anniversaryDays),
    )) {
      const line = `重要日期：${a.date} ${a.name}\n`;
      const n = await count(text + line);
      if (n <= db.settings.budget) {
        text += line;
        tokens = n;
        chosen.push(a.id);
      }
    }
  return {
    text,
    tokens,
    chosen,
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
  const kept = new Map();
  db.records = db.records.filter((r) => {
    if (r.valid || r.manual || r.protected || r.imported) return true;
    const at = r.updatedAt ?? r.createdAt ?? now;
    if (now - at > 7 * 86400000) return false;
    const n = kept.get(r.sourceId) ?? 0;
    kept.set(r.sourceId, n + 1);
    return n < 3;
  });
}

export function currentStoryDate(db, src = []) {
  for (const source of [...src].reverse()) {
    const r = db.records.find(
      (r) =>
        r.valid &&
        !r.imported &&
        r.sourceId === source.id &&
        r.hash === source.hash,
    );
    if (r) {
      if (r.date.value && !r.date.conflict && !r.date.anchorInvalid)
        return r.date.value;
      continue;
    }
    if (/计划|打算|愿望|回忆|想起|曾经/.test(source.raw)) continue;
    const date = dateInfo(source.raw);
    if (date.value && !date.conflict) return date.value;
  }
  return (
    db.records
      .filter(
        (r) =>
          r.valid &&
          !r.imported &&
          r.date.value &&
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
