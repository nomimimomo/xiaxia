const buckets = new WeakMap();
const epochs = new WeakMap();

export function getDerivedCacheEpoch(db) {
  return epochs.get(db) ?? 0;
}

export function bumpDerivedCacheEpoch(db, reason) {
  // The reason belongs to the caller. Never retain host event payloads.
  const epoch = getDerivedCacheEpoch(db) + 1;
  epochs.set(db, epoch);
  return epoch;
}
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

function floor(s) {
  return s && [s.id, s.hash, s.index, s.system, s.hidden, s.owned, s.isTrueSystem,
    s.manualSummary, s.user, s.ambiguous, s.swipe_id, s.mesLength]
    .map(v => v !== null && typeof v === "object" ? ref(v) : v);
}

export function computeTailProbe(src, windowSize = 16) {
  const end = src?.length ?? 0, rows = [];
  const size = Math.min(16, Math.max(0, Math.trunc(windowSize)));
  for (let i = Math.max(0, end - size); i < end; i++) rows.push(floor(src[i]));
  return JSON.stringify(rows);
}

export function computeLightweightStamp(db, src) {
  const len = src?.length ?? 0;
  const mid = len > 2
    ? [floor(src[len >> 2]), floor(src[len >> 1]), floor(src[(len * 3) >> 2])]
    : null;
  return JSON.stringify([db.revision, db.bookId, db.activeBranchId, db.branchId,
    sample(db.records), sample(db.archives), sample(db.events), sample(db.errata),
    db.errataSupersededIds, sample(db.allRecallableItems), db.settings?.excludedSourceIds, db.settings?.excluded,
    getDerivedCacheEpoch(db), ref(src), len, ref(src?.[0]), floor(src?.[0]), mid,
    ref(src?.at(-1)), computeTailProbe(src)]);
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
