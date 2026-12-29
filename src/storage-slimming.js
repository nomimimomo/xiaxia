import { activeBranchId, DEFAULT_BRANCH_ID } from "./model-core.js";
import { blockedArchive } from "./epistemic-partition.js";
import { claimKind, validatePrequelRefs } from "./prequel.js";
import { buildPrequelBundle as buildIndex, stableStringify } from "./prequel-bundle.js";
import { digest } from "./crypto.js";

const encoder = new TextEncoder();
const bytes = value => encoder.encode(JSON.stringify(value)).byteLength;
const tombId = t => t.id ?? t.compositeKey ?? t.sourceId;
const usable = r => r.valid !== false && !r.retired && !r.needsUpdate && !r.displayOnly && !blockedArchive(r);
const branch = r => r.branchId ?? DEFAULT_BRANCH_ID;
const range = r => r.floorRange ?? [r.index, r.index];

export function measureDbStorageBreakdown(db, budgetBytes = 600 * 1024) {
  const totalBytes = bytes(db), ratio = totalBytes / budgetBytes;
  const sections = {};
  for (const key of ["records", "archives", "tombstones", "entityRegistry", "tasks", "logs"])
    sections[key] = db[key] == null ? 0 : bytes(db[key]);
  return { totalBytes, budgetBytes, ratio, level: ratio >= .85 ? "critical" : ratio >= .7 ? "warn" : "ok", sections };
}

function mountRef(bundle, title, charBindingKey, order, backup) {
  return {
    refId: bundle.contentHash.slice(0, 24), title, sourceKey: bundle.bundleId,
    entryPrefix: "pq", contentHash: bundle.contentHash, charBindingKey,
    sourceType: backup ? "worldbook_backup" : "external_snapshot_ref",
    order, enabled: true, maxBudgetRatio: .25,
  };
}

function uniqueIds(rows, key) {
  const seen = new Set(), duplicates = new Set();
  for (const row of rows) {
    const id = key(row);
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  return id => !!id && !duplicates.has(id);
}

function archiveIndex(db, branchId) {
  const byId = new Map(), byFloor = new Map();
  function add(map, key, value) {
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(value);
  }
  for (const a of db.archives ?? []) {
    if (!usable(a) || branch(a) !== branchId || !["month", "year"].includes(a.kind)) continue;
    for (const s of a.sources ?? []) add(byId, s?.id ?? s, { archive: a, revision: s?.revision });
    if (!a.sources?.length)
      for (const floor of a.sourceFloors ?? []) add(byFloor, floor, a);
  }
  return r => [
    ...(byId.get(r.id) ?? []).filter(s => s.revision == null || s.revision === r.revision).map(s => s.archive),
    ...(byFloor.get(r.index ?? range(r)[1]) ?? []),
  ];
}

function archiveRecordIds(a, records, branchId) {
  const matched = new Set();
  const byId = new Map();
  const byFloor = new Map();
  for (const r of records) {
    if (!r?.id || branch(r) !== branchId) continue;
    byId.set(r.id, r);
    const f = r.index ?? range(r)[1];
    if (Number.isInteger(f)) {
      if (!byFloor.has(f)) byFloor.set(f, []);
      byFloor.get(f).push(r);
    }
  }
  const sourceRefs = Array.isArray(a.sources) ? a.sources : Array.isArray(a.sourceIds) ? a.sourceIds : [];
  if (sourceRefs.length) {
    for (const s of sourceRefs) {
      const id = s?.id ?? s;
      const r = byId.get(id);
      if (r && (s?.revision == null || s.revision === r.revision)) matched.add(r.id);
    }
  } else {
    for (const floor of a.sourceFloors ?? []) {
      for (const r of byFloor.get(floor) ?? []) matched.add(r.id);
    }
  }
  return matched;
}

function eventProtectedRecordIds(db, branchId) {
  const protectedIds = new Set();
  for (const col of [db?.events, db?.anniversaries]) {
    for (const item of col ?? []) {
      if (!item || item.retired || item.valid === false) continue;
      if (item.branchId && item.branchId !== branchId) continue;
      for (const ref of [...(item.sources ?? []), ...(item.sourceRevisions ?? [])]) {
        const id = typeof ref === "string" ? ref : ref?.id;
        if (id) protectedIds.add(id);
      }
    }
  }
  return protectedIds;
}

function computeArchiveClosure(db, branchId, initialCandidateIds) {
  const records = db.records ?? [];
  const archives = db.archives ?? [];
  const sealSet = new Set(initialCandidateIds);
  const meta = archives.map((a, idx) => {
    const active = a && a.valid !== false && !a.retired && branch(a) === branchId;
    const eligibleKind = active && usable(a) && ["month", "year"].includes(a.kind) && !!a.id;
    const deps = active ? archiveRecordIds(a, records, branchId) : new Set();
    return { a, idx, active, eligibleKind, deps };
  });
  const maxIters = archives.length + records.length + 1;
  for (let iter = 0; iter < maxIters; iter++) {
    let changed = false;
    for (const m of meta) {
      if (!m.active || !m.deps.size) continue;
      const canSealAll = m.eligibleKind && [...m.deps].every(id => sealSet.has(id));
      if (!canSealAll) {
        for (const id of m.deps) {
          if (sealSet.delete(id)) changed = true;
        }
      }
    }
    if (!changed) break;
  }
  const sealableArchiveIds = [];
  for (const m of meta) {
    if (m.eligibleKind && m.deps.size > 0 && [...m.deps].every(id => sealSet.has(id))) {
      sealableArchiveIds.push(m.a.id);
    }
  }
  return { sealSet, sealableArchiveIds };
}

function slimDb(db, plan, refs) {
  const ids = new Set(plan.sealableRecordIds);
  const archIds = new Set(plan.sealableArchiveIds ?? []);
  const expired = new Set(plan.prunableTombstoneIds);
  return {
    ...db,
    settings: { ...db.settings, prequelRefs: refs },
    records: db.records.filter(r => !ids.has(r.id)),
    ...(Array.isArray(db.archives) && { archives: db.archives.filter(a => !archIds.has(a?.id)) }),
    ...(db.tombstones && { tombstones: db.tombstones.filter(t => !expired.has(tombId(t))) }),
  };
}

export function planStorageSlimming(db, chatMessages, {
  nearWindowFloors = 30, tombstoneMaxAgeMs = 14 * 86400_000, nowMs = Date.now(),
  branchId = activeBranchId(db),
} = {}) {
  const refs = db.settings?.prequelRefs ?? [];
  const blocked = blockedReason => ({ eligible: false, blockedReason, reclaimableBytes: 0 });
  if (refs.length >= 3) return blocked("PREQUEL_LIMIT_REACHED");
  if (!validatePrequelRefs(refs)) return blocked("INVALID_PREQUEL_REFS");
  const records = db.records ?? [], tombstones = db.tombstones ?? [];
  const uniqueRecord = uniqueIds(records, r => r.id), uniqueTomb = uniqueIds(tombstones, tombId);
  const eventProtected = eventProtectedRecordIds(db, branchId);
  const covers = archiveIndex(db, branchId), hiddenTotal = new Map();
  for (let i = 0; i < chatMessages.length; i++) {
    const m = chatMessages[i];
    if (m?.is_system && m.extra?.storyJournalHidden === true) hiddenTotal.set(i, 0);
  }
  const byId = new Map();
  const initialCandidates = [];
  for (const r of records) {
    if (!usable(r) || branch(r) !== branchId || !uniqueRecord(r.id)) continue;
    const [start, end] = range(r);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end >= chatMessages.length) continue;
    const guarded = [];
    for (let i = start; i <= end; i++) if (hiddenTotal.has(i)) {
      hiddenTotal.set(i, hiddenTotal.get(i) + 1);
      guarded.push(i);
    }
    byId.set(r.id, { r, start, end, guarded });
    if (end >= chatMessages.length - Math.max(0, nearWindowFloors) ||
        (claimKind(r) !== "fact" && !r.resolution?.status) ||
        eventProtected.has(r.id) ||
        !covers(r).length) continue;
    initialCandidates.push(r.id);
  }
  // Fixed-point convergence: keep whole archives intact AND never leave a plugin-hidden floor uncovered.
  const keptHiddenGuardIds = [];
  const keptHiddenSet = new Set();
  let sealSet = new Set(initialCandidates);
  let sealableArchiveIds = [];
  const maxOuter = records.length + (db.archives?.length ?? 0) + 1;
  for (let outer = 0; outer < maxOuter; outer++) {
    const closed = computeArchiveClosure(db, branchId, sealSet);
    sealSet = closed.sealSet;
    sealableArchiveIds = closed.sealableArchiveIds;
    const remainingHidden = new Map(hiddenTotal);
    const removedThisPass = [];
    for (const r of records) {
      if (!sealSet.has(r.id)) continue;
      const info = byId.get(r.id);
      if (info.guarded.some(i => remainingHidden.get(i) <= 1)) {
        removedThisPass.push(r.id);
        if (!keptHiddenSet.has(r.id)) {
          keptHiddenSet.add(r.id);
          keptHiddenGuardIds.push(r.id);
        }
        continue;
      }
      for (const i of info.guarded) remainingHidden.set(i, remainingHidden.get(i) - 1);
    }
    if (!removedThisPass.length) break;
    for (const id of removedThisPass) sealSet.delete(id);
  }
  let first = Infinity, last = -1;
  const sealableRecordIds = [];
  for (const r of records) {
    if (!sealSet.has(r.id)) continue;
    const info = byId.get(r.id);
    sealableRecordIds.push(r.id);
    first = Math.min(first, info.start);
    last = Math.max(last, info.end);
  }
  const prunableTombstoneIds = [];
  for (const t of tombstones) {
    const at = t.deletedAt ?? t.createdAt ?? t.at ?? t.retiredAt;
    if (branch(t) === branchId && uniqueTomb(tombId(t)) && Number.isFinite(at) && nowMs - at > tombstoneMaxAgeMs)
      prunableTombstoneIds.push(tombId(t));
  }
  const eligible = sealableRecordIds.length > 0 && sealableArchiveIds.length > 0;
  const plan = {
    eligible,
    blockedReason: eligible ? null : "NO_RECORDS",
    sealableRecordIds,
    sealableArchiveIds,
    prunableTombstoneIds,
    keptHiddenGuardIds,
    floorRange: eligible ? [first, last] : null,
    reclaimableBytes: 0,
  };
  if (eligible) {
    const hash = "0".repeat(64);
    const ref = mountRef({ bundleId: "pq-" + hash, contentHash: hash }, "前传卷", db.bookId ?? "", refs.length + 1, true);
    plan.reclaimableBytes = Math.max(0, bytes(db) - bytes(slimDb(db, plan, [...refs, ref])));
  }
  return plan;
}

// The normal prequel index deliberately omits ordinary facts and resolved claims.
// Keep their lossless JSON separately, outside the speaker-visible index.
async function buildSealedBundle(index, subset) {
  const payload = { ...index.payload, sealed: subset };
  const json = stableStringify(payload), contentHash = await digest(json);
  return { payload, contentHash, bundleId: "pq-" + contentHash, byteSize: encoder.encode(json).length };
}

export async function runSealAndSlimTx({ getSnapshot, assertEpoch, commitDb }, plan, {
  buildPrequelBundle = buildIndex, saveBundleToIdb, readBundleFromIdb,
  verifyHash = digest, writeWorldInfoBackup, charBindingKey, title = "前传卷",
} = {}) {
  if (!plan?.eligible || !plan.sealableRecordIds?.length || !plan.sealableArchiveIds?.length) throw Error("INVALID_PLAN");
  assertEpoch();
  const snapshot = await getSnapshot();
  const db = structuredClone(snapshot.db ?? snapshot);
  const refs = db.settings?.prequelRefs ?? [];
  if (!validatePrequelRefs(refs) || refs.length >= 3) throw Error("INVALID_PREQUEL_REFS");
  const ids = new Set(plan.sealableRecordIds);
  const archIds = new Set(plan.sealableArchiveIds);
  const records = db.records.filter(r => ids.has(r.id));
  if (records.length !== ids.size || new Set(records.map(r => r.id)).size !== ids.size) throw Error("STALE_PLAN");
  const branchId = branch(records[0]);
  const related = archiveIndex(db, branchId);
  const eventProtected = eventProtectedRecordIds(db, branchId);
  if (records.some(r => branch(r) !== branchId || !usable(r) || !related(r).length ||
      eventProtected.has(r.id) || (claimKind(r) !== "fact" && !r.resolution?.status))) throw Error("STALE_PLAN");
  const closed = computeArchiveClosure(db, branchId, ids);
  if (closed.sealSet.size !== ids.size ||
      closed.sealableArchiveIds.length !== archIds.size ||
      closed.sealableArchiveIds.some(id => !archIds.has(id))) throw Error("STALE_PLAN");
  const expired = new Set(plan.prunableTombstoneIds);
  const tombs = (db.tombstones ?? []).filter(t => expired.has(tombId(t)));
  if (tombs.length !== expired.size || new Set(tombs.map(tombId)).size !== expired.size ||
      tombs.some(t => branch(t) !== branchId)) throw Error("STALE_PLAN");
  const archives = db.archives.filter(a => archIds.has(a?.id));
  const subset = JSON.parse(JSON.stringify({ records, archives }));
  const index = await buildPrequelBundle(subset, { title });
  const bundle = buildPrequelBundle === buildIndex ? await buildSealedBundle(index, subset) : index;
  const ref = mountRef(bundle, title, charBindingKey ?? db.bookId, refs.length + 1, !!writeWorldInfoBackup);
  const requireSuccess = result => {
    if (result === false || result?.ok === false) throw Error(result?.code ?? "SEAL_FAILED");
  };
  assertEpoch();
  requireSuccess(await saveBundleToIdb(bundle));
  if (writeWorldInfoBackup) {
    assertEpoch();
    requireSuccess(await writeWorldInfoBackup({ bundle, ref, disable: true, constant: false }));
  }
  const read = await readBundleFromIdb(ref.sourceKey);
  if (!read || read.bundleId !== ref.sourceKey || read.contentHash !== ref.contentHash ||
      !read.payload || stableStringify(read.payload) !== stableStringify(bundle.payload)) throw Error("HASH_MISMATCH");
  const verified = await verifyHash(stableStringify(read.payload), ref.contentHash);
  if (verified !== true && verified !== ref.contentHash) throw Error("HASH_MISMATCH");
  assertEpoch();
  const nextRefs = [...refs, ref];
  if (!validatePrequelRefs(nextRefs)) throw Error("INVALID_PREQUEL_REFS");
  const nextDb = slimDb(db, plan, nextRefs);
  requireSuccess(await commitDb(nextDb, { reason: "seal_and_slim" }));
  return { mountRef: ref, nextDb };
}
