import { cleanPlaceholder, normalizeText, canSpeakerKnow } from "./epistemic.js";
import { BoundedUndoStack, MAX_UNDO_PATCH_BYTES } from "./undo-stack.js";
export { revertAliasMerge } from "./undo-stack.js";

export const MAX_ALIASES = 6;
const HONORIFIC_SUFFIX_RE = /(?:先生|小姐|女士|大人|老师|师傅|阁下|殿下|陛下|さん|くん|ちゃん|様|-(?:san|kun|chan|sama|sensei))$/i;
const HONORIFIC_PREFIX_RE = /^(?:mr|mrs|ms|miss|dr|prof|sir|lady|lord|captain)\.?\s+/i;

export function normalizeEntityName(value) {
  const cleaned = cleanPlaceholder(value);
  if (!cleaned) return "";
  return normalizeText(cleaned);
}

export function normalizeHonorificBase(rawName) {
  const name = normalizeEntityName(rawName);
  const base = stripHonorific(name);
  return { base, stripped: base !== name };
}

export function stripHonorific(normName) {
  if (!normName) return normName;
  const candidate = normName.replace(HONORIFIC_PREFIX_RE, "").replace(HONORIFIC_SUFFIX_RE, "").trim();
  return /\p{L}/u.test(candidate) ? candidate : normName;
}

export function mergeAliases(existing = [], extras = []) {
  const seen = new Set();
  const out = [];
  for (const raw of [...(existing ?? []), ...(extras ?? [])]) {
    const cleaned = cleanPlaceholder(raw);
    if (!cleaned) continue;
    const key = normalizeText(cleaned);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_ALIASES) break;
  }
  return out;
}

const itemsOf = registry => Array.isArray(registry) ? registry : registry?.items;
const validId = id => typeof id === "string" && !!cleanPlaceholder(id) && !Object.hasOwn(Object.prototype, id);
const namesOf = item => [item.name, ...(item.aliases ?? [])].map(normalizeEntityName).filter(Boolean);

// Compress only complete paths. Readers pass a private map so ACL checks never write.
export function resolveCanonicalEntityId(entityId, aliasMap = {}) {
  const visited = new Set();
  let id = entityId;
  while (validId(id) && Object.hasOwn(aliasMap, id)) {
    if (visited.has(id)) return null;
    visited.add(id);
    id = aliasMap[id];
  }
  if (!validId(id)) return null;
  if (!Object.isFrozen(aliasMap)) for (const key of visited) aliasMap[key] = id;
  return id;
}

// Validate the whole component, including cards absorbed by an earlier merge.
function indexRegistry(registry) {
  const items = itemsOf(registry);
  if (!Array.isArray(items)) return null;
  const byId = new Map(items.map(e => [e?.id, e]));
  const map = { ...registry.aliasMap };
  if (byId.size !== items.length || Object.keys(map).some(id => !byId.has(id))) return null;
  const groups = new Map();
  for (const item of items) {
    const root = resolveCanonicalEntityId(item?.id, map);
    if (!root || !byId.has(root) || !item.kind || byId.get(root).kind !== item.kind) return null;
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(item);
  }
  for (const group of groups.values()) if (cardConflict(group)) return null;
  return { byId, map, groups };
}

function cardConflict(items) {
  return new Set(items.map(e => e.avatarKey).filter(Boolean)).size > 1;
}

// Use distinct mentions, never knownBy or free text, as evidence of co-presence.
function scenesOf(records) {
  const scenes = new Map();
  for (const [i, r] of (records ?? []).entries()) {
    const fields = [r?.participants, r?.people, r?.epistemic?.participants, r?.structured?.people];
    const mentions = fields.filter(Array.isArray).flat().map(x =>
      normalizeEntityName(typeof x === "string" ? x : x?.id ?? x?.name)).filter(Boolean);
    const floor = r?.floor ?? r?.index, turn = r?.turnId ?? r?.turn;
    const keys = [];
    if (floor != null && floor >= 0) keys.push("floor:" + floor);
    if (turn != null) keys.push("turn:" + turn);
    if (!keys.length) keys.push("record:" + i);
    for (const key of keys) {
      if (!scenes.has(key)) scenes.set(key, new Set());
      for (const name of mentions) scenes.get(key).add(name);
    }
  }
  return [...scenes.values()].filter(s => s.size > 1);
}

function cooccur(a, b, scenes) {
  return scenes.some(scene => a.some(x => scene.has(x) && b.some(y => y !== x && scene.has(y))));
}

function describe(group) {
  const names = [...new Set(group.flatMap(namesOf))];
  return { names, mentions: [...names, ...group.map(e => normalizeEntityName(e.id))] };
}

export function proposeAliasMerges(entityRegistry, records = [], options = {}) {
  const index = indexRegistry(entityRegistry);
  if (!index) return [];
  const scenes = scenesOf(records);
  const rows = [...index.groups].map(([id, group]) => ({ ...describe(group), id, group, kind: group[0].kind }));
  const result = [];
  for (const [i, a] of rows.entries()) for (const b of rows.slice(i + 1)) {
    if (a.kind !== b.kind) continue;
    let score = 0;
    for (const x of a.names) for (const y of b.names) {
      if (x === y) score = 1;
      else if (stripHonorific(x) === stripHonorific(y)) score = Math.max(score, 0.95);
      else if (x.includes(y) || y.includes(x)) score = Math.max(score, 0.65);
      else if (x.length === 2 && y.length === 2 && (x === "小" + y[0] || y === "小" + x[0]))
        score = Math.max(score, 0.4);
    }
    if (!score) continue;
    const conflict = cooccur(a.mentions, b.mentions, scenes) ? "same_floor_cooccurrence"
      : cardConflict([...a.group, ...b.group]) ? "avatar_conflict" : null;
    result.push({ primaryId: a.id, aliasIds: [b.id], score: conflict ? 0 : score, conflict,
      recommended: !conflict && score >= Math.max(0.9, options.threshold ?? 0.9) });
  }
  return result.sort((a, b) => b.score - a.score);
}

export function canEntitySeeEntry(entry, viewerEntityId, entityRegistry, options = {}) {
  if (!entry || !validId(viewerEntityId)) return false;
  const index = indexRegistry(entityRegistry);
  if (!index?.byId.has(viewerEntityId)) return false;
  const root = index.map[viewerEntityId] ?? viewerEntityId;
  function allowed(record) {
    const lists = [record, record.epistemic].filter(e => e && Object.hasOwn(e, "knownBy")).map(e => e.knownBy);
    if (!lists.length) return canSpeakerKnow(record, viewerEntityId, { ...options, failClosedOnMissingSpeaker: true });
    return lists.every(list => Array.isArray(list) &&
      list.some(id => index.byId.has(id) && (index.map[id] ?? id) === root));
  }
  if (!allowed(entry)) return false;
  const records = options.recordsById;
  const sources = entry.sources ?? entry.lineage?.sourceIds;
  if (sources?.length) return sources.every(ref => {
    const source = records?.get?.(typeof ref === "string" ? ref : ref?.id);
    return !!source && (ref?.revision === undefined || ref.revision === source.revision) && allowed(source);
  });
  if (entry.sourceFloors?.length) {
    const all = Array.from(records?.values?.() ?? []);
    return entry.sourceFloors.every(floor => {
      const matches = all.filter(r => (r.index ?? r.floor) === floor);
      return matches.length > 0 && matches.every(allowed);
    });
  }
  return true;
}

// stateVersion is the expected journal version at undo time. This operation only owns
// the registry. Keep source rows as identity anchors for historical ACLs and sync.
export function applyAliasMerge(entityRegistry, {
  primaryId, aliasIds, userConfirmed, undoStack = new BoundedUndoStack(), stateVersion = 0,
  records = [], conflict = null,
} = {}) {
  const fail = error => ({ ok: false, error });
  if (userConfirmed !== true) return fail("CONFIRMATION_REQUIRED");
  if (conflict) return fail("MERGE_CONFLICT");
  const index = indexRegistry(entityRegistry);
  if (!index || !Array.isArray(aliasIds) || !aliasIds.length) return fail("INVALID_MERGE");
  const { byId, groups, map } = index;
  const ids = [primaryId, ...aliasIds];
  if (new Set(ids).size !== ids.length || ids.some(id => !groups.has(id))) return fail("INVALID_MERGE");
  const primary = byId.get(primaryId);
  const members = ids.flatMap(id => groups.get(id));
  if (members.some(e => e.kind !== primary.kind)) return fail("KIND_MISMATCH");
  if (cardConflict(members)) return fail("AVATAR_CONFLICT");
  const scenes = scenesOf(records);
  const mentions = ids.map(id => describe(groups.get(id)).mentions);
  if (mentions.some((a, i) => mentions.slice(i + 1).some(b => cooccur(a, b, scenes))))
    return fail("MERGE_CONFLICT");

  const patch = structuredClone({
    previousItems: members,
    hadMap: Object.hasOwn(entityRegistry, "aliasMap"),
    previousMap: entityRegistry.aliasMap,
  });
  const approxBytes = new TextEncoder().encode(JSON.stringify(patch)).length;
  if (approxBytes > MAX_UNDO_PATCH_BYTES) return fail("PATCH_TOO_LARGE");
  const aliases = mergeAliases(primary.aliases, members.filter(e => e !== primary)
    .flatMap(e => [e.name, ...(e.aliases ?? [])]));
  for (const e of members) if (e !== primary) map[e.id] = primaryId;
  const items = itemsOf(entityRegistry);
  const pos = items.indexOf(primary);
  const writable = (obj, key) => Object.getOwnPropertyDescriptor(obj, key)?.writable ??
    (!Object.hasOwn(obj, key) && Object.isExtensible(obj));
  if (!writable(entityRegistry, "aliasMap") || !writable(items, pos)) return fail("READ_ONLY");
  if (!(undoStack instanceof BoundedUndoStack) || !(undoStack.maxSteps >= 1)) return fail("INVALID_UNDO_STACK");
  const push = undoStack.push({ kind: "alias_merge", patch, afterStateVersion: stateVersion, approxBytes });
  if (!push.pushed) return fail(push.reason);
  items[pos] = { ...primary, aliases };
  entityRegistry.aliasMap = map;
  return { ok: true, patch: structuredClone(patch), undoStack, stateVersion };
}
