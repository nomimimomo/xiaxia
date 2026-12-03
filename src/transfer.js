import { validDate } from "./time.js";
const object = (x) => !!x && typeof x === "object" && !Array.isArray(x);
const fail = (message) => {
  throw Error("手账文件校验失败：" + message);
};
const string = (x, name, max = 2000000, empty = false) => {
  if (typeof x !== "string" || x.length > max || (!empty && !x.trim()))
    fail(name + " 无效");
  return x;
};
const id = (x) => string(x, "记录标识", 2048);
const integer = (x, min = 0) => Number.isSafeInteger(x) && x >= min;
function date(x) {
  if (x?.anchorInvalid)
    return { value: "", precision: "unknown", basis: "原时间锚点失效，待核对" };
  if (
    !object(x) ||
    typeof x.value !== "string" ||
    (x.value !== "" && !validDate(x.value))
  )
    fail("剧情日期无效");
  const precision =
    x.value.length === 10
      ? "day"
      : x.value.length === 7
        ? "month"
        : x.value
          ? "year"
          : "unknown";
  if (
    x.season &&
    !["春", "夏", "秋", "冬", "春季", "夏季", "秋季", "冬季"].includes(x.season)
  )
    fail("季节无效");
  return {
    value: x.value,
    precision: x.season ? "season" : precision,
    season: x.season ?? "",
    manual: x.manual === true,
    conflict: x.conflict === true,
    basis: typeof x.basis === "string" ? x.basis.slice(0, 2000) : "",
  };
}
export function validateBook(pack) {
  if (!object(pack) || pack.format !== "story-journal" || pack.schema !== 1)
    fail("不支持的格式或版本");
  const owner = string(pack.owner, "存档身份", 2048);
  if (JSON.stringify(pack).length > 20000000) fail("文件超过 20MB");
  for (const key of ["records", "archives", "events", "anniversaries"])
    if (!Array.isArray(pack[key]) || pack[key].length > 50000)
      fail(key + " 列表无效");
  if (pack.provenance !== undefined && !Array.isArray(pack.provenance))
    fail("来源索引无效");
  const ids = new Set();
  const unique = (x) => {
    const value = id(x);
    if (ids.has(value)) fail("存在重复标识 " + value);
    ids.add(value);
    return value;
  };
  const parseRecord = (r, provenanceOnly = false) => {
    if (
      !object(r) ||
      !integer(r.revision, 1) ||
      !integer(r.index) ||
      typeof r.hash !== "string" ||
      !/^[a-f0-9]{64}$/i.test(r.hash)
    )
      fail("楼层版本或来源指纹无效");
    return {
      id: unique(r.id),
      sourceId: id(r.sourceId),
      hash: r.hash,
      index: r.index,
      revision: r.revision,
      text: provenanceOnly ? "" : string(r.text, "摘要正文"),
      date: date(r.date),
      manual: r.manual === true,
      protected: r.protected === true,
      retired: provenanceOnly,
      provenanceOnly,
      origin:
        typeof r.origin === "string"
          ? string(r.origin, "历史身份", 4096)
          : owner + ":" + r.id,
      valid: true,
    };
  };
  const records = pack.records.map((r) => parseRecord(r));
  const provenance = (pack.provenance ?? []).map((r) => parseRecord(r, true));
  const byRecord = new Map([...records, ...provenance].map((r) => [r.id, r]));
  const refs = (xs) => {
    if (!Array.isArray(xs) || !xs.length || xs.length > 50000)
      fail("来源关联必须为非空列表");
    const values = xs.map(id);
    if (
      new Set(values).size !== values.length ||
      values.some((x) => !byRecord.has(x))
    )
      fail("来源关联重复或断开");
    return values;
  };
  const archives = pack.archives.map((a) => {
    if (
      !object(a) ||
      !/^\d{4}(-\d{2})?$/.test(a.period) ||
      !validDate(a.period) ||
      !Array.isArray(a.sources)
    )
      fail("年月归档格式无效");
    refs(a.sources.map((s) => s?.id));
    if (
      a.sources.some(
        (s) =>
          !integer(s.revision, 1) || byRecord.get(s.id).revision !== s.revision,
      )
    )
      fail("归档来源版本不一致");
    return {
      id: unique(a.id),
      period: a.period,
      text: string(a.text, "归档正文"),
      sources: a.sources.map((s) => ({ id: s.id, revision: s.revision })),
      manual: a.manual === true,
      protected: a.protected === true,
      origin: typeof a.origin === "string" ? a.origin : owner + ":" + a.id,
      valid: true,
    };
  });
  const events = pack.events.map((e) => {
    if (!object(e)) fail("事件格式无效");
    const importance = e.importance ?? 1;
    if (!integer(importance, 1) || importance > 4) fail("事件重要性无效");
    const text = string(e.text, "事件正文");
    return {
      id: unique(e.id),
      title: string(e.title ?? text.slice(0, 40), "事件名称", 1000),
      text,
      importance,
      date: date(e.date ?? { value: "" }),
      sources: refs(e.sources),
      keywords: typeof e.keywords === "string" ? e.keywords.slice(0, 5000) : "",
      protected: e.protected === true || importance === 4,
      origin: typeof e.origin === "string" ? e.origin : owner + ":" + e.id,
      valid: true,
    };
  });
  const eventIds = new Set(events.map((e) => e.id));
  const anniversaries = pack.anniversaries.map((a) => {
    if (!object(a) || !validDate(a.date)) fail("纪念日日期无效");
    if (a.eventId && !eventIds.has(a.eventId)) fail("纪念日事件关联断开");
    const sources = a.sources === undefined ? [] : refs(a.sources);
    if (a.repeat !== undefined && !["year", "once"].includes(a.repeat))
      fail("纪念日重复方式无效");
    return {
      id: unique(a.id),
      name: string(a.name, "纪念日名称", 1000),
      date: a.date,
      precision:
        a.date.length === 10 ? "day" : a.date.length === 7 ? "month" : "year",
      people: typeof a.people === "string" ? a.people.slice(0, 5000) : "",
      source: typeof a.source === "string" ? a.source.slice(0, 2000) : "",
      sources,
      eventId: a.eventId ?? "",
      repeat: a.repeat ?? "year",
      origin: typeof a.origin === "string" ? a.origin : owner + ":" + a.id,
      valid: true,
    };
  });
  return {
    format: "story-journal",
    schema: 1,
    owner,
    records,
    provenance,
    archives,
    events,
    anniversaries,
  };
}

export function mergeBook(db, pack, newId) {
  const p = validateBook(pack); // Finish ALL validation before touching the live book.
  const remap = new Map();
  for (const key of [
    "records",
    "provenance",
    "archives",
    "events",
    "anniversaries",
  ])
    for (const r of p[key]) {
      const collection = key === "provenance" ? "records" : key;
      const old = db[collection].find((x) => x.origin === r.origin);
      if (
        old &&
        ((old.text ?? "") !== (r.text ?? "") ||
          JSON.stringify(old.date ?? "") !== JSON.stringify(r.date ?? ""))
      )
        fail("同一历史记录存在内容冲突，未覆盖：" + r.id);
      remap.set(r.id, old?.id ?? newId());
    }
  const additions = {
    records: [],
    archives: [],
    events: [],
    anniversaries: [],
  };
  for (const key of [
    "records",
    "provenance",
    "archives",
    "events",
    "anniversaries",
  ])
    for (const r of p[key]) {
      const collection = key === "provenance" ? "records" : key;
      if (db[collection].some((x) => x.origin === r.origin)) continue;
      const next = {
        ...structuredClone(r),
        id: remap.get(r.id),
        imported: true,
      };
      if (collection === "archives")
        next.sources = r.sources.map((x) => ({ ...x, id: remap.get(x.id) }));
      else if (collection === "events")
        next.sources = r.sources.map((x) => remap.get(x));
      else if (collection === "anniversaries") {
        next.eventId = r.eventId ? remap.get(r.eventId) : "";
        next.sources = r.sources.map((x) => remap.get(x));
      }
      additions[collection].push(next);
    }
  for (const key of Object.keys(additions)) db[key].push(...additions[key]);
  return Object.fromEntries(
    Object.entries(additions).map(([k, v]) => [k, v.length]),
  );
}
