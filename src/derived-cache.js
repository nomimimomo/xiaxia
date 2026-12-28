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

// Heuristic band for scheduling probes only. Host tokenizers are arbitrary.
export function estimateFastTokenBounds(text) {
  let ascii = 0, wide = 0, bytes = 0;
  for (const ch of String(text ?? "")) {
    const cp = ch.codePointAt(0);
    if (cp < 128) ascii++;
    else {
      wide++;
      bytes += cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    }
  }
  return { minTok: Math.ceil(ascii / 8 + wide / 4),
    maxTok: ascii + bytes, estTok: Math.ceil(ascii / 4 + wide) };
}

export function lruValue(map, key, build, limit = 8) {
  const value = map.has(key) ? map.get(key) : build();
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value);
  return value;
}

// A sampled stamp cannot detect an in-place swipe in the middle of a chat.
// Keep exact identity/version snapshots, without cloning any message bodies.
export function sourceGuard(src) {
  const refs = src.slice(), ids = src.map(s => s.id), hashes = src.map(s => s.hash);
  const indices = src.map(s => s.index), raw = src.map(s => s.raw);
  const flags = s => +!!s.ambiguous | (!!s.user << 1) | (!!s.isTrueSystem << 2) |
    (!!s.manualSummary << 3) | (!!s.system << 4) | (!!s.is_user << 5);
  const kinds = src.map(flags);
  return () => {
    if (refs.length !== src.length) return false;
    for (let i = 0; i < src.length; i++) {
      const s = src[i];
      if (refs[i] !== s || ids[i] !== s.id || hashes[i] !== s.hash ||
          indices[i] !== s.index || raw[i] !== s.raw || kinds[i] !== flags(s)) return false;
    }
    return true;
  };
}
