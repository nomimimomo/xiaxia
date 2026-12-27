import { validDate } from "./time.js";
import * as M from "./model.js";
import { stalePeriods, pendingBuckets } from "./organize.js";
import { normalizeKnownBy, buildScopeKey, floorScope } from "./epistemic-partition.js";
import { runSummaryTask } from "./tasks.js";
import { archiveInput } from "./archive.js";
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
  if (pack.archiveDrafts !== undefined && (!Array.isArray(pack.archiveDrafts) || pack.archiveDrafts.length > 50000)) fail("总结草稿列表无效");
  if (pack.provenance !== undefined && !Array.isArray(pack.provenance))
    fail("来源索引无效");
  const ids = new Set();
  const unique = (x) => {
    const value = id(x);
    if (ids.has(value)) fail("存在重复标识 " + value);
    ids.add(value);
    return value;
  };
  const VALID_FACT_KINDS = new Set(["fact", "promise", "plan", "rumor", "wish", "prediction"]);
  const parseRecord = (r, provenanceOnly = false) => {
    if (
      !object(r) ||
      !integer(r.revision, 1) ||
      !integer(r.index) ||
      typeof r.hash !== "string" ||
      !/^[a-f0-9]{64}(?:\+[a-f0-9]{64})*$/i.test(r.hash)
    )
      fail("楼层版本或来源指纹无效");
    const rec = {
      id: unique(r.id),
      sourceId: id(r.sourceId),
      hash: r.hash,
      primaryHash: /^[a-f0-9]{64}$/i.test(r.primaryHash ?? "") ? r.primaryHash : r.hash.split("+").at(-1),
      contentVersion: r.contentVersion === undefined ? r.hash : string(r.contentVersion, "回合版本", 100000),
      sourceIds: Array.isArray(r.sourceIds) ? r.sourceIds.map(id) : [r.sourceId],
      floorRange: Array.isArray(r.floorRange) && r.floorRange.length === 2 && r.floorRange.every((v) => integer(v)) ? [...r.floorRange] : [r.index, r.index],
      branchId: typeof r.branchId === "string" ? r.branchId : M.DEFAULT_BRANCH_ID,
      structured: M.parseStructuredSummary({ ...(object(r.structured) ? r.structured : {}), text: r.text ?? "" }),
      index: r.index,
      revision: r.revision,
      text: provenanceOnly ? "" : string(M.stripThinkAndReasoning(r.text), "摘要正文"),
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
    if (integer(r.schemaVersion, 1)) rec.schemaVersion = r.schemaVersion;
    if (typeof r.factKind === "string" && VALID_FACT_KINDS.has(r.factKind)) rec.factKind = r.factKind;
    for (const field of ["toldDate", "occurredDate", "targetDateText"]) {
      if (r[field] === null) rec[field] = null;
      else if (typeof r[field] === "string" && r[field].length <= 2000) rec[field] = r[field];
    }
    for (const field of ["items", "quotes"]) {
      if (Array.isArray(r[field])) rec[field] = r[field].filter((x) => typeof x === "string").map((x) => x.slice(0, 2000));
    }
    if (r.displayOnly === true) rec.displayOnly = true;
    if (r.restricted === true) rec.restricted = true;
    if (r.scopeKind === "public" || r.scopeKind === "restricted") rec.scopeKind = r.scopeKind;
    if (Array.isArray(r.knownBy)) rec.knownBy = normalizeKnownBy(r.knownBy);
    if (object(r.epistemic)) {
      const ep = structuredClone(r.epistemic);
      if (Array.isArray(ep.knownBy)) ep.knownBy = normalizeKnownBy(ep.knownBy);
      rec.epistemic = ep;
    }
    if (object(r.resolution)) rec.resolution = structuredClone(r.resolution);
    return rec;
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
  const parseArchive = (a) => {
    if (
      !object(a) ||
      (a.kind === "range" ? !integer(a.rangeStart) || !integer(a.rangeEnd) || a.rangeEnd < a.rangeStart
        : !/^\d{4}(-\d{2})?$/.test(a.period) || !validDate(a.period)) ||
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
    if (a.scopeKind !== undefined && a.scopeKind !== "public" && a.scopeKind !== "restricted")
      fail("归档作用域类型无效");
    if (a.knownBy !== undefined && !Array.isArray(a.knownBy))
      fail("归档知情人列表无效");
    const knownBy = a.knownBy !== undefined ? normalizeKnownBy(a.knownBy) : undefined;
    let scopeKey;
    if (a.scopeKey !== undefined) {
      scopeKey = string(a.scopeKey, "归档作用域键", 2048);
    } else if (a.scopeKind === "restricted" && a.kind !== "range") {
      scopeKey = (a.period.length === 4 ? "year:" : "month:") + a.period + ":" + buildScopeKey("restricted", knownBy ?? []);
    }
    const next = {
      id: unique(a.id),
      period: a.period,
      ...(a.kind === "range" ? { kind: "range", period: "", rangeStart: a.rangeStart, rangeEnd: a.rangeEnd, label: string(a.label ?? "范围总结", "范围名称", 2000) } : {}),
      text: string(M.stripThinkAndReasoning(a.text), "归档正文"),
      sources: a.sources.map((s) => ({ id: s.id, revision: s.revision })),
      manual: a.manual === true,
      protected: a.protected === true,
      origin: typeof a.origin === "string" ? a.origin : owner + ":" + a.id,
      valid: true,
    };
    if (a.scopeKind !== undefined) next.scopeKind = a.scopeKind;
    if (knownBy !== undefined) next.knownBy = knownBy;
    if (scopeKey !== undefined) next.scopeKey = scopeKey;
    if (a.manualLock === true) next.manualLock = true;
    if (a.displayOnly === true) next.displayOnly = true;
    if (typeof a.dirty === "boolean") next.dirty = a.dirty;
    if (a.dirtyReason === null || typeof a.dirtyReason === "string") next.dirtyReason = a.dirtyReason;
    if (Array.isArray(a.dirtyFloors)) next.dirtyFloors = a.dirtyFloors.filter((f) => integer(f));
    if (Array.isArray(a.dirtyRecordIds)) next.dirtyRecordIds = a.dirtyRecordIds.filter((x) => typeof x === "string" && x.trim()).map((x) => x.slice(0, 2048));
    if (Array.isArray(a.sourceFloors)) next.sourceFloors = a.sourceFloors.filter((f) => integer(f));
    if (Array.isArray(a.errata)) next.errata = structuredClone(a.errata);

    // Fail-closed consistency check: restricted sources must not enter a public or wider-audience archive.
    for (const s of next.sources) {
      const rec = byRecord.get(s.id);
      const srcScope = floorScope(rec);
      if (srcScope.scopeKind !== "restricted") continue;
      if (
        next.scopeKind !== "restricted" ||
        !next.knownBy?.length ||
        !next.knownBy.every((who) => srcScope.knownBy.includes(who))
      ) {
        next.dirty = true;
        next.dirtyReason = "epistemic_downgrade";
        break;
      }
    }
    return next;
  };
  const archives = pack.archives.map(parseArchive);
  const archiveDrafts = (pack.archiveDrafts ?? []).map(parseArchive);
  const events = pack.events.map((e) => {
    if (!object(e)) fail("事件格式无效");
    const importance = e.importance ?? 1;
    if (!integer(importance, 1) || importance > 4) fail("事件重要性无效");
    const text = string(M.stripThinkAndReasoning(e.text), "事件正文");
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
    const sources = a.sources === undefined || (Array.isArray(a.sources) && !a.sources.length) ? [] : refs(a.sources);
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
    archiveDrafts,
    events,
    anniversaries,
  };
}

export function mergeBook(db, pack, newId) {
  const p = validateBook(pack); // Finish ALL validation before touching the live book.
  const conflicts = importConflicts(db, p);
  if (conflicts.length) {
    const error = Error("手账文件校验失败：同一历史记录存在内容冲突，未覆盖：" + conflicts.map((c) => c.incomingId).join("、"));
    error.code = "IMPORT_CONFLICT";
    error.conflicts = conflicts;
    throw error;
  }
  const remap = new Map();
  for (const key of [
    "records",
    "provenance",
    "archives",
    "archiveDrafts",
    "events",
    "anniversaries",
  ])
    for (const r of p[key]) {
      const collection = key === "provenance" ? "records" : key;
      const old = (db[collection] ?? []).find((x) => x.origin === r.origin);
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
    archiveDrafts: [],
    events: [],
    anniversaries: [],
  };
  for (const key of [
    "records",
    "provenance",
    "archives",
    "archiveDrafts",
    "events",
    "anniversaries",
  ])
    for (const r of p[key]) {
      const collection = key === "provenance" ? "records" : key;
      if ((db[collection] ?? []).some((x) => x.origin === r.origin)) continue;
      const next = {
        ...structuredClone(r),
        id: remap.get(r.id),
        imported: true,
        historyId: "history:" + p.owner,
        historyLabel: "往期历史记忆",
        originalIndex: r.index ?? null,
        originalSourceId: r.sourceId ?? null,
        originalBranchId: r.branchId ?? null,
        originalSources: r.sources ? structuredClone(r.sources) : undefined,
        originalEventId: r.eventId ?? undefined,
      };
      if (collection === "archives" || collection === "archiveDrafts") {
        next.sources = r.sources.map((x) => ({ ...x, id: remap.get(x.id) }));
        if (Array.isArray(r.dirtyRecordIds))
          next.dirtyRecordIds = r.dirtyRecordIds.map((x) => remap.get(x) ?? x);
        if (Array.isArray(r.errata))
          next.errata = r.errata.map((e) =>
            object(e) && e.recordId ? { ...structuredClone(e), recordId: remap.get(e.recordId) ?? e.recordId } : structuredClone(e),
          );
      }
      else if (collection === "events")
        next.sources = r.sources.map((x) => remap.get(x));
      else if (collection === "anniversaries") {
        next.eventId = r.eventId ? remap.get(r.eventId) : "";
        next.sources = r.sources.map((x) => remap.get(x));
      }
      additions[collection].push(next);
    }
  for (const key of Object.keys(additions)) { db[key] ??= []; db[key].push(...additions[key]); }
  return Object.fromEntries(
    Object.entries(additions).map(([k, v]) => [k, v.length]),
  );
}

export function importConflicts(db, pack) {
  const p = validateBook(pack), conflicts = [];
  for (const key of ["records", "provenance", "archives", "archiveDrafts", "events", "anniversaries"]) {
    const collection = key === "provenance" ? "records" : key;
    for (const incoming of p[key]) {
      const old = (db[collection] ?? []).find((r) => r.origin === incoming.origin);
      if (!old) continue;
      const fields = ["text", "date", "revision", "hash", "primaryHash", "contentVersion", "sourceId", "sourceIds", "structured", "period", "rangeStart", "rangeEnd", "label", "name", "title", "importance", "protected", "manual", "scopeKind", "scopeKey", "knownBy", "restricted", "epistemic", "manualLock", "dirtyReason"]
        .filter((field) => JSON.stringify(old[field] ?? "") !== JSON.stringify(incoming[field] ?? ""));
      if (incoming.sources && JSON.stringify(old.originalSources ?? old.sources ?? []) !== JSON.stringify(incoming.sources)) fields.push("sources");
      if (incoming.eventId && (old.originalEventId ?? old.eventId) !== incoming.eventId) fields.push("eventId");
      if (fields.length) conflicts.push({ collection, origin: incoming.origin, existingId: old.id, incomingId: incoming.id, fields });
    }
  }
  return conflicts;
}

function detectIsGroup(j) {
  const ctx = j?.context?.() ?? {};
  return !!(ctx.isGroup || j?.db?.isGroup || (ctx.groupId != null && ctx.groupId !== ""));
}

export function exportPrecheck(j) {
  const isGroup = detectIsGroup(j);
  const pending = M.pendingTurns(j.db, j.src);
  const periods = stalePeriods(j.db, j.src, isGroup);
  const bucketCount = isGroup
    ? periods.reduce((n, p) => n + pendingBuckets(j.db, p).length, 0)
    : periods.length;
  return {
    pendingTurns: pending.map((t) => ({ id: t.id, sourceId: t.sourceId, sourceIds: [...t.sourceIds], contentVersion: t.contentVersion, compositeKey: t.compositeKey, startIndex: t.startIndex, endIndex: t.endIndex })),
    stalePeriods: periods,
    estimatedCalls: pending.length + bucketCount,
    snapshotRevision: j.db.revision,
    totalValidRecords: j.db.records.filter((r) => r.valid && !r.retired).length,
    summaryText: pending.length + " 回合待摘要，" + periods.length + " 个阶段待更新；预计至少 " + (pending.length + bucketCount) + " 次 API 调用（补摘要后可能识别出新阶段），直接导出不调用 API。",
  };
}

// Explicitly invoked by the export confirmation UI; exportBook itself never calls a model.
export async function completeExport(j, { snapshotId, precheck } = {}) {
  j.assertEnabled();
  j.assertWritable();
  j.assertNotBusy();
  if (j._exportCompleting) throw Error("导出补全正在运行");
  j._exportCompleting = true;
  const epoch = j.epoch, owner = j.owner, branchId = M.activeBranchId(j.db);
  let snapshot;
  const current = () => {
    if (epoch !== j.epoch || owner !== j.owner || branchId !== M.activeBranchId(j.db)) throw Error("存档或分支已切换，停止导出补全");
  };
  try {
    await j.refresh();
    current();
    j.db.exportSnapshots ??= [];
    snapshot = snapshotId ? j.db.exportSnapshots.find((s) => s.id === snapshotId) : null;
    if (snapshotId && !snapshot) throw Error("导出快照不存在");
    if (!snapshot) {
      const check = exportPrecheck(j);
      if (precheck && (precheck.snapshotRevision !== check.snapshotRevision ||
        JSON.stringify(precheck.pendingTurns) !== JSON.stringify(check.pendingTurns))) throw Error("导出预检查后来源已变化，请重新确认 API 范围");
      snapshot = { id: M.uid(), bookId: j.db.bookId, owner, branchId, revision: check.snapshotRevision,
        targets: check.pendingTurns, recordVersions: j.db.records.filter((r) => r.valid).map((r) => ({ id: r.id, revision: r.revision })),
        sourceVersions: j.src.map((s) => ({ id: s.id, hash: s.hash })), donePeriods: [], status: "pending", at: Date.now() };
      j.db.exportSnapshots.push(snapshot);
    }
    if (snapshot.bookId !== j.db.bookId || snapshot.owner !== owner || snapshot.branchId !== branchId) throw Error("快照不属于当前存档或分支");
    if (snapshot.status === "done") return { snapshotId: snapshot.id, status: "done", taskId: snapshot.taskId ?? null, pack: M.clone(snapshot.pack) };
    j.stopped = false;
    snapshot.status = "running";
    await j.save();
    current();
    const targets = snapshot.targets;
    const remainingTargets = targets.filter((t) => !j.db.records.some((r) => !r.imported && r.valid && r.sourceId === t.id && r.contentVersion === t.contentVersion && (r.branchId ?? M.DEFAULT_BRANCH_ID) === branchId));
    if (j.stopped) {
      snapshot.status = "paused";
      await j.save();
      return { snapshotId: snapshot.id, status: "paused", pack: null };
    }
    if (remainingTargets.length) {
      await runSummaryTask(j, { start: Math.min(...targets.map((t) => t.startIndex)), end: Math.max(...targets.map((t) => t.endIndex)),
        single: true, resumeId: snapshot.taskId ?? null, targetSnapshot: targets, exportSnapshotId: snapshot.id, promptKind: "floor" });
      current();
      const task = j.db.tasks.find((t) => t.id === snapshot.taskId);
      if (j.stopped || !task || task.status !== "done") {
        snapshot.status = "paused";
        await j.save();
        return { snapshotId: snapshot.id, status: snapshot.status, taskId: snapshot.taskId, pack: null };
      }
    }
    const allowed = new Set(snapshot.recordVersions.map((r) => r.id));
    for (const t of targets) {
      const r = j.db.records.find((r) => !r.imported && r.valid && r.sourceId === t.id && r.contentVersion === t.contentVersion && (r.branchId ?? M.DEFAULT_BRANCH_ID) === branchId);
      if (!r) throw Error("快照来源已变化或摘要缺失，请重新预检查");
      allowed.add(r.id);
    }
    for (const version of snapshot.recordVersions) {
      if (!j.db.records.some((r) => r.id === version.id && r.valid && r.revision === version.revision)) throw Error("快照摘要版本已变化，请重新预检查");
    }
    const view = { ...j.db, records: j.db.records.filter((r) => allowed.has(r.id)) };
    const frozenSrc = j.src.filter((s) => snapshot.sourceVersions.some((v) => v.id === s.id && v.hash === s.hash));
    const isGroup = detectIsGroup(j);
    snapshot.periods ??= stalePeriods(view, frozenSrc, isGroup);
    if (isGroup) snapshot.doneBuckets ??= [];
    for (const period of snapshot.periods) {
      if (snapshot.donePeriods.includes(period)) continue;
      current();
      if (j.stopped) break;
      if (isGroup) {
        const buckets = pendingBuckets(view, period);
        for (const bucket of buckets) {
          if (snapshot.doneBuckets.includes(bucket.scopeKey)) continue;
          current();
          if (j.stopped) break;
          const draft = await j._archiveDraft(() => bucket, {
            period,
            scopeKey: bucket.scopeKey,
            scopeKind: bucket.scopeKind,
            knownBy: bucket.knownBy,
            dirty: false,
            dirtyReason: null,
            dirtyFloors: [],
            dirtyRecordIds: [],
            needsUpdate: false,
            errata: [],
          });
          current();
          j.db.archiveDrafts ??= [];
          j.db.archiveDrafts = j.db.archiveDrafts.filter((d) => d.id !== draft.id);
          j.db.archiveDrafts.push(draft);
          snapshot.doneBuckets.push(bucket.scopeKey);
          await j.save();
        }
        if (j.stopped) break;
        snapshot.donePeriods.push(period);
        await j.save();
      } else {
        const draft = await j._archiveDraft(() => archiveInput(view, period), { period });
        current();
        j.db.archiveDrafts ??= [];
        j.db.archiveDrafts = j.db.archiveDrafts.filter((d) => d.id !== draft.id);
        j.db.archiveDrafts.push(draft);
        snapshot.donePeriods.push(period);
        await j.save();
      }
    }
    snapshot.status = j.stopped ? "paused" : "done";
    if (snapshot.status === "done") {
      const pack = M.exportBook({ ...j.db, records: view.records }), recordIds = new Set([...pack.records, ...pack.provenance].map((r) => r.id));
      const sourcesFit = (entry) => entry.sources?.length && entry.sources.every((s) => recordIds.has(typeof s === "string" ? s : s.id));
      pack.archives = pack.archives.filter(sourcesFit);
      pack.archiveDrafts = pack.archiveDrafts.filter(sourcesFit);
      pack.events = pack.events.filter(sourcesFit);
      const eventIds = new Set(pack.events.map((e) => e.id));
      pack.anniversaries = pack.anniversaries.filter((a) => (!a.eventId || eventIds.has(a.eventId)) && (!a.sources?.length || sourcesFit(a)));
      snapshot.pack = pack;
    }
    await j.save();
    current();
    return { snapshotId: snapshot.id, status: snapshot.status, taskId: snapshot.taskId ?? null,
      pack: snapshot.status === "done" ? M.clone(snapshot.pack) : null, draftIds: (j.db.archiveDrafts ?? []).filter((d) => snapshot.donePeriods.includes(d.period)).map((d) => d.id) };
  } catch (e) {
    if (snapshot && epoch === j.epoch && owner === j.owner) {
      snapshot.status = e.isCancelled || j.stopped ? "paused" : "failed";
      snapshot.error = e.message;
      try { await j.save(); } catch { /* Keep the original failure; unverified progress is never reported as saved. */ }
    }
    throw e;
  } finally {
    j._exportCompleting = false;
  }
}
