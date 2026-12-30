// 0-API floor bi-temporal state ledger & 4-state cognitive core.
// Enforces Graphiti #2012 guard (non-facts never enter valid-time spans),
// non-destructive supersession, group-chat fail-closed visibility, and redacted conflict diagnostics.

import { canSpeakerKnowWithSources, cleanPlaceholder, normalizeText } from "./epistemic.js";
import { claimKind } from "./prequel.js";

export const COGNITIVE_STATE = Object.freeze({
  KNOWN: "known",
  HEARD: "heard",
  UNAWARE: "unaware",
  UNVERIFIED: "unverified",
});

const KNOWN_EVIDENCE_KINDS = new Set([
  "known", "direct", "witness", "witnessed", "experience", "experienced", "confirmed",
]);
const HEARD_EVIDENCE_KINDS = new Set([
  "heard", "secondhand", "rumor", "told", "relayed",
]);
const UNAWARE_EVIDENCE_KINDS = new Set([
  "unaware", "excluded",
]);
const UNKNOWN_TOKEN_RE = /unknown/i;

function cleanLabel(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const s = typeof value === "number" ? (Number.isFinite(value) ? String(value) : "") : value;
  const cleaned = cleanPlaceholder(s);
  if (!cleaned || UNKNOWN_TOKEN_RE.test(cleaned.normalize("NFKC"))) return null;
  return cleaned;
}

function cleanSpeaker(value) {
  const s = cleanLabel(value);
  return !s || s === "0" ? null : s;
}

function cleanSpeakerList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const speaker = cleanSpeaker(item);
    if (!speaker) continue;
    const norm = normalizeText(speaker);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(speaker);
  }
  return out;
}

function cleanValue(value) {
  if (Array.isArray(value)) {
    const items = [...new Set(value.map(cleanLabel).filter(Boolean))].sort();
    return items.length ? items : null;
  }
  return cleanLabel(value);
}

function valuesEqual(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }
  return false;
}

function floorOf(record) {
  const raw = record?.floorEnd ?? record?.index ?? record?.floor ?? record?.floorStart ?? record?.recordedAtFloor;
  return Number.isInteger(raw) && raw >= 0 ? raw : null;
}

function resolveAccess(change, record) {
  if (change && Object.hasOwn(change, "knownBy")) {
    if (!Array.isArray(change.knownBy) || change.knownBy.length === 0) {
      return { visibility: "restricted", knownBy: [] };
    }
    const list = cleanSpeakerList(change.knownBy);
    return { visibility: change.visibility === "public" && list.length === 0 ? "public" : "restricted", knownBy: list };
  }
  if (change?.visibility === "public") return { visibility: "public", knownBy: [] };
  if (change?.visibility === "restricted") return { visibility: "restricted", knownBy: [] };

  const ep = record?.epistemic && typeof record.epistemic === "object" ? record.epistemic : null;
  const nestedHas = Boolean(ep && Object.hasOwn(ep, "knownBy"));
  const directHas = Boolean(record && Object.hasOwn(record, "knownBy"));
  const nestedVal = nestedHas ? ep.knownBy : undefined;
  const directVal = directHas ? record.knownBy : undefined;

  if (nestedHas && (!Array.isArray(nestedVal) || nestedVal.length === 0)) {
    return { visibility: "restricted", knownBy: [] };
  }
  if (directHas && (!Array.isArray(directVal) || directVal.length === 0)) {
    return { visibility: "restricted", knownBy: [] };
  }
  if (nestedHas || directHas) {
    const nested = nestedHas ? cleanSpeakerList(nestedVal) : null;
    const direct = directHas ? cleanSpeakerList(directVal) : null;
    let combined;
    if (nested && direct) {
      const outer = new Set(direct.map(normalizeText));
      combined = nested.filter(n => outer.has(normalizeText(n)));
    } else {
      combined = nested ?? direct ?? [];
    }
    return { visibility: "restricted", knownBy: combined };
  }
  if (record?.restricted || ep?.restricted) {
    return { visibility: "restricted", knownBy: [] };
  }
  return { visibility: "public", knownBy: [] };
}

function recordEntities(record) {
  const ep = record?.epistemic && typeof record.epistemic === "object" ? record.epistemic : null;
  const raw = [
    record?.entityId,
    ...(Array.isArray(ep?.participants) ? ep.participants : []),
    ...(Array.isArray(record?.participants) ? record.participants : []),
  ];
  const out = cleanSpeakerList(raw);
  if (out.length) return out;
  const fallback = cleanSpeaker(record?.actor ?? record?.speaker ?? record?.name);
  return fallback ? [fallback] : [];
}

function extractCandidates(record, defaultBranch) {
  const ep = record?.epistemic && typeof record.epistemic === "object" ? record.epistemic : null;
  const out = [];
  if (Array.isArray(record?.stateChanges) && record.stateChanges.length > 0) {
    for (const ch of record.stateChanges) {
      if (!ch || typeof ch !== "object") continue;
      const entityId = cleanLabel(ch.entityId);
      const predicate = cleanLabel(ch.predicate);
      const value = cleanValue(ch.value);
      if (!entityId || !predicate || value === null) continue;
      const branchId = cleanLabel(ch.branchId) ?? cleanLabel(record?.branchId) ?? defaultBranch;
      out.push({
        explicitId: cleanLabel(ch.id),
        entityId,
        predicate,
        value,
        branchId,
        supersedesId: cleanLabel(ch.supersedesId),
        access: resolveAccess(ch, record),
      });
    }
  }
  const loc = cleanLabel(record?.location ?? record?.structured?.location ?? ep?.location);
  const rawItems = record?.items ?? ep?.items;
  const itemList = Array.isArray(rawItems)
    ? [...new Set(rawItems.map(cleanLabel).filter(Boolean))].sort()
    : [];
  if (loc || itemList.length) {
    const entities = recordEntities(record);
    const branchId = cleanLabel(record?.branchId) ?? defaultBranch;
    const access = resolveAccess(null, record);
    for (const entityId of entities) {
      if (loc) {
        out.push({
          explicitId: null,
          entityId,
          predicate: "location",
          value: loc,
          branchId,
          supersedesId: null,
          access,
        });
      }
      if (itemList.length) {
        out.push({
          explicitId: null,
          entityId,
          predicate: "items",
          value: itemList,
          branchId,
          supersedesId: null,
          access,
        });
      }
    }
  }
  return out;
}

export function buildBiTemporalLedger(records = [], options = {}) {
  const defaultBranch = cleanLabel(options?.branchId) ?? "main";
  const list = Array.isArray(records) ? records : [];
  const entries = [];
  const planned = [];
  const conflicts = [];
  const pendingFactChanges = [];

  for (let i = 0; i < list.length; i++) {
    const r = list[i];
    if (!r || typeof r !== "object") continue;
    const sourceId = cleanLabel(r.id) ?? `rec:${i}`;
    const sourceRevision = Number.isInteger(r.revision) ? r.revision : null;
    const kind = claimKind(r);
    const isInactive = r.valid === false || Boolean(r.retired);
    const floor = floorOf(r);
    const candidates = extractCandidates(r, defaultBranch);
    if (!candidates.length) continue;

    // Graphiti #2012 Hard Defense: non-facts, invalid, retired, or floorless records
    // must NEVER write validFromFloor / validUntilFloor / expiredAtFloor.
    if (kind !== "fact" || isInactive || floor === null) {
      for (const c of candidates) {
        planned.push({
          id: c.explicitId ?? `bt-plan:${c.branchId}:${sourceId}:${planned.length}`,
          entityId: c.entityId,
          predicate: c.predicate,
          value: Array.isArray(c.value) ? [...c.value] : c.value,
          branchId: c.branchId,
          factKind: kind,
          reason: isInactive ? "inactive" : kind !== "fact" ? "non_fact" : "missing_floor",
          visibility: c.access.visibility,
          knownBy: [...c.access.knownBy],
          sourceId,
          sourceRevision,
        });
      }
      continue;
    }

    for (let j = 0; j < candidates.length; j++) {
      pendingFactChanges.push({
        ...candidates[j],
        floor,
        sourceId,
        sourceRevision,
        orderRec: i,
        orderChange: j,
      });
    }
  }

  // Deterministic ordering by branch, floor, record order, and change index.
  pendingFactChanges.sort((a, b) =>
    a.branchId.localeCompare(b.branchId) ||
    a.floor - b.floor ||
    a.orderRec - b.orderRec ||
    a.orderChange - b.orderChange
  );

  const activeByKey = new Map();
  const conflictMap = new Map();
  let seq = 0;

  function recordConflict(branchId, floor, entityId, predicate, entryIds) {
    const ck = JSON.stringify([branchId, floor, entityId, predicate]);
    let rec = conflictMap.get(ck);
    if (!rec) {
      rec = {
        branchId,
        floor,
        entityId,
        predicate,
        entryIds: [],
        count: 0,
      };
      conflictMap.set(ck, rec);
      conflicts.push(rec);
    }
    const idSet = new Set(rec.entryIds);
    for (const eid of entryIds) if (eid && !idSet.has(eid)) { idSet.add(eid); rec.entryIds.push(eid); }
    rec.count = rec.entryIds.length;
  }

  for (const ch of pendingFactChanges) {
    const key = JSON.stringify([ch.branchId, ch.entityId, ch.predicate]);
    const active = activeByKey.get(key) ?? [];
    const entryId = ch.explicitId ?? `bt:${ch.branchId}:${ch.sourceId}:${ch.floor}:${seq++}`;

    if (active.length > 0 && active.some(a => valuesEqual(a.value, ch.value))) {
      // Identical active value already open; do not duplicate state transition.
      continue;
    }

    const sameFloor = active.filter(a => a.validFromFloor === ch.floor);
    const higherThanAll = active.length > 0 && active.every(a => ch.floor > a.validFromFloor);

    if (active.length > 0 && higherThanAll) {
      const prev = active[active.length - 1];
      for (const old of active) {
        old.validUntilFloor = ch.floor;
        old.expiredAtFloor = ch.floor;
      }
      const nextEntry = {
        id: entryId,
        entityId: ch.entityId,
        predicate: ch.predicate,
        value: Array.isArray(ch.value) ? [...ch.value] : ch.value,
        validFromFloor: ch.floor,
        validUntilFloor: null,
        recordedAtFloor: ch.floor,
        expiredAtFloor: null,
        supersedesId: ch.supersedesId ?? prev.id,
        branchId: ch.branchId,
        visibility: ch.access.visibility,
        knownBy: [...ch.access.knownBy],
        sourceId: ch.sourceId,
        sourceRevision: ch.sourceRevision,
      };
      entries.push(nextEntry);
      activeByKey.set(key, [nextEntry]);
      continue;
    }

    const nextEntry = {
      id: entryId,
      entityId: ch.entityId,
      predicate: ch.predicate,
      value: Array.isArray(ch.value) ? [...ch.value] : ch.value,
      validFromFloor: ch.floor,
      validUntilFloor: null,
      recordedAtFloor: ch.floor,
      expiredAtFloor: null,
      supersedesId: ch.supersedesId ?? null,
      branchId: ch.branchId,
      visibility: ch.access.visibility,
      knownBy: [...ch.access.knownBy],
      sourceId: ch.sourceId,
      sourceRevision: ch.sourceRevision,
    };
    entries.push(nextEntry);

    if (sameFloor.length > 0 || active.length > 0) {
      // Unresolved same-floor / unordered collision: preserve all entries without auto-overwriting.
      active.push(nextEntry);
      activeByKey.set(key, active);
      recordConflict(
        ch.branchId,
        ch.floor,
        ch.entityId,
        ch.predicate,
        active.map(a => a.id),
      );
    } else {
      activeByKey.set(key, [nextEntry]);
    }
  }

  return { entries, planned, conflicts };
}

function isGroupContext(isGroupChat, groupId) {
  return Boolean(isGroupChat) || (groupId !== undefined && groupId !== null && groupId !== "");
}

function entryVisibleToSpeaker(entry, speaker, isGroup, recordsById) {
  if (entry.visibility === "restricted") {
    if (!Array.isArray(entry.knownBy) || entry.knownBy.length === 0) return false;
    if (!speaker) return false;
    const normSpeaker = normalizeText(speaker);
    if (!entry.knownBy.some(who => normalizeText(who) === normSpeaker)) return false;
  }
  if (recordsById && entry.sourceId) {
    const srcRec = recordsById.get?.(entry.sourceId);
    if (srcRec && !canSpeakerKnowWithSources(srcRec, speaker, recordsById, { failClosedOnMissingSpeaker: isGroup })) {
      return false;
    }
  }
  return true;
}

export function queryStatesAtFloor(ledger, atFloor, {
  branchId = "main",
  activeSpeaker,
  isGroupChat = false,
  groupId,
  recordsById,
} = {}) {
  const isGroup = isGroupContext(isGroupChat, groupId);
  const speaker = cleanSpeaker(activeSpeaker);
  if (isGroup && !speaker) return [];
  if (typeof atFloor !== "number" || Number.isNaN(atFloor)) return [];
  const targetBranch = cleanLabel(branchId) ?? "main";
  const entries = Array.isArray(ledger?.entries) ? ledger.entries : [];
  const out = [];
  for (const entry of entries) {
    if (!entry || entry.branchId !== targetBranch) continue;
    if (typeof entry.validFromFloor !== "number" || entry.validFromFloor > atFloor) continue;
    if (entry.validUntilFloor !== null && entry.validUntilFloor !== undefined && atFloor >= entry.validUntilFloor) continue;
    if (entry.expiredAtFloor !== null && entry.expiredAtFloor !== undefined && atFloor >= entry.expiredAtFloor) continue;
    if (!entryVisibleToSpeaker(entry, speaker, isGroup, recordsById)) continue;
    out.push({
      ...entry,
      value: Array.isArray(entry.value) ? [...entry.value] : entry.value,
      knownBy: Array.isArray(entry.knownBy) ? [...entry.knownBy] : [],
    });
  }
  return out;
}

function hasLiveId(liveSourceIds, id) {
  if (!liveSourceIds || !id) return false;
  if (liveSourceIds instanceof Set || liveSourceIds instanceof Map) return liveSourceIds.has(id);
  if (Array.isArray(liveSourceIds)) return liveSourceIds.includes(id);
  return Object.hasOwn(liveSourceIds, id) && Boolean(liveSourceIds[id]);
}

function getLiveHash(liveHashes, id) {
  if (!liveHashes || !id) return undefined;
  if (liveHashes instanceof Map) return liveHashes.get(id);
  return Object.hasOwn(liveHashes, id) ? liveHashes[id] : undefined;
}

function evidenceTargetsEntity(ev, normEntity) {
  const single = cleanSpeaker(ev?.entityId ?? ev?.who ?? ev?.listener ?? ev?.target);
  if (single) return normalizeText(single) === normEntity;
  if (Array.isArray(ev?.entities)) {
    return ev.entities.some(item => {
      const s = cleanSpeaker(item);
      return s && normalizeText(s) === normEntity;
    });
  }
  return false;
}

export function resolveCognitiveState(secret, entityId, options = {}) {
  const {
    atFloor = Infinity,
    branchId = "main",
    liveSourceIds,
    liveHashes,
    isGroupChat = false,
    groupId,
  } = options;
  const unverified = { state: COGNITIVE_STATE.UNVERIFIED, allowed: false };
  const isGroup = isGroupContext(isGroupChat, groupId);
  if (isGroup && Object.hasOwn(options, "activeSpeaker") && !cleanSpeaker(options.activeSpeaker)) {
    return unverified;
  }
  const speaker = cleanSpeaker(entityId);
  if (!speaker || !secret || typeof secret !== "object") return unverified;
  if (typeof atFloor !== "number" || Number.isNaN(atFloor)) return unverified;
  const normEntity = normalizeText(speaker);
  const targetBranch = cleanLabel(branchId) ?? "main";

  // Explicit unaware markers return strictly zero content hints.
  const unawareList = Array.isArray(secret.unawareBy) ? secret.unawareBy : [];
  if (unawareList.some(who => {
    const s = cleanSpeaker(who);
    return s && normalizeText(s) === normEntity;
  })) {
    return { state: COGNITIVE_STATE.UNAWARE, allowed: false };
  }

  const overrides = secret.cognitiveOverrides;
  if (overrides && typeof overrides === "object") {
    const rawOverride = overrides instanceof Map
      ? overrides.get(speaker) ?? overrides.get(normEntity)
      : (Object.hasOwn(overrides, speaker) ? overrides[speaker]
        : Object.hasOwn(overrides, normEntity) ? overrides[normEntity] : undefined);
    if (rawOverride === COGNITIVE_STATE.UNAWARE) {
      return { state: COGNITIVE_STATE.UNAWARE, allowed: false };
    }
  }

  const evidence = Array.isArray(secret.evidence) ? secret.evidence : [];
  let hasManualUnaware = false;
  const knownSources = [];
  const heardSources = [];
  const relayers = [];
  const seenRelayers = new Set();

  for (const ev of evidence) {
    if (!ev || typeof ev !== "object") continue;
    if (!evidenceTargetsEntity(ev, normEntity)) continue;
    const evBranch = cleanLabel(ev.branchId) ?? "main";
    if (evBranch !== targetBranch) continue;
    const effFloor = ev.effectiveFloor ?? ev.floor ?? ev.recordedAtFloor;
    if (effFloor !== undefined && effFloor !== null) {
      if (typeof effFloor !== "number" || effFloor > atFloor) continue;
    } else if (Number.isFinite(atFloor)) {
      continue;
    }
    if (ev.valid === false || ev.retired === true) continue;

    const srcId = cleanLabel(ev.sourceId);
    if (liveSourceIds !== undefined) {
      if (!srcId || !hasLiveId(liveSourceIds, srcId)) continue;
    }
    if (liveHashes !== undefined) {
      const evHash = ev.hash ?? ev.sourceHash ?? ev.contentHash;
      if (!srcId) continue;
      const expectedHash = getLiveHash(liveHashes, srcId);
      if (expectedHash === undefined || evHash !== expectedHash) continue;
    }

    const kind = String(ev.state ?? ev.kind ?? ev.type ?? "").trim().toLowerCase();
    if (UNAWARE_EVIDENCE_KINDS.has(kind)) {
      hasManualUnaware = true;
      continue;
    }
    if (KNOWN_EVIDENCE_KINDS.has(kind)) {
      if (srcId) knownSources.push(srcId);
      else knownSources.push(null);
      continue;
    }
    // Debunking a rumor must NEVER automatically promote heard listeners to known truth.
    if (kind === "debunk" || kind === "debunked" || kind === "correction") {
      if (ev.direct === true) knownSources.push(srcId ?? null);
      continue;
    }
    if (HEARD_EVIDENCE_KINDS.has(kind)) {
      heardSources.push(srcId ?? null);
      const relay = cleanSpeaker(ev.relayedBy ?? ev.sourceSpeaker ?? ev.from ?? ev.informant);
      if (relay) {
        const normRelay = normalizeText(relay);
        if (!seenRelayers.has(normRelay)) {
          seenRelayers.add(normRelay);
          relayers.push(relay);
        }
      }
    }
  }

  if (hasManualUnaware) {
    return { state: COGNITIVE_STATE.UNAWARE, allowed: false };
  }
  if (knownSources.length > 0) {
    return {
      state: COGNITIVE_STATE.KNOWN,
      allowed: true,
      sourceIds: [...new Set(knownSources.filter(Boolean))],
    };
  }
  if (heardSources.length > 0) {
    return {
      state: COGNITIVE_STATE.HEARD,
      allowed: true,
      relayedBy: relayers[0] ?? null,
      sourceSpeaker: relayers[0] ?? null,
      relayers,
      sourceIds: [...new Set(heardSources.filter(Boolean))],
    };
  }
  return unverified;
}

export function detectStateConflicts(db, options = {}) {
  if (!db || typeof db !== "object") return [];
  let rawConflicts = null;
  if (Array.isArray(db.stateLedger?.conflicts)) {
    rawConflicts = db.stateLedger.conflicts;
  } else {
    const rows = Array.isArray(db.records) ? db.records : Array.isArray(db.entries) ? db.entries : [];
    if (rows.some(r => Array.isArray(r?.stateChanges) && r.stateChanges.length > 0)) {
      rawConflicts = buildBiTemporalLedger(rows, options).conflicts;
    }
  }
  if (!rawConflicts?.length) return [];

  // Aggregate and fully redact: no entity names, no raw values, no message text, no "unknown".
  const aggregated = new Map();
  for (const c of rawConflicts) {
    if (!c || typeof c !== "object") continue;
    const branchId = cleanLabel(c.branchId) ?? "main";
    const floor = Number.isInteger(c.floor) && c.floor >= 0 ? c.floor : -1;
    const predicate = cleanLabel(c.predicate) ?? "state";
    const count = Number.isInteger(c.count) && c.count > 0 ? c.count : 2;
    const key = JSON.stringify([branchId, floor, predicate]);
    const existing = aggregated.get(key);
    if (existing) existing.count += count;
    else aggregated.set(key, { code: "STATE_CONFLICT", branchId, floor, predicate, count });
  }
  return [...aggregated.values()];
}
