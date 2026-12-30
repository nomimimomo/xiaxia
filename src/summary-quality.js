import { activeBranchId, DEFAULT_BRANCH_ID, isTrueSystemMessage } from "./model-core.js";

export const QUALITY_CODE = Object.freeze({
  RATIO_BLOAT: "ratio_bloat",
  REPEAT_DRIFT: "repeat_drift",
  INFO_COLLAPSE: "info_collapse",
  LOW_TRUST_FLAG: "low_trust_flag",
  MISSING_ACTOR: "missing_actor",
});

const K = 8;
const step = (hash, unit) => Math.imul(hash ^ unit, 16777619);

const lanes = Uint32Array.from({ length: 16 }, (_, bits) =>
  (bits & 1) | ((bits & 2) << 7) | ((bits & 4) << 14) | ((bits & 8) << 21));

// One word per bucket: last probe row in the upper 23 bits, and the
// exact presence mask for that row and the preceding eight in the low bits.
// A probe can refresh the timestamp without inventing a match. A zero mask
// with a recent timestamp is a tombstone, not the end of a collision chain.
const SHIFT = K + 1;
const STRIDE = 1 << SHIFT;
const PRESENCE = STRIDE - 1;
const REBASE = 1 << 22;
class SimilarityWindow {
  constructor(capacity) {
    this.lengths = new Uint32Array(K);
    this.common = new Uint32Array(K);
    this.hashes = new Int32Array(capacity);
    this.state = new Uint32Array(capacity);
    this.mask = capacity - 1;
    this.previousText = "";
    this.previousGrams = new Int32Array(Math.ceil(capacity / (2 * (K + 1))));
    this.previousSize = 0;
  }

  // Rebuild only on growth or timestamp rollover. At rollover the new
  // row number is K+1, so all eight preceding distances remain representable.
  rebuild(capacity, oldRow, row) {
    const next = new SimilarityWindow(capacity);
    const { mask, hashes, state } = next;
    for (let i = 0; i < this.state.length; i++) {
      const word = this.state[i];
      const gap = oldRow - (word >>> SHIFT);
      if (gap > K) continue;
      const bits = (word << gap) & PRESENCE;
      if (!bits) continue;
      const hash = this.hashes[i];
      let p = (hash ^ (hash >>> 16)) & mask;
      while (state[p]) p = (p + 1) & mask;
      hashes[p] = hash;
      state[p] = row * STRIDE + bits;
    }
    next.lengths.set(this.lengths);
    Object.assign(this, next);
  }

  displaced(hash, row, cutoff, p) {
    const { hashes, state, mask } = this;
    let free = -1;
    while (state[p] >= cutoff) {
      const word = state[p];
      const bits = (word << (row - (word >>> SHIFT))) & PRESENCE;
      if (!bits) {
        if (free < 0) free = p;
      } else if (hashes[p] === hash) {
        if (free < 0) return p;
        // Move the match forward. Preserve the old probe chain.
        state[free] = word;
        hashes[free] = hash;
        state[p] = word & ~PRESENCE;
        return free;
      } else if (free < 0) state[p] = row * STRIDE + bits;
      p = (p + 1) & mask;
    }
    if (free < 0) return p;
    state[free] = 0;
    return free;
  }

  // Four independent byte counters per word. Flush every 255 distinct
  // grams to prevent carry, including for arbitrarily long summaries.
  flush(lo, hi) {
    const common = this.common;
    for (let k = 0; k < 4; k++) {
      common[k] += (lo >>> (8 * k)) & 255;
      common[k + 4] += (hi >>> (8 * k)) & 255;
    }
  }

  // Store the bigram and its extended trigram together. The second pass
  // compacts this same buffer in place, keeping only distinct hashes.
  buildGrams(text) {
    if (text === this.previousText) return this.previousSize;
    const grams = this.previousGrams;
    let a = text.charCodeAt(0), b = text.charCodeAt(1), n = 0;
    for (let i = 2; i < text.length; i++) {
      const c = text.charCodeAt(i);
      const pair = step(step(2166136261, a), b);
      grams[n++] = pair;
      grams[n++] = step(pair, c);
      a = b;
      b = c;
    }
    grams[n++] = step(step(2166136261, a), b);
    return n;
  }

  compare(text, index) {
    const row = index % REBASE + K + 1;
    // A sparse table keeps unpredictable probes rare for high-entropy text.
    const need = text.length * 4 * (K + 1);
    const target = Math.max(need, Math.min(131072, text.length * 192));
    const capacity = target > this.state.length ? 2 ** Math.ceil(Math.log2(target)) : this.state.length;
    if (index && row === K + 1) this.rebuild(capacity, row + REBASE, row);
    else if (capacity > this.state.length) this.rebuild(capacity, row, row);
    if (text.length < 10) {
      this.previousText = "";
      this.lengths[index % K] = 0;
      return 0;
    }
    const stamp = row * STRIDE, cutoff = stamp - K * STRIDE;
    const { hashes, state, mask, previousGrams, lengths, common } = this;
    common.fill(0);
    let size = 0, lo = 0, hi = 0, batch = 0;
    const limit = this.buildGrams(text);
    for (let j = 0; j < limit; j++) {
      const hash = previousGrams[j];
      let p = (hash ^ (hash >>> 16)) & mask;
      let word = state[p];
      if (word >= cutoff && (hashes[p] !== hash || !(word & PRESENCE))) {
        p = this.displaced(hash, row, cutoff, p);
        word = state[p];
      }
      let bits = 0;
      if (word >= cutoff) {
        bits = (word << (row - (word >>> SHIFT))) & PRESENCE;
        if (bits & 1) continue;
        const matches = bits >>> 1;
        lo += lanes[matches & 15];
        hi += lanes[matches >>> 4];
        if (++batch === 255) {
          this.flush(lo, hi);
          batch = lo = hi = 0;
        }
      }
      hashes[p] = hash;
      state[p] = stamp + bits + 1;
      previousGrams[size++] = hash;
    }
    this.flush(lo, hi);
    this.previousText = text;
    this.previousSize = size;
    let max = 0;
    for (let k = 0; k < K; k++) {
      const count = common[k];
      if (count) max = Math.max(max, count / (size + lengths[(index + K - 1 - k) % K] - count));
    }
    lengths[index % K] = size;
    return max;
  }
}

const marker = /^(?:placeholder[_-]?(?:cleaned|removed|stripped)|low[_-]?(?:confidence|trust)|(?:unfulfilled[_-]?)?plan[_-]?downgraded|unfulfilled[_-]?plan)$/i;
function lowTrust(r) {
  if (!r) return false;
  if (r.placeholderCleaned || r.lowConfidence || r.lowTrust || r.planDowngraded ||
      r.unfulfilledPlan || r.downgradedPlan || r.needsReview || r.confidence === "low") return true;
  const flags = r.flags ?? r.qualityFlags ?? r.warnings;
  if (!flags) return false;
  if (typeof flags === "string") return marker.test(flags);
  return Array.isArray(flags) ? flags.some(f => marker.test(f)) :
    Object.keys(flags).some(k => flags[k] && marker.test(k));
}

function missingActor(r, source, text) {
  const name = typeof source.name === "string" && source.name.trim();
  if (!name || text.includes(name) || /^(?:\[?system\]?|系统|旁白|narrator)$/i.test(name) ||
      (source.isTrueSystem ?? (source.is_system || source.system || isTrueSystemMessage(source)))) return false;
  return !contains(r.participants, name) && !contains(r.people, name) &&
    !contains(r.structured?.people, name) && !contains(r.epistemic?.participants, name);
}

function contains(list, name) {
  return Array.isArray(list) ? list.includes(name) : list === name;
}

export function auditSummaryQuality(db, src = [], options = {}) {
  const branch = activeBranchId(db);
  // The normal sources array is dense. Build an index only for sparse or
  // branch-tagged input, preserving last-match semantics for duplicates.
  let byFloor;
  for (let i = 0; i < src.length; i++) {
    if (src[i]?.index === i && !src[i].branchId) continue;
    byFloor = new Map();
    for (const s of src) if (s && (!s.branchId || s.branchId === branch)) byFloor.set(s.index, s);
    break;
  }
  const window = new SimilarityWindow(8192);
  const items = [], flaggedIds = [];
  const countsByCode = Object.fromEntries(Object.values(QUALITY_CODE).map(code => [code, 0]));
  let total = 0;
  for (const r of db?.records ?? []) {
    if (!r || r.valid === false || r.retired || (r.branchId ?? DEFAULT_BRANCH_ID) !== branch) continue;
    const index = r.index ?? r.floorRange?.[1];
    const floor = Number.isSafeInteger(index) && index >= 0 ? index : null;
    const source = floor === null ? null : (byFloor ? byFloor.get(floor) : src[floor]) ?? options.chat?.[floor];
    const raw = source?.raw ?? source?.mes;
    const rawLen = typeof raw === "string" ? raw.length : null;
    const text = String(r.text ?? r.summary ?? "").trim();
    const sumLen = text.length, maxSim = window.compare(text, total++);
    const bloat = rawLen >= 120 && sumLen > rawLen * 0.9;
    const collapse = rawLen >= 300 && sumLen < 12;
    const drift = maxSim >= 0.72;
    const flagged = lowTrust(r) || (r.epistemic && lowTrust(r.epistemic)) ||
      (r.structured && lowTrust(r.structured)) || (r.quality && lowTrust(r.quality));
    const missing = rawLen !== null && missingActor(r, source, text);
    if (!(bloat || drift || collapse || flagged || missing)) continue;
    const codes = [];
    if (bloat) codes.push(QUALITY_CODE.RATIO_BLOAT);
    if (drift) codes.push(QUALITY_CODE.REPEAT_DRIFT);
    if (collapse) codes.push(QUALITY_CODE.INFO_COLLAPSE);
    if (flagged) codes.push(QUALITY_CODE.LOW_TRUST_FLAG);
    if (missing) codes.push(QUALITY_CODE.MISSING_ACTOR);
    for (const code of codes) countsByCode[code]++;
    const id = typeof r.id === "string" || Number.isSafeInteger(r.id) ? r.id : null;
    flaggedIds.push(id);
    items.push({ id, floor, codes, sumLen, rawLen, maxSim });
  }
  const flaggedCount = items.length;
  const score = total ? Math.round(100 * (total - flaggedCount) / total) : 100;
  return { total, score, flaggedCount, flaggedIds, countsByCode, items };
}
