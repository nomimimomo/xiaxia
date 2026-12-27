import { cleanPlaceholder, normalizeText, canSpeakerKnowWithSources } from "./epistemic.js";

function identity(value) {
  if (typeof value !== "string" && typeof value !== "number") return "";
  const name = normalizeText(cleanPlaceholder(value));
  return name === "0" ? "" : name;
}

export function normalizeKnownBy(raw) {
  return Array.isArray(raw) ? [...new Set(raw.map(identity).filter(Boolean))].sort() : [];
}

export function buildScopeKey(kind, names) {
  return kind === "public" ? "public" : "restricted:" + names.map(encodeURIComponent).join(",");
}

// Legacy unmarked floors are unrestricted. Explicit empty ACLs are never public.
export function floorScope(record) {
  const ep = record?.epistemic;
  const raw = ep && Object.hasOwn(ep, "knownBy") ? ep.knownBy : record?.knownBy;
  if (raw === undefined && !ep?.restricted && !record?.restricted && record?.scopeKind !== "restricted")
    return { scopeKind: "public", knownBy: [], scopeKey: "public" };
  const knownBy = normalizeKnownBy(raw);
  return { scopeKind: "restricted", knownBy, scopeKey: buildScopeKey("restricted", knownBy) };
}

export function partitionSourcesByEpistemic(records, { isGroup, minRestrictedCount = 2, maxRestrictedBuckets = 4 } = {}) {
  const main = { ...floorScope({}), records: [] };
  if (!isGroup) return { buckets: [{ ...main, records: [...records] }], deferredUnmerged: [] };
  const groups = new Map(), deferredUnmerged = [];
  for (const record of records) {
    const scope = floorScope(record);
    if (scope.scopeKind === "public") main.records.push(record);
    else if (!scope.knownBy.length) deferredUnmerged.push(record);
    else {
      if (!groups.has(scope.scopeKey)) groups.set(scope.scopeKey, { ...scope, records: [] });
      groups.get(scope.scopeKey).records.push(record);
    }
  }
  const important = b => b.records.some(r => r.pinned || r.protected || r.important || r.milestone || r.importance >= 3);
  const buckets = main.records.length ? [main] : [];
  let count = 0;
  for (const bucket of [...groups.values()].sort((a,b) => Number(important(b)) - Number(important(a)))) {
    if (count < maxRestrictedBuckets && (important(bucket) || bucket.records.length >= minRestrictedCount)) {
      buckets.push(bucket);
      count++;
    } else deferredUnmerged.push(...bucket.records);
  }
  return { buckets, deferredUnmerged };
}

export function blockedArchive(a) {
  return a?.dirty && a.dirtyReason === "epistemic_downgrade";
}

export function visibleFloor(record, speaker) {
  const who = identity(speaker);
  if (!who || !record || record.valid === false || record.displayOnly) return false;
  const scope = floorScope(record);
  return scope.scopeKind === "public" || scope.knownBy.includes(who);
}

export function filterConsolidatedForSpeaker(list, { speaker, isGroup, recordsById } = {}) {
  if (isGroup && !identity(speaker)) return [];
  return list.filter(a => {
    if (!a || a.valid === false || a.displayOnly || blockedArchive(a)) return false;
    if (isGroup) {
      if (!a.sources?.length && !a.sourceFloors?.length) return false;
      if (a.scopeKind === "restricted" && !normalizeKnownBy(a.knownBy).includes(identity(speaker))) return false;
      for (const ref of a.sources ?? []) {
        const rec = recordsById?.get(ref?.id ?? ref);
        if (!visibleFloor(rec, speaker)) return false;
        if (a.scopeKind === "public" && floorScope(rec).scopeKind !== "public") return false;
      }
      if (!a.sources?.length) {
        for (const floor of a.sourceFloors) {
          const matches = [...(recordsById?.values() ?? [])].filter(r => (r.index ?? r.floor) === floor);
          if (!matches.length || !matches.every(r => visibleFloor(r, speaker))) return false;
        }
      }
    }
    return canSpeakerKnowWithSources(a, speaker, recordsById, { failClosedOnMissingSpeaker: !!isGroup });
  });
}

export function propagateFloorCorrectionToBuckets(archives, { floorId, recordId, oldScopeKey, newScopeKey, patchText, now } = {}) {
  return archives.map(a => {
    if (!a || a.valid === false) return a;
    const match = ref => (ref?.id ?? ref) === recordId;
    if (recordId && a.sources?.length ? !a.sources.some(match) : !a.sourceFloors?.includes(floorId)) return a;
    const next = { ...a, dirty: true };
    if (recordId) next.dirtyRecordIds = [...new Set([...(a.dirtyRecordIds ?? []), recordId])];
    if (Number.isInteger(floorId) && floorId >= 0) next.dirtyFloors = [...new Set([...(a.dirtyFloors ?? []), floorId])];
    const before = oldScopeKey ?? a.scopeKey;
    const local = key => key?.replace(/^(month|year):[^:]+:/, "");
    if (newScopeKey && local(newScopeKey) !== "public" && local(before) !== local(newScopeKey)) {
      next.dirtyReason = "epistemic_downgrade";
      if (recordId && a.sources) next.sources = a.sources.filter(ref => !match(ref));
      if (a.sourceFloors) next.sourceFloors = a.sourceFloors.filter(f => f !== floorId);
    }
    if (next.dirtyReason === "epistemic_downgrade" && patchText !== undefined && (a.manual || a.protected || a.manualLock))
      next.errata = [...(a.errata ?? []), { floorId, recordId, patchText, now }];
    return next;
  });
}
