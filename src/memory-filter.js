import { blockedArchive, floorScope, visibleFloor } from "./epistemic-partition.js";
import { cleanPlaceholder, normalizeText } from "./epistemic.js";
import { scopedAccessAllowed } from "./prequel-bundle.js";

// Always authorize the complete list before counting, narrowing or resolving floors.
export function filterAuthorizedEntries(entries, { speaker, isGroup, recordsById } = {}) {
  const name = typeof speaker === "string" || typeof speaker === "number"
    ? normalizeText(cleanPlaceholder(speaker)) : "";
  const who = name === "0" ? "" : name;
  if (isGroup && !who) return [];
  const allowed = r => r && r.valid !== false && !r.retired && !r.displayOnly &&
    !blockedArchive(r) && scopedAccessAllowed(r, who) &&
    (who ? visibleFloor(r, who) : floorScope(r).scopeKind === "public");
  let floors;
  return entries.filter(e => {
    if (!allowed(e)) return false;
    const sourceAllowed = r => allowed(r) &&
      (e.scopeKind !== "public" || floorScope(r).scopeKind === "public");
    if (e.sources != null && !Array.isArray(e.sources)) return false;
    if (e.sources?.length) {
      for (const ref of e.sources) {
        const r = recordsById?.get(ref?.id ?? ref);
        if (!sourceAllowed(r) || (ref?.revision !== undefined && ref.revision !== r.revision)) return false;
      }
    } else if (e.sourceFloors?.length) {
      if (!Array.isArray(e.sourceFloors)) return false;
      if (!floors) {
        floors = new Map();
        for (const r of recordsById?.values() ?? []) {
          const key = r.index ?? r.floor;
          if (!floors.has(key)) floors.set(key, []);
          floors.get(key).push(r);
        }
      }
      for (const index of e.sourceFloors) {
        if (!floors.get(index)?.every(sourceAllowed)) return false;
      }
    }
    return true;
  });
}

const important = e => e.protected || e.pinned || e.important || e.importance >= 3;
const openLoop = e => e.factKind && e.factKind !== "fact" && !e.resolution?.status;
const label = v => typeof v === "string" ? cleanPlaceholder(v) : null;
const place = e => label(e.structured?.location) || label(e.location);
const list = v => Array.isArray(v) ? v : v ? [v] : [];

export function extractQuickFilterFacets(authorizedEntries, { topN = 6 } = {}) {
  const actors = new Map(), locations = new Map();
  let importantCount = 0, openLoopCount = 0;
  const count = (map, key) => map.set(key, (map.get(key) ?? 0) + 1);
  for (const e of authorizedEntries) {
    const people = new Set();
    for (const group of [e.structured?.people, e.participants, e.epistemic?.participants]) {
      for (const value of list(group)) {
        const person = label(value);
        if (person) people.add(person);
      }
    }
    for (const person of people) count(actors, person);
    const location = place(e);
    if (location) count(locations, location);
    if (important(e)) importantCount++;
    if (openLoop(e)) openLoopCount++;
  }
  const top = map => [...map.keys()].sort((a,b) => map.get(b) - map.get(a)).slice(0, Math.max(0, topN));
  return {actors:top(actors), locations:top(locations), importantCount, openLoopCount};
}

function containsPerson(group, actor) {
  if (!Array.isArray(group)) return label(group) === actor;
  for (const person of group) if (person === actor || label(person) === actor) return true;
  return false;
}

export function applyMemoryQuickFilter(authorizedEntries, {
  actor, location, onlyImportant, onlyOpenLoop, keyword,
} = {}) {
  const query = String(keyword ?? "").trim().toLowerCase();
  const person = actor?.trim(), target = location?.trim();
  return authorizedEntries.filter(e => {
    if (onlyImportant && !important(e)) return false;
    if (onlyOpenLoop && !openLoop(e)) return false;
    if (target && place(e) !== target) return false;
    if (person && !containsPerson(e.structured?.people, person) &&
        !containsPerson(e.participants, person) && !containsPerson(e.epistemic?.participants, person)) return false;
    return !query || [e.text, e.summary, e.title].some(v => typeof v === "string" && v.toLowerCase().includes(query));
  });
}
