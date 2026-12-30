import { canSpeakerKnowWithSources, cleanPlaceholder, isIsoDate } from "./epistemic.js";
import { claimKind, visiblePrequels } from "./prequel.js";
import { buildBiTemporalLedger, queryStatesAtFloor } from "./bitemporal-state.js";

function label(value) {
  if (typeof value !== "string" || /unknown/i.test(value.normalize("NFKC"))) return null;
  return cleanPlaceholder(value);
}

function names(value) {
  return [...new Set([value].flat().map(label).filter(Boolean))];
}

function floorOf(r) {
  const floor = r.floorEnd ?? r.index ?? r.floor ?? r.floorStart;
  return Number.isInteger(floor) && floor >= 0 ? floor : null;
}

export function aggregateEntityStatus(currentRecords = [], prequelRecords = [], {
  activeSpeaker, isGroupChat = false, recordsById,
} = {}) {
  const people = new Map(), locations = new Map(), items = new Map();
  if (isGroupChat && !label(activeSpeaker)) return { people: [], locations: [], items: [] };
  const current = currentRecords.filter(r => r && r.valid !== false && r.origin !== "prequel");
  const index = recordsById ?? new Map(current.map(r => [r.id, r]));
  const past = visiblePrequels(prequelRecords, activeSpeaker, recordsById, isGroupChat);
  past.sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || (a.prequelFloor ?? -1) - (b.prequelFloor ?? -1));
  current.sort((a, b) => (floorOf(a) ?? -1) - (floorOf(b) ?? -1));

  function add(r, prequel) {
    const ep = r.epistemic ?? r;
    const kind = claimKind(r);
    const places = names(r.location ?? ep.location ?? r.structured?.location);
    const objects = names(r.items ?? ep.items);
    const participants = names(ep.participants ?? r.participants);
    const date = ep.occurredDate ?? r.occurredDate;
    const chip = prequel ? {
      title: label(r.prequelTitle),
      floor: Number.isInteger(r.prequelFloor) ? r.prequelFloor : null,
    } : null;
    for (const [table, keys] of [[people, participants], [locations, places], [items, objects]]) {
      for (const name of keys) {
        if (!table.has(name)) table.set(name, {
          name, lastFloor: null, lastDate: null, lastLocation: null,
          relatedItems: new Set(), pendingFollowUps: [], prequel: null,
        });
        const row = table.get(name);
        if (kind !== "fact") {
          row.pendingFollowUps.push({ kind, text: label(r.summary ?? r.text ?? ep.targetDateText), prequel: chip });
          continue;
        }
        row.prequel = chip;
        row.lastFloor = prequel ? null : floorOf(r);
        if (isIsoDate(date)) row.lastDate = date.trim();
        if (places.length && table !== locations) row.lastLocation = places.join("、");
        for (const item of objects) if (table !== items || item !== name) row.relatedItems.add(item);
      }
    }
  }

  for (const r of past) add(r, true);
  for (const r of current) {
    if (canSpeakerKnowWithSources(r, activeSpeaker, index, { failClosedOnMissingSpeaker: isGroupChat }))
      add(r, false);
  }
  const rows = table => Array.from(table.values(), row => ({ ...row, relatedItems: [...row.relatedItems] }));
  return { people: rows(people), locations: rows(locations), items: rows(items) };
}

export function aggregateEntityTimeline(currentRecords = [], prequelRecords = [], opts = {}) {
  const {
    atFloor,
    branchId = "main",
    activeSpeaker,
    isGroupChat = false,
    groupId,
    recordsById,
  } = opts;
  const isGroup = Boolean(isGroupChat) || (groupId !== undefined && groupId !== null && groupId !== "");
  const cleanedSpeaker = label(activeSpeaker);
  const validSpeaker = cleanedSpeaker && cleanedSpeaker !== "0" ? cleanedSpeaker : null;
  if (isGroup && !validSpeaker) {
    return { people: [], locations: [], items: [], entries: [], planned: [], conflicts: [], snapshot: [] };
  }
  const status = aggregateEntityStatus(currentRecords, prequelRecords, {
    activeSpeaker: validSpeaker,
    isGroupChat: isGroup,
    recordsById,
  });
  const current = (Array.isArray(currentRecords) ? currentRecords : [])
    .filter(r => r && r.valid !== false && r.origin !== "prequel");
  const index = recordsById ?? new Map(current.map(r => [r.id, r]));
  const ledger = buildBiTemporalLedger(current, { branchId });
  const targetFloor = typeof atFloor === "number" && !Number.isNaN(atFloor) ? atFloor : Infinity;
  const snapshot = queryStatesAtFloor(ledger, targetFloor, {
    branchId,
    activeSpeaker: validSpeaker,
    isGroupChat: isGroup,
    groupId,
    recordsById: index,
  });
  return {
    ...status,
    entries: ledger.entries,
    planned: ledger.planned,
    conflicts: ledger.conflicts,
    snapshot,
  };
}
