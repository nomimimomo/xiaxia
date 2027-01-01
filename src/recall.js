import { groupSpeaker } from "./cache-guard.js";
import { blockedArchive, filterConsolidatedForSpeaker, visibleFloor } from "./epistemic-partition.js";
import { getOrBuildDerived } from "./derived-cache.js";
import { buildRecallIndex, queryRecallIndex } from "./recall-index.js";
import { sha256Fallback } from "./crypto.js";
import { normalizeText, canSpeakerKnowWithSources } from "./epistemic.js";
import { activeBranchId } from "./model-core.js";
import { hasSecrets, evaluateSecretAccess, isItemBlockedBySecrets } from "./secrets.js";

const SINGLE_CJK_RE = /^[\u4e00-\u9fff]$/;
const AMBIGUOUS_MARGIN = 0.25;


/**
 * 计算楼层轻量血缘指纹（只返回哈希，绝不缓存或输出原文）。
 */
export function computeFloorFingerprint(msg, floor = 0) {
  const mes = String(msg?.mes ?? msg?.raw ?? "");
  const sendDate = String(msg?.send_date ?? "");
  const payload = JSON.stringify([floor, sendDate, mes.length, mes.slice(0, 64)]);
  return sha256Fallback(payload).slice(0, 32);
}

/**
 * 分支血缘校验：剔除越界或指纹不匹配的旧分支鬼魂条目。
 */
export function verifyBranchAncestry(item, chat) {
  if (!item) return false;
  if (!Array.isArray(chat)) return true;

  // 1. 优先校验显式 floor + floorFingerprint（兼容 v1.8/v1.9 独立条目）
  if (Number.isInteger(item.floor) && item.floorFingerprint) {
    if (item.floor < 0 || item.floor >= chat.length) return false;
    return computeFloorFingerprint(chat[item.floor], item.floor) === item.floorFingerprint;
  }

  // 2. 兼容现有 Story Journal 记录：校验 sourceRefs / primaryHash
  if (Array.isArray(item.sourceRefs) && item.sourceRefs.length > 0) {
    for (const ref of item.sourceRefs) {
      const idx = chat.findIndex(
        (m, i) =>
          (ref.id && m?.extra?.storyJournalId === ref.id) ||
          (Number.isInteger(ref.index) && i === ref.index),
      );
      if (idx < 0) return false;
      if (ref.hash) {
        const msg = chat[idx];
        const curHash = sha256Fallback(String(msg?.mes ?? ""));
        if (curHash !== ref.hash && msg?.extra?.storyJournalHash !== ref.hash) {
          return false;
        }
      }
    }
    return true;
  }

  // 3. 仅有 numeric index / floor（无指纹）时检查是否越界
  const idx = Number.isInteger(item.floor)
    ? item.floor
    : Number.isInteger(item.index)
      ? item.index
      : null;
  if (idx !== null && idx >= 0 && idx >= chat.length) return false;
  return true;
}

function getRegistryList(entityRegistry) {
  if (!entityRegistry) return [];
  if (Array.isArray(entityRegistry)) return entityRegistry.filter(Boolean);
  if (entityRegistry instanceof Map) return [...entityRegistry.values()].filter(Boolean);
  if (typeof entityRegistry === "object") return Object.values(entityRegistry).filter(Boolean);
  return [];
}

function nameMatchesSafely(normText, rawName) {
  const name = normalizeText(rawName);
  if (!name || !normText) return false;
  // 严禁对单字中文名做裸子串匹配（防止 "明" 误命中 "明天"/"明白"）
  if (SINGLE_CJK_RE.test(name)) return false;
  return normText.includes(name);
}

function entityNameHits(normText, entity) {
  const candidates = [entity.canonicalName, ...(entity.aliases ?? [])].filter(Boolean);
  return candidates.some((name) => nameMatchesSafely(normText, name));
}

function roleTagScore(normText, entity) {
  const tags = Array.isArray(entity.roleTags) ? entity.roleTags : [];
  if (!tags.length) return 0;
  let hits = 0;
  for (const tag of tags) {
    const nt = normalizeText(tag);
    if (nt && normText.includes(nt)) hits++;
  }
  return hits / tags.length;
}

function bindContextAvatarScore(entity, context) {
  if (!entity?.avatarKey || !context) return 0;
  const activeAvatars = new Set();
  const char = context.characters?.[context.characterId];
  if (char?.avatar) activeAvatars.add(String(char.avatar));
  if (Array.isArray(context.groups)) {
    const grp = context.groups.find((g) => g?.id === context.groupId);
    for (const m of grp?.members ?? []) activeAvatars.add(String(m));
  }
  return activeAvatars.has(String(entity.avatarKey)) ? 0.3 : 0;
}

/**
 * 同名异人消歧与实体识别：
 * - 单字中文名禁止裸子串匹配，必须依靠别名或 roleTags 共现；
 * - 同名候选按 roleTags + avatarKey 得分消歧，最高分须领先次高分 >= 0.25，否则降权跳过。
 */
export function disambiguateEntities(text, entityRegistry, { context = null } = {}) {
  const normText = normalizeText(text);
  const resolved = new Map();
  if (!normText) return resolved;

  const list = getRegistryList(entityRegistry);
  if (!list.length) return resolved;

  // 按规范名分组，处理同名异人
  const groups = new Map();
  for (const entity of list) {
    const key = normalizeText(entity.canonicalName || entity.entityId);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entity);
  }

  for (const group of groups.values()) {
    const hitEntities = group.filter((e) => {
      const nameHit = entityNameHits(normText, e);
      const tagHit = roleTagScore(normText, e) > 0;
      const singleCharOnly = SINGLE_CJK_RE.test(normalizeText(e.canonicalName || ""));
      // 单字中文名必须有别名命中或 roleTags 共现
      if (singleCharOnly && !nameHit && !tagHit) return false;
      return nameHit || (tagHit && group.length === 1);
    });
    if (!hitEntities.length) continue;

    if (group.length === 1) {
      const e = hitEntities[0];
      const base = entityNameHits(normText, e) ? 1 : 0.6;
      const score = Math.min(1, base + roleTagScore(normText, e) * 0.3);
      resolved.set(e.entityId, { entity: e, score, ambiguous: false });
      continue;
    }

    // 同名异人竞争：按 roleTags + avatarKey 打分
    const scored = hitEntities
      .map((e) => ({
        entity: e,
        score: roleTagScore(normText, e) + bindContextAvatarScore(e, context),
      }))
      .sort((a, b) => b.score - a.score);

    const best = scored[0];
    const second = scored[1]?.score ?? 0;
    if (best.score > 0 && best.score - second >= AMBIGUOUS_MARGIN) {
      resolved.set(best.entity.entityId, {
        entity: best.entity,
        score: Math.min(1, 0.7 + best.score * 0.3),
        ambiguous: false,
      });
    }
    // 若无法消歧（score 相同或领先不足 0.25），降低该人名权重为 0，不纳入 resolved
  }

  return resolved;
}

function collectRecallItems(db) {
  const items = [];
  const recordsById = new Map();
  for (const r of db?.records ?? []) {
    if (r?.id) recordsById.set(r.id, r);
  }
  for (const r of db?.records ?? []) {
    if (!r || r.valid === false || r.displayOnly === true) continue;
    const floor = Number.isInteger(r.floor)
      ? r.floor
      : Number.isInteger(r.index)
        ? r.index
        : -1;
    const coveredFloors = Array.isArray(r.coveredFloors)
      ? r.coveredFloors
      : floor >= 0
        ? [floor]
        : [];
    const entityIds = Array.isArray(r.entityIds)
      ? r.entityIds
      : [
          ...(r.structured?.people ?? []),
          ...(r.structured?.location ? [r.structured.location] : []),
          ...(r.entities?.places ?? []),
          ...(r.entities?.items ?? []),
        ].filter(Boolean);
    items.push({
      tier: r.tier ?? "floor",
      id: r.id,
      floor,
      maxFloor: Number.isInteger(r.maxFloor) ? r.maxFloor : floor,
      floorFingerprint: r.floorFingerprint,
      sourceRefs: r.sourceRefs,
      coveredFloors,
      entityIds: [...new Set(entityIds)],
      importance: Number.isFinite(r.importance) ? r.importance : 0.5,
      text: String(r.text ?? r.summary ?? ""),
      knownBy: r.epistemic?.knownBy ?? r.knownBy ?? null,
      restricted: Boolean(r.epistemic?.restricted || r.restricted),
      hasPendingErrata: Boolean(r.hasPendingErrata || db?.errata?.[`rec:${r.id}`] || db?.errata?.[`floor:${floor}`]),
      raw: r,
    });
  }
  for (const a of db?.archives ?? []) {
    if (!a || a.valid === false || a.displayOnly === true) continue;
    const coveredFloors = Array.isArray(a.sourceFloors)
      ? a.sourceFloors
      : Array.isArray(a.coveredFloors)
        ? a.coveredFloors
        : [];
    const maxFloor = coveredFloors.length ? Math.max(...coveredFloors) : -1;
    const entityIds = Array.isArray(a.entityIds) ? a.entityIds : [];
    const srcList = Array.isArray(a.sources) ? a.sources : [];
    let inheritedRestricted = Boolean(a.epistemic?.restricted || a.restricted);
    if (srcList.length > 0) {
      for (const ref of srcList) {
        const id = typeof ref === "string" ? ref : ref?.id;
        const rev = typeof ref === "object" && ref ? ref.revision : undefined;
        const rec = recordsById.get(id);
        if (!rec || (rev !== undefined && rec.revision !== rev)) {
          inheritedRestricted = true;
          break;
        }
        if (rec.epistemic?.restricted || rec.epistemic?.knownBy?.length || rec.knownBy?.length) {
          inheritedRestricted = true;
        }
      }
    }
    items.push({
      tier: a.period?.length === 4 ? "year" : "month",
      id: a.id ?? a.period,
      floor: -1,
      maxFloor,
      coveredFloors,
      sources: srcList,
      sourceFloors: a.sourceFloors,
      entityIds: [...new Set(entityIds)],
      importance: Number.isFinite(a.importance) ? a.importance : 0.65,
      text: String(a.text ?? ""),
      knownBy: a.epistemic?.knownBy ?? a.knownBy ?? null,
      restricted: inheritedRestricted,
      hasPendingErrata: Boolean(a.dirtyFloors?.length || a.dirtyRecordIds?.length),
      raw: a,
    });
  }
  return items;
}

function respectsEpistemicVisibility(item, activeSpeakers, recordsById, options = {}) {
  const target = item?.raw ?? item;
  if (blockedArchive(target)) return false;
  if (options.failClosedOnMissingSpeaker) {
    if (!activeSpeakers?.length) return false;
    return activeSpeakers.every(speaker => item.tier === "floor" && !target.sources?.length
      ? visibleFloor(target, speaker)
      : filterConsolidatedForSpeaker([target], { speaker, isGroup: true, recordsById }).length);
  }
  if (Array.isArray(activeSpeakers) && activeSpeakers.length > 0) {
    return activeSpeakers.every((who) =>
      canSpeakerKnowWithSources(target, who, recordsById, options),
    );
  }
  return canSpeakerKnowWithSources(target, null, recordsById, options);
}

/**
 * 纯前端自然回忆召回（无向量库、硬门限拦截、同名消歧、分支隔离、跨层级去重）。
 */
export function recallNaturalMemories({
  db = null,
  journal = null,
  chat = [],
  recentWindow = 4,
  minActiveGap = 20,
  alreadyDeliveredFloors = new Set(),
  maxResults = 3,
  minScore = 0.45,
  activeSpeakers = null,
  failClosedOnMissingSpeaker = false,
  entityRegistry = null,
  context = null,
} = {}) {
  const store = db ?? journal?.db ?? journal;
  if (!store || !Array.isArray(chat) || !chat.length) return [];

  const registry = entityRegistry ?? store.entityRegistry ?? [];
  const recentText = chat
    .slice(-Math.max(1, recentWindow))
    .filter((m) => !m?.is_system)
    .map((m) => String(m?.mes ?? ""))
    .join("\n");

  const queryEntities = disambiguateEntities(recentText, registry, { context });
  if (queryEntities.size === 0) return [];

  const index = getOrBuildDerived(store, null, previous => {
    const items = Array.isArray(store.allRecallableItems)
      ? store.allRecallableItems : collectRecallItems(store);
    return buildRecallIndex(items, previous, store);
  }, "recall");
  // Most hits are individual floors. Build a live ACL lookup only for
  // consolidated rows, never cache a speaker decision across queries.
  let recordsById;
  const epOpts = { failClosedOnMissingSpeaker: Boolean(failClosedOnMissingSpeaker || store.isGroupChat || store.isGroup || store.failClosedOnMissingSpeaker || context?.isGroupChat || (store.groupId != null && store.groupId !== "") || (context?.groupId != null && context.groupId !== "")) };
  if (epOpts.failClosedOnMissingSpeaker && (!Array.isArray(activeSpeakers) || !activeSpeakers.length ||
      activeSpeakers.some(who => !groupSpeaker(store, context, who)))) return [];
  const currentFloor = chat.length - 1;
  const secretsActive = hasSecrets(store);
  let secEvals = null;
  if (secretsActive) {
    const speakers = Array.isArray(activeSpeakers) && activeSpeakers.length > 0 ? activeSpeakers : [null];
    const secBase = {
      atFloor: currentFloor,
      branchId: activeBranchId(store),
      channel: "retrieval",
      isGroupChat: epOpts.failClosedOnMissingSpeaker,
      groupId: context?.groupId ?? store.groupId ?? null,
      disabledMembers: context?.disabledMembers ?? [],
    };
    secEvals = speakers.map((who) => evaluateSecretAccess(store, { ...secBase, viewerEntityId: who }));
  }
  const delivered = alreadyDeliveredFloors instanceof Set
    ? alreadyDeliveredFloors
    : new Set(alreadyDeliveredFloors ?? []);

  const branch = activeBranchId(store);
  const candidates = [];
  queryRecallIndex(index, queryEntities, (item, entityScore) => {
    const origin = item.raw ?? item;
    if (origin.branchId && origin.branchId !== branch) return;
    if (origin.bookId && store.bookId && origin.bookId !== store.bookId) return;
    if (item.raw?.displayOnly || item.displayOnly || item.raw?.valid === false) return;
    if (item.maxFloor >= 0 && item.maxFloor >= currentFloor - minActiveGap) return;
    if (item.tier === "floor" && delivered.has(item.floor) && !item.hasPendingErrata) return;
    const age = Math.max(1, currentFloor - Math.max(0, item.maxFloor));
    const decay = 1 / (1 + Math.log1p(age / 120));
    const importance = Number.isFinite(item.importance) ? item.importance : 0.5;
    const score = 0.6 * entityScore + 0.25 * importance + 0.15 * decay;
    if (score >= minScore) candidates.push({ item, score });
  }, store.entityDocFreq instanceof Map ? store.entityDocFreq : null);

  // 6. 候选集内部跨层级贪心去重（overlap >= 0.5 跳过）
  candidates.sort((a, b) => b.score - a.score);
  const picked = [];
  const covered = new Set(), coveredIds = new Set();
  for (const cand of candidates) {
    // Authorize in rank order. Rejected hits never consume a Top-K slot.
    const item = cand.item, target = item.raw ?? item;
    if (!recordsById && (target.sources?.length || target.sourceFloors?.length)) {
      recordsById = new Map();
      for (const r of store.records ?? []) {
        if (r?.id && !r.displayOnly && r.valid !== false) recordsById.set(r.id, r);
      }
    }
    if (!respectsEpistemicVisibility(item, activeSpeakers, recordsById, epOpts)) continue;
    if (secEvals && secEvals.some(ev => isItemBlockedBySecrets(item, store, ev))) continue;
    if (!verifyBranchAncestry(item, chat)) continue;
    const refs = cand.item.sources ?? cand.item.raw?.sources;
    const ids = refs?.length ? refs.map(ref => ref?.id ?? ref) : [cand.item.id];
    if (ids.some(id => id && coveredIds.has(id))) continue;
    const floors = Array.isArray(cand.item.coveredFloors) ? cand.item.coveredFloors : [];
    if (floors.length > 0) {
      const hit = floors.filter((f) => covered.has(f)).length;
      if (hit / floors.length >= 0.5) continue;
    }
    picked.push(cand);
    for (const id of ids) if (id) coveredIds.add(id);
    for (const f of floors) covered.add(f);
    if (picked.length >= maxResults) break;
  }
  return picked;
}

/**
 * 手动搜索：绕过时间衰减与 minScore 门限，同时过分支血缘校验防止鬼魂条目。
 */
export function manualSearchMemories(dbOrJournal, chat, query, opts = {}) {
  const store = dbOrJournal?.db ?? dbOrJournal;
  const term = normalizeText(query);
  if (!store || !term) return [];

  const secEval = hasSecrets(store)
    ? evaluateSecretAccess(store, {
        viewerEntityId: opts.viewerEntityId ?? opts.activeSpeaker ?? null,
        atFloor: Array.isArray(chat) && chat.length ? chat.length - 1 : Infinity,
        branchId: opts.branchId ?? activeBranchId(store),
        channel: "retrieval",
        isGroupChat: Boolean(opts.isGroupChat || (opts.groupId === 0) || (opts.groupId != null && opts.groupId !== "")),
        groupId: opts.groupId ?? null,
        disabledMembers: opts.disabledMembers ?? [],
      })
    : null;

  const items = Array.isArray(store.allRecallableItems)
    ? store.allRecallableItems
    : collectRecallItems(store);

  const hits = [];
  for (const item of items) {
    if (!verifyBranchAncestry(item, chat)) continue;
    if (secEval && isItemBlockedBySecrets(item, store, secEval)) continue;
    const hay = normalizeText(
      [
        item.text,
        ...(item.raw?.epistemic?.quotes ?? item.raw?.quotes ?? []),
        ...(item.raw?.structured?.people ?? []),
        item.raw?.structured?.location ?? "",
        ...(item.raw?.entities?.places ?? []),
        ...(item.raw?.entities?.items ?? []),
      ].join(" "),
    );
    if (hay.includes(term)) hits.push(item);
  }
  return hits;
}
