const buckets = new WeakMap();
const ids = new WeakMap();
let next = 0;
function ref(x) {
  if (!x || typeof x !== "object") return 0;
  if (!ids.has(x)) ids.set(x, ++next);
  return ids.get(x);
}

function sample(xs) {
  if (!xs) return null;
  const a = Array.isArray(xs) ? xs : Object.entries(xs);
  return [ref(xs), a.length, a[0], a[a.length >> 1], a.at(-1)];
}

export function computeLightweightStamp(db, src) {
  const floor = s => s && [ref(s), s.id, s.hash, s.index, s.system, s.hidden,
    s.owned, s.isTrueSystem, s.manualSummary, s.user, s.ambiguous];
  return JSON.stringify([db.revision, db.bookId, db.activeBranchId, db.branchId,
    sample(db.records), sample(db.archives), sample(db.events), sample(db.errata),
    db.errataSupersededIds, sample(db.allRecallableItems), db.settings?.excludedSourceIds, db.settings?.excluded,
    ref(src), src?.length, floor(src?.[0]), floor(src?.at(-1))]);
}

export function getOrBuildDerived(db, src, build, key = "default") {
  let bucket = buckets.get(db);
  if (!bucket) buckets.set(db, bucket = new Map());
  const old = bucket.get(key);
  if (old && old.stamp === computeLightweightStamp(db, src)) return old.value;
  const value = build(old?.value);
  // Reconciliation may normalize sampled fields.
  bucket.set(key, { stamp: computeLightweightStamp(db, src), value });
  return value;
}

export function invalidateDerivedCache(db) {
  return buckets.delete(db);
}
