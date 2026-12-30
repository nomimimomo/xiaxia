import { canSpeakerKnowWithSources, cleanPlaceholder, isIsoDate } from "./epistemic.js";
import { claimKind } from "./prequel.js";
import { blockedArchive } from "./epistemic-partition.js";
import { scopedAccessAllowed } from "./prequel-bundle.js";
import { segmentMixedTokens } from "./cjk-segment.js";
import { hasSecrets, evaluateSecretAccess, isItemBlockedBySecrets } from "./secrets.js";

const words = input => [...new Set((Array.isArray(input) ? input : [input])
  .flatMap(s => String(s ?? "").toLowerCase().split(/\s+/)).filter(Boolean))];

export function tokenizeForSearch(input, options = {}) {
  const segmented = segmentMixedTokens(input, options);
  if (options?.hybrid === true || options?.includeWordTokens === true || options?.protectedTerms) {
    return segmented.allTokens;
  }
  return segmented.bigramTokens;
}

// Half-open UTF-16 offsets in the original text, including after emoji.
export function computeHighlightRanges(text, query) {
  const ranges = [];
  for (const word of words(query)) {
    const literal = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    for (const m of String(text ?? "").matchAll(new RegExp(literal, "giu")))
      ranges.push([m.index, m.index + m[0].length]);
  }
  const merged = [];
  for (const pair of ranges.sort((a,b) => a[0]-b[0])) {
    const last = merged.at(-1);
    if (last && last[1] > pair[0]) last[1] = Math.max(last[1], pair[1]);
    else merged.push(pair);
  }
  return merged;
}

function month(date) {
  const s = String(date ?? "");
  if (/^[1-9]\d{3}(0[1-9]|1[0-2])$/.test(s)) return Number(s);
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(s) && !isIsoDate(s)) return 0;
  return Number(s.slice(0,4) + s.slice(5,7));
}

function collectProtectedTerms(db) {
  const raw = Array.isArray(db?.entityRegistry)
    ? db.entityRegistry
    : Array.isArray(db?.entityRegistry?.items)
      ? db.entityRegistry.items
      : [];
  if (!raw.length) return [];
  const terms = new Set();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    for (const field of [item.canonicalName, item.name, item.title, item.label]) {
      const cleaned = cleanPlaceholder(field);
      if (cleaned) terms.add(cleaned);
    }
    if (Array.isArray(item.aliases)) {
      for (const alias of item.aliases) {
        const cleaned = cleanPlaceholder(alias);
        if (cleaned) terms.add(cleaned);
      }
    }
  }
  return [...terms];
}

// Short ASCII shingles retain substring semantics without scanning the vocabulary.
function indexTokens(text, options) {
  const lower = String(text ?? "").toLowerCase();
  const keys = new Set();
  const { allTokens } = segmentMixedTokens(lower, options);
  for (const token of allTokens) {
    if (!/^[a-z0-9]+$/.test(token)) keys.add(token);
    else for (let i = 0; i < token.length; i++)
      for (let n = 1; n <= 3 && i+n <= token.length; n++) keys.add(token.slice(i,i+n));
  }
  for (const pair of lower.match(/\p{Script=Han}[a-z0-9]/gu) ?? []) keys.add(pair);
  return keys;
}

export function buildReadingSearchIndex(db, sort = rows => rows) {
  const records = (db.records ?? db.entries ?? []).filter(r => r.valid !== false && !r.retired);
  const recordsById = new Map(records.map(r => [r.id,r]));
  const protectedTerms = collectProtectedTerms(db);
  const segOpts = protectedTerms.length ? { protectedTerms } : undefined;
  const floors = new Map();
  for (const r of records) {
    const floor = r.index ?? r.floor;
    if (!Number.isInteger(floor)) continue;
    if (!floors.has(floor)) floors.set(floor, []);
    floors.get(floor).push(r);
  }
  const events = new Map();
  for (const e of db.events ?? []) if (e.valid) {
    for (const ref of e.sources ?? []) {
      const id = ref.id ?? ref;
      if (!events.has(id)) events.set(id, []);
      events.get(id).push({ item:e, text:[e.title,e.text,e.keywords].join(" ").toLowerCase() });
    }
  }
  const rows = sort([...records, ...(db.archives ?? []).filter(a => a.valid !== false && !blockedArchive(a))].map((r,i) => {
    const archive = i >= records.length;
    const date = archive ? r.period : r.date?.conflict || r.date?.anchorInvalid ? "" :
      r.date?.value ?? r.occurredDate ?? r.epistemic?.occurredDate ?? (typeof r.date === "string" ? r.date : "");
    return {kind:archive ? "archive" : "record", value:r, index:archive ? -1 : r.index, date:date ?? ""};
  }));
  const postings = new Map(), texts = [];
  const ymCodes = new Int32Array(rows.length), kindBits = new Uint8Array(rows.length);
  rows.forEach(({value:r,date},i) => {
    ymCodes[i] = month(date);
    kindBits[i] = claimKind(r) === "fact" ? 1 : 2;
    const s = r.structured;
    texts[i] = [r.text,date,s?.time,s?.location,s?.people,r.participants,r.epistemic?.participants,
      r.items,r.epistemic?.items,r.location].flat().filter(Boolean).join(" ").toLowerCase();
    const linked = events.get(r.id)?.map(e => e.text) ?? [];
    for (const token of indexTokens([texts[i], ...linked].join(" "), segOpts)) {
      if (!postings.has(token)) postings.set(token, []);
      postings.get(token).push(i);
    }
  });
  for (const [token,list] of postings) postings.set(token,Int32Array.from(list));
  return {rows,recordsById,floors,events,postings,texts,ymCodes,kindBits,protectedTerms,permissions:new Map(),intersections:new Map(),dbRef:db};
}

function candidates(index, terms) {
  const lists = [];
  const joined = terms.join(" ");
  const segOpts = index.protectedTerms?.length ? { protectedTerms: index.protectedTerms } : undefined;
  const segmented = segmentMixedTokens(joined, segOpts);
  const seenTokens = new Set();
  for (const token of segmented.bigramTokens) {
    const lookup = /^[a-z0-9]+$/.test(token) ? token.slice(0, 3) : token;
    if (seenTokens.has(lookup)) continue;
    seenTokens.add(lookup);
    const list = index.postings.get(lookup);
    if (!list) return new Int32Array();
    lists.push(list);
  }
  for (const token of segmented.wordTokens) {
    if (seenTokens.has(token)) continue;
    // Exact whole-term match for protected multi-char/punctuation terms.
    if (token.length >= 2 && !/^[a-z0-9]+$/.test(token)) {
      const list = index.postings.get(token);
      if (list) { seenTokens.add(token); lists.push(list); }
      continue;
    }
    // Single-char CJK word tokens accelerate hits when present without breaking substring recall.
    if (token.length === 1 && !/^[a-z0-9]$/.test(token)) {
      const list = index.postings.get(token);
      if (list) { seenTokens.add(token); lists.push(list); }
    }
  }
  for (const pair of joined.match(/\p{Script=Han}[a-z0-9]/gu) ?? []) {
    if (seenTokens.has(pair)) continue;
    seenTokens.add(pair);
    const list = index.postings.get(pair);
    if (!list) return new Int32Array();
    lists.push(list);
  }
  if (!lists.length) return null;
  const cache = index.intersections;
  const key = JSON.stringify(terms);
  if (cache.has(key)) return cache.get(key);
  lists.sort((a,b) => a.length-b.length);
  let result = lists[0];
  if (lists.length > 1) result = result.slice();
  for (let k = 1; k < lists.length && result.length; k++) {
    const other = lists[k];
    let n = 0, j = 0;
    for (let p = 0; p < result.length; p++) {
      const id = result[p];
      while (j < other.length && other[j] < id) j++;
      if (other[j] === id) result[n++] = id;
    }
    result = result.subarray(0,n);
  }
  // Event text needs a live source ACL check. For plain text only, store
  // exact term matches alongside this immutable postings intersection.
  if (!index.events.size)
    result = result.filter(i => terms.every(term => index.texts[i].includes(term)));
  if (cache.size >= 32) cache.delete(cache.keys().next().value);
  cache.set(key,result);
  return result;
}

const validSpeaker = (v) => {
  const s = cleanPlaceholder(v);
  return !s || s === "0" ? null : s;
};

export function searchMemoriesFast(index, opts = {}, ctx = {}) {
  const terms = words(opts.keywords ?? opts.query);
  const group = ctx.isGroupChat || ctx.isGroup || ctx.failClosedOnMissingSpeaker || (ctx.groupId != null && ctx.groupId !== "");
  const speaker = validSpeaker(ctx.activeSpeakerId ?? ctx.activeSpeaker ?? ctx.speakerId ?? ctx.speaker);
  const filter = opts.speakerFilter === "all" ? null : validSpeaker(opts.speakerFilter);
  const items = [];
  if (group && !speaker) return {total:0,items};
  const policy = {failClosedOnMissingSpeaker:true};
  // Bounded per-perspective memo, discarded with the revision's index.
  function perspective(id) {
    if (!index.permissions.has(id)) {
      if (index.permissions.size >= 4) index.permissions.delete(index.permissions.keys().next().value);
      index.permissions.set(id,new WeakMap());
    }
    const memo = index.permissions.get(id);
    return item => {
      // Only cache an isolated, single-name ACL. Compare the live scalar on
      // every hit. Linked records and compound scopes must recheck all sources.
      const single = !item.epistemic && !item.sources && !item.sourceFloors &&
        !item.scopeKey && !item.scopeKind && !item.restricted && !item.dirty &&
        !item.participants && Object.hasOwn(item, "knownBy") &&
        Array.isArray(item.knownBy) && item.knownBy.length === 1 &&
        typeof item.knownBy[0] === "string";
      if (single && memo.get(item) === item.knownBy[0]) return true;
      // A downgrade may arrive before the revision's index is replaced.
      if (!scopedAccessAllowed(item,id)) return false;
      if (item.sources?.length) {
        for (const ref of item.sources)
          if (!scopedAccessAllowed(index.recordsById.get(ref?.id ?? ref),id)) return false;
      } else for (const floor of item.sourceFloors ?? []) {
        const sources = index.floors.get(floor);
        if (!sources?.length || !sources.every(r => scopedAccessAllowed(r,id))) return false;
      }
      const ok = canSpeakerKnowWithSources(item,id,index.recordsById,policy);
      if (ok && single) memo.set(item,item.knownBy[0]);
      return ok;
    };
  }
  const allowed = perspective(speaker || filter);
  const narrower = filter && speaker && filter !== speaker && perspective(filter);
  const secDb = ctx.db ?? index.dbRef;
  const secretsActive = secDb ? hasSecrets(secDb) : false;
  let secEval = null;
  let secNarrowEval = null;
  if (secretsActive) {
    const secBase = {
      atFloor: Number.isFinite(ctx.atFloor) ? ctx.atFloor : Infinity,
      branchId: ctx.branchId,
      channel: "retrieval",
      isGroupChat: Boolean(group),
      groupId: ctx.groupId ?? null,
      disabledMembers: ctx.disabledMembers ?? [],
    };
    secEval = evaluateSecretAccess(secDb, { ...secBase, viewerEntityId: speaker || filter });
    if (filter && speaker && filter !== speaker) {
      secNarrowEval = evaluateSecretAccess(secDb, { ...secBase, viewerEntityId: filter });
    }
  }
  const visible = item => {
    if (!allowed(item) || (narrower && !narrower(item))) return false;
    if (secretsActive && (isItemBlockedBySecrets(item, secDb, secEval) ||
        (secNarrowEval && isItemBlockedBySecrets(item, secDb, secNarrowEval)))) return false;
    return true;
  };
  const from = month(opts.fromYm), to = month(opts.toYm);
  const bit = {fact:1,pending:2}[opts.factFilter];
  const ids = candidates(index,terms);
  const count = ids?.length ?? index.rows.length;
  const offset = Math.max(0,opts.offset ?? 0), limit = opts.limit ?? opts.pageSize ?? 50;
  let total = 0, blockedHits = 0;
  for (let k = 0; k < count; k++) {
    const pos = opts.direction === "asc" ? k : count-1-k;
    const i = ids ? ids[pos] : pos;
    const ym = index.ymCodes[i];
    if ((bit && bit !== index.kindBits[i]) || (from && ym < from) || (to && (!ym || ym > to))) continue;
    const row = index.rows[i];
    if (row.value.valid === false || row.value.retired) continue;
    if ((!ids || index.events.size) && !terms.every(term => index.texts[i].includes(term) ||
        index.events.get(row.value.id)?.some(e => e.text.includes(term) && visible(e.item)))) continue;
    if (!visible(row.value)) { blockedHits++; continue; }
    if (total++ >= offset && items.length < limit)
      items.push({...row,matchRanges:computeHighlightRanges(row.value.text,terms)});
  }
  return blockedHits ? {total,items,blockedHits} : {total,items};
}
