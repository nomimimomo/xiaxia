import { auditSummaryQuality } from "./summary-quality.js";
import { BoundedUndoStack, MAX_UNDO_PATCH_BYTES } from "./undo-stack.js";
import { blockedArchive } from "./epistemic-partition.js";
import { detectStateConflicts } from "./bitemporal-state.js";

const locked = r => r.manual || r.protected || r.manualLock || r.locked;
const rowsKey = db => Array.isArray(db.records) ? "records" : "entries";
const branchKey = r => JSON.stringify([r.branchId ?? "main",r.compositeKey,String(r.scopeKey ?? "public")]);
const sourceKey = r => JSON.stringify([r.branchId ?? "main",r.sourceId,r.hash]);
const refId = ref => typeof ref === "string" ? ref : ref?.id;
const badFloor = (n,len) => !Number.isInteger(n) || n < 0 || n >= len;
const archiveKeys = ["archives","months","years"];

function mounts(db) {
  const refs = [], seen = new Set();
  // The settings entry owns the current binding. Older aliases only fill gaps.
  for (const [collection,list] of [["settings.prequelRefs",db.settings?.prequelRefs],["prequelRefs",db.prequelRefs]]) {
    if (!Array.isArray(list)) continue;
    for (const [index,ref] of list.entries()) {
      const id = String(ref?.refId ?? ref?.bookId ?? refId(ref) ?? "").trim();
      if (id && seen.has(id)) continue;
      seen.add(id);
      refs.push({collection,index,id,ref});
    }
  }
  return refs;
}

function unavailable(value) {
  return value === false || value?.missing === true || value?.available === false ||
    value?.exists === false || ["missing","not_found","hash_mismatch"].includes(value?.status ?? value);
}

// Only called by explicit inspection. The standalone v2.5 base lacks A's store.
export async function readPrequelHealthStatus(db, store) {
  const refs = mounts(db);
  const statuses = new Map();
  if (!refs.length) return statuses;
  if (!store && refs.some(({ref}) => ref?.sourceKey)) {
    try {
      store = (await import(new URL("./prequel-store.js",import.meta.url).href)).prequelStore;
    } catch { /* An unavailable adapter cannot prove a reference is missing. */ }
  }
  for (const {id,ref} of refs) {
    if (!id || (typeof ref === "object" && unavailable(ref))) { statuses.set(id,false); continue; }
    statuses.set(id,"unchecked");
    if (!ref?.sourceKey || !store) continue;
    try {
      const mode = store.mode;
      const bundle = await store.get(ref.sourceKey);
      if (!bundle && mode === "indexedDB" && store.mode === "memory") continue;
      statuses.set(id,Boolean(bundle && (!ref.contentHash || bundle.contentHash === ref.contentHash)));
    } catch { /* Leave storage errors unverified. */ }
  }
  return statuses;
}

export function runJournalHealthCheck(db, srcLen, prequelStatusMap, src = [], opts = {}) {
  // Keep the length/status-map form used by Journal and repair rechecks.
  if (Array.isArray(srcLen)) {
    src = srcLen;
    srcLen = src.length;
    opts = prequelStatusMap ?? {};
    prequelStatusMap = opts.prequelStatusMap;
  } else if (prequelStatusMap?.storageHealth && arguments.length === 3) {
    opts = prequelStatusMap;
    prequelStatusMap = opts.prequelStatusMap;
  }
  const issues = [];
  const add = (code,collection,index) => issues.push({
    code,collection,index,revision:db.revision ?? 0,autoFixable:code !== "MISSING_PREQUEL_REF",
  });
  const key = rowsKey(db), rows = db[key] ?? [];
  const byId = new Map(rows.map(r => [r.id,r]));
  const sources = new Set(rows.filter(r => r.sourceId).map(sourceKey));
  const protectedIds = new Set(), protectedFloors = new Set();
  for (const name of archiveKeys) for (const a of db[name] ?? []) {
    if (!blockedArchive(a)) continue;
    for (const ref of [...(a.sources ?? []), ...(a.sourceIds ?? [])]) protectedIds.add(refId(ref));
    for (const floor of a.sourceFloors ?? []) protectedFloors.add(floor);
  }
  const groups = new Map();
  for (const [i,r] of rows.entries()) {
    if (!r.compositeKey || blockedArchive(r)) continue;
    const k = branchKey(r);
    if (!groups.has(k)) groups.set(k,[]);
    groups.get(k).push(i);
  }
  for (const indices of groups.values()) {
    if (indices.length < 2) continue;
    const keep = indices.find(i => locked(rows[i])) ??
      indices.find(i => rows[i].valid !== false && !rows[i].retired) ?? indices[0];
    for (const i of indices) {
      if (i === keep || protectedIds.has(rows[i].id) || protectedFloors.has(rows[i].index ?? rows[i].floor)) continue;
      add("DUPLICATE_COMPOSITE_KEY",key,i);
    }
  }
  function dirty(item,collection,i) {
    if (Array.isArray(item.dirtyFloors) && item.dirtyFloors.some(f => badFloor(f,srcLen)))
      add("OUT_OF_RANGE_DIRTY_FLOOR",collection,i);
  }
  dirty(db,"root",0);
  for (const name of archiveKeys) {
    for (const [i,a] of (db[name] ?? []).entries()) {
      if (blockedArchive(a)) continue;
      if ((a.sources ?? a.sourceIds ?? []).some(ref => {
        const row = byId.get(refId(ref));
        return !row || (ref?.revision != null && ref.revision !== row.revision);
      })) add("BROKEN_ARCHIVE_SOURCE",name,i);
      dirty(a,name,i);
    }
  }
  for (const [i,t] of (db.tombstones ?? []).entries()) {
    const id = t.recordId ?? t.entryId;
    const orphan = id != null ? !byId.has(id) : t.sourceId && t.hash ? !sources.has(sourceKey(t))
      : t.compositeKey ? !groups.has(branchKey(t)) : !rows.some(r => t.sourceId ? r.sourceId === t.sourceId : r.id === (t.id ?? t));
    if (orphan) add("ORPHAN_TOMBSTONE","tombstones",i);
  }
  const registry = db.entityRegistry?.items ?? db.entityRegistry;
  if (Array.isArray(registry)) registry.forEach((e,i) => {
    if ((e.lastFloor != null && e.lastFloor !== -1 && badFloor(e.lastFloor,srcLen)) ||
        (e.recordId != null && !byId.has(e.recordId)) ||
        e.sourceIds?.some(id => !byId.has(id))) add("STALE_ENTITY_REGISTRY","entityRegistry",i);
  });
  for (const {id,ref,collection,index} of mounts(db)) {
    const status = prequelStatusMap instanceof Map ? prequelStatusMap.get(id)
      : Object.hasOwn(prequelStatusMap ?? {},id) ? prequelStatusMap[id] : undefined;
    if (!id || (typeof ref === "object" && unavailable(ref)) || unavailable(status) || (prequelStatusMap && status == null))
      add("MISSING_PREQUEL_REF",collection,index);
  }
  const { total, score, flaggedCount, countsByCode } = auditSummaryQuality(db, src);
  if (flaggedCount) issues.push({
    code: "SUMMARY_QUALITY", collection: key, index: -1, revision: db.revision ?? 0,
    autoFixable: false, total, score, flaggedCount, countsByCode,
  });
  const hasExplicitStateData = Boolean(db.stateLedger) ||
    rows.some(r => Array.isArray(r?.stateChanges) && r.stateChanges.length > 0);
  if (hasExplicitStateData) {
    for (const conflict of detectStateConflicts(db)) {
      issues.push({
        code: "STATE_CONFLICT", collection: key, index: -1, revision: db.revision ?? 0,
        autoFixable: false, branchId: conflict.branchId, floor: conflict.floor,
        predicate: conflict.predicate, count: conflict.count,
      });
    }
  }
  const health = opts?.storageHealth;
  if (health?.needsBackupWarning === true) {
    const { total, backedUp } = health.prequelBackup ?? {};
    const count = Number.isSafeInteger(total) && Number.isSafeInteger(backedUp) &&
      backedUp >= 0 && total > backedUp ? total - backedUp : 1;
    issues.push({ code: "STORAGE_EVICTION_RISK", severity: "warn", autoFixable: false,
      count, message: "本地存储可能被清理，请及时备份前传。" });
  }
  return issues;
}

// Store only changed collections. No undo payload is serialized into chat metadata.
export class HealthUndoStack extends BoundedUndoStack {
  constructor() { super(10); }
  popAndApplyInverse(db) { return undoHealthRepair(db,this); }
}

export function undoHealthRepair(db,stack) {
  const frames = Array.isArray(stack) ? stack : stack.frames;
  const frame = frames.at(-1);
  if (!frame) return {ok:false,reason:"EMPTY"};
  if (frame.kind !== "health" || frame.afterStateVersion !== db.revision)
    return {ok:false,reason:"VERSION_DRIFT"};
  const nextDb = structuredClone(db);
  for (const [key,...value] of frame.previous) {
    if (value.length) nextDb[key] = structuredClone(value[0]);
    else delete nextDb[key];
  }
  nextDb.revision++;
  frames.pop();
  const prior = frames.at(-1);
  if (prior?.kind === "health" && prior.afterStateVersion === frame.beforeVersion)
    prior.afterStateVersion = nextDb.revision;
  return {ok:true,nextDb,nextJournal:nextDb};
}

export function applySafeHealthRepairs(db,srcLen,issues,undoStack = new HealthUndoStack()) {
  if (!Number.isSafeInteger(srcLen) || srcLen < 0) throw Error("楼层范围无效");
  const nextDb = structuredClone(db);
  const identity = i => JSON.stringify([i.code,i.collection,i.index,i.revision]);
  const selected = new Set(issues.filter(i => i.autoFixable).map(identity));
  const checks = () => runJournalHealthCheck(nextDb,srcLen);
  const initial = checks();
  const approved = initial.filter(i => selected.has(identity(i)));
  const key = rowsKey(nextDb);
  const duplicates = new Set(), orphans = new Set();
  const validIds = new Set(nextDb[key]?.map(r => r.id));
  for (const {code,collection,index} of approved) {
    if (code === "DUPLICATE_COMPOSITE_KEY" && !locked(nextDb[key][index])) duplicates.add(index);
    if (code === "ORPHAN_TOMBSTONE" && !locked(nextDb.tombstones[index])) orphans.add(index);
    if (code === "OUT_OF_RANGE_DIRTY_FLOOR") {
      const item = collection === "root" ? nextDb : nextDb[collection][index];
      item.dirtyFloors = item.dirtyFloors.filter(f => !badFloor(f,srcLen));
    }
    if (code === "STALE_ENTITY_REGISTRY") {
      const e = (nextDb.entityRegistry.items ?? nextDb.entityRegistry)[index];
      if (e.lastFloor != null && badFloor(e.lastFloor,srcLen)) e.lastFloor = -1;
      if (!validIds.has(e.recordId)) delete e.recordId;
      if (e.sourceIds) e.sourceIds = e.sourceIds.filter(id => validIds.has(id));
    }
  }
  if (duplicates.size) {
    for (const i of duplicates) (nextDb.archivedDuplicates ??= []).push(nextDb[key][i]);
    nextDb[key] = nextDb[key].filter((_,i) => !duplicates.has(i));
  }
  if (orphans.size) nextDb.tombstones = nextDb.tombstones.filter((_,i) => !orphans.has(i));
  // Never let a partial source set loosen inherited knowledge restrictions.
  const original = new Set(initial.map(identity));
  for (const issue of checks()) {
    if (issue.code !== "BROKEN_ARCHIVE_SOURCE" ||
        (!selected.has(identity(issue)) && original.has(identity(issue)))) continue;
    const a = nextDb[issue.collection][issue.index];
    if (blockedArchive(a)) continue;
    for (const field of ["sources","sourceIds"]) if (a[field]?.length) {
      (a.brokenSources ??= []).push(...a[field]);
      a[field] = [];
    }
    a.valid = false;
    a.needsUpdate = true;
  }
  const previous = [];
  for (const field of [key,...archiveKeys,"tombstones","dirtyFloors","entityRegistry","archivedDuplicates"]) {
    if (JSON.stringify(db[field]) === JSON.stringify(nextDb[field])) continue;
    previous.push(Object.hasOwn(db,field) ? [field,structuredClone(db[field])] : [field]);
  }
  if (previous.length) {
    nextDb.revision = (db.revision ?? 0)+1;
    const frame = {kind:"health",beforeVersion:db.revision ?? 0,afterStateVersion:nextDb.revision,previous};
    if (Array.isArray(undoStack)) {
      if (JSON.stringify(previous).length * 2 <= MAX_UNDO_PATCH_BYTES) {
        undoStack.push(frame);
        if (undoStack.length > 10) undoStack.shift();
      }
    } else {
      undoStack.push(frame);
    }
  }
  return {nextDb,undoStack,changed:previous.length > 0};
}
