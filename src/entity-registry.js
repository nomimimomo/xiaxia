import { cleanPlaceholder, formatClaimPrefix, normalizeText, canSpeakerKnow } from "./epistemic.js";
import { resolveGroupPresenceAndSpeaker } from "./group-presence.js";
export { canSpeakerKnow };
import { recallNaturalMemories } from "./recall.js";

export const MAX_ENTITIES = 250;
import { MAX_ALIASES, mergeAliases, resolveCanonicalEntityId, stripHonorific, normalizeEntityName } from "./alias-merge.js";
export { MAX_ALIASES, resolveCanonicalEntityId };
export { normalizeHonorificBase, proposeAliasMerges, applyAliasMerge, revertAliasMerge, canEntitySeeEntry } from "./alias-merge.js";

const CJK_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g;
function mergeTags(existing = [], extras = []) {
  const seen = new Set();
  const out = [];
  for (const raw of [...(existing ?? []), ...(extras ?? [])]) {
    const cleaned = cleanPlaceholder(raw);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/**
 * 保守 Token 估算：中文/日韩字符 × 1.6 + 其余字符 ÷ 3.5。
 */
export function estimateTokensConservative(text) {
  const s = String(text ?? "");
  if (!s) return 0;
  const cjkMatches = s.match(CJK_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, s.length - cjkCount);
  return Math.ceil(cjkCount * 1.6 + otherCount / 3.5);
}

/**
 * 知情边界二次守卫：复用 epistemic.js 统一实现。
 */

/**
 * 只读从 SillyTavern 上下文提取当前角色卡、群成员与用户 Persona。
 */
export function extractHostCharacters(context) {
  if (!context || typeof context !== "object") return [];
  const out = [];
  const seenAvatar = new Set();

  const pushChar = (name, avatarKey, tag) => {
    const cleanName = cleanPlaceholder(name);
    const cleanAvatar = cleanPlaceholder(avatarKey);
    if (!cleanName || !cleanAvatar) return;
    if (seenAvatar.has(cleanAvatar)) return;
    seenAvatar.add(cleanAvatar);
    out.push({ name: cleanName, avatarKey: cleanAvatar, roleTags: [tag] });
  };

  if (Array.isArray(context.groups) && (context.groupId === 0 || Boolean(context.groupId))) {
    const { presentMembers } = resolveGroupPresenceAndSpeaker(context);
    const chars = Array.isArray(context.characters) ? context.characters : [];
    for (const memberAvatar of presentMembers) {
      const char = chars.find((c) => c?.avatar === memberAvatar);
      const name = char?.name ?? String(memberAvatar).replace(/\.[^.]+$/, "");
      pushChar(name, memberAvatar, "group_member");
    }
  } else if (Array.isArray(context.characters) && context.characterId != null) {
    const char = context.characters[context.characterId];
    if (char) pushChar(char.name, char.avatar || `char_${context.characterId}`, "card");
  }

  if (context.name1) {
    pushChar(context.name1, context.user_avatar || "user_persona", "user");
  }

  return out;
}

function pruneEntitiesToCap(items, cap = MAX_ENTITIES) {
  if (!Array.isArray(items) || items.length <= cap) return Array.isArray(items) ? items : [];
  const ranked = items.slice().sort((a, b) => {
    const aAnchored = a.avatarKey ? 1 : 0;
    const bAnchored = b.avatarKey ? 1 : 0;
    if (aAnchored !== bAnchored) return bAnchored - aAnchored; // 有 avatarKey 优先保留
    const countDiff = (b.seenCount ?? 0) - (a.seenCount ?? 0);
    if (countDiff !== 0) return countDiff;
    return (b.lastFloor ?? -1) - (a.lastFloor ?? -1);
  });
  return ranked.slice(0, cap);
}

function findMatchingAnchoredChar(byId, normName) {
  const base = stripHonorific(normName);
  const matches = [];
  for (const e of byId.values()) {
    if (!e.avatarKey || e.kind !== "person") continue;
    const candidates = [e.name, ...(e.aliases ?? [])]
      .map((n) => normalizeText(n))
      .filter(Boolean);
    if (candidates.some((c) => c === normName || stripHonorific(c) === base)) {
      matches.push(e);
    }
  }
  return matches;
}

function upsertStructuredEntities(byId, summary, branchFp) {
  const floor = Number.isInteger(summary.floor)
    ? summary.floor
    : Number.isInteger(summary.index)
      ? summary.index
      : -1;
  const people = [
    ...(summary.structured?.people ?? []),
    ...(summary.epistemic?.participants ?? []),
    ...(summary.epistemic?.knownBy ?? []),
    ...(summary.epistemic?.informant ? [summary.epistemic.informant] : []),
  ];
  const informantSet = new Set(
    summary.epistemic?.informant
      ? [normalizeEntityName(summary.epistemic.informant)]
      : [],
  );

  const touchEntity = (id, kind, name, roleTag) => {
    const prev = byId.get(id);
    if (prev?.avatarKey && !roleTag) {
      prev.seenCount = (prev.seenCount ?? 0) + 1;
      if (floor > (prev.lastFloor ?? -1)) prev.lastFloor = floor;
      if (branchFp) prev.lastBranchFp = branchFp;
      return;
    }
    byId.set(id, {
      id,
      kind,
      name: prev?.avatarKey ? prev.name : name,
      aliases: prev?.aliases ? prev.aliases.slice(0, MAX_ALIASES) : [],
      avatarKey: prev?.avatarKey ?? null,
      roleTags: mergeTags(prev?.roleTags, roleTag ? [roleTag] : []),
      seenCount: (prev?.seenCount ?? 0) + 1,
      lastFloor: Math.max(prev?.lastFloor ?? -1, floor),
      lastBranchFp: branchFp || prev?.lastBranchFp || "",
      ...(prev?.ambiguous ? { ambiguous: true } : {}),
    });
  };

  const seenPerson = new Set();
  const mentions = new Set([...(summary.structured?.people ?? []), ...(summary.epistemic?.participants ?? [])]
    .map(normalizeEntityName).filter(Boolean));
  const bases = new Map();
  for (const name of mentions) {
    const base = stripHonorific(name);
    bases.set(base, (bases.get(base) ?? 0) + 1);
  }
  for (const rawName of people) {
    const cleanName = cleanPlaceholder(rawName);
    if (!cleanName) continue;
    const norm = normalizeText(cleanName);
    if (!norm || seenPerson.has(norm)) continue;
    seenPerson.add(norm);

    const isInformant = informantSet.has(norm);
    const matches = findMatchingAnchoredChar(byId, norm).filter(e =>
      !(bases.get(stripHonorific(norm)) > 1) || normalizeEntityName(e.name) === norm);
    if (matches.length === 1) {
      touchEntity(matches[0].id, "person", matches[0].name, isInformant ? "informant" : "");
      continue;
    }
    const npcId = `npc:${norm}`;
    const prevNpc = byId.get(npcId);
    byId.set(npcId, {
      id: npcId,
      kind: "person",
      name: prevNpc?.name ?? cleanName,
      aliases: prevNpc?.aliases ?? [],
      avatarKey: null,
      roleTags: mergeTags(prevNpc?.roleTags, isInformant ? ["npc", "informant"] : ["npc"]),
      seenCount: (prevNpc?.seenCount ?? 0) + 1,
      lastFloor: Math.max(prevNpc?.lastFloor ?? -1, floor),
      lastBranchFp: branchFp || prevNpc?.lastBranchFp || "",
      ...(matches.length > 1 || prevNpc?.ambiguous ? { ambiguous: true } : {}),
    });
  }

  const locations = [
    ...(summary.structured?.location ? [summary.structured.location] : []),
    ...(summary.entities?.places ?? []),
  ];
  for (const rawLoc of locations) {
    const cleanLoc = cleanPlaceholder(rawLoc);
    if (!cleanLoc) continue;
    touchEntity(`loc:${normalizeText(cleanLoc)}`, "location", cleanLoc, "location");
  }

  const items = summary.entities?.items ?? [];
  for (const rawItem of items) {
    const cleanItem = cleanPlaceholder(rawItem);
    if (!cleanItem) continue;
    touchEntity(`item:${normalizeText(cleanItem)}`, "item", cleanItem, "item");
  }
}

/**
 * 零 API 实体注册表增量沉淀。
 */
export function syncEntityRegistry(
  registry,
  { hostCharacters = [], summary = null, branchFp = "", cap = MAX_ENTITIES } = {},
) {
  const target = registry && typeof registry === "object" ? registry : { items: [] };
  const items = Array.isArray(target) ? target : Array.isArray(target.items) ? target.items : [];
  const byId = new Map(items.filter(Boolean).map((e) => [e.id, { ...e }]));

  // 1. 宿主角色卡/群成员优先锚定 avatarKey
  for (const ch of hostCharacters ?? []) {
    const avatarKey = cleanPlaceholder(ch?.avatarKey);
    const name = cleanPlaceholder(ch?.name);
    if (!avatarKey || !name) continue;
    const id = `char:${avatarKey}`;
    const prev = byId.get(id);
    const renamed = prev && prev.name && prev.name !== name ? [prev.name] : [];
    byId.set(id, {
      id,
      kind: "person",
      name,
      aliases: mergeAliases(prev?.aliases, [...renamed, ...(ch.aliases ?? [])]),
      avatarKey,
      roleTags: mergeTags(prev?.roleTags, ch.roleTags ?? ["card"]),
      seenCount: prev?.seenCount ?? 0,
      lastFloor: prev?.lastFloor ?? -1,
      lastBranchFp: branchFp || prev?.lastBranchFp || "",
    });
  }

  // 2. 摘要结构化字段增量沉淀（零 LLM 调用）
  if (summary && typeof summary === "object") {
    upsertStructuredEntities(byId, summary, branchFp);
  }

  const retained = pruneEntitiesToCap([...byId.values()], cap);
  if (Array.isArray(target)) target.splice(0, target.length, ...retained);
  else target.items = retained;
  // Never revive an old authorization if a pruned ID is later rediscovered.
  if (target.aliasMap && retained.length < byId.size) {
    const live = new Set(retained.map(e => e.id));
    const map = { ...target.aliasMap };
    const pairs = Object.keys(map).map(id => [id, resolveCanonicalEntityId(id, map)]);
    target.aliasMap = Object.fromEntries(pairs.filter(([id, root]) => live.has(id) && live.has(root)));
  }
  return target;
}

function collectAbsorbedFloorIds(mainlineItems = []) {
  const absorbed = new Set();
  for (const item of mainlineItems) {
    const sources = item?.lineage?.sourceIds ?? item?.sources ?? [];
    for (const s of sources) {
      const id = typeof s === "string" ? s : s?.id;
      if (id) absorbed.add(id);
    }
    for (const f of item?.sourceFloors ?? item?.coveredFloors ?? []) {
      absorbed.add(`floor:${f}`);
    }
  }
  return absorbed;
}

function formatRecallLine(item) {
  const raw = item?.raw ?? item;
  const date =
    cleanPlaceholder(raw?.epistemic?.occurredDate) ??
    cleanPlaceholder(raw?.occurredDate) ??
    cleanPlaceholder(raw?.date?.value ?? raw?.date) ??
    "";
  const prefix = formatClaimPrefix(raw);
  const body = String(raw?.text ?? raw?.summary ?? item?.text ?? "").trim();
  const bodyNoDate = date && body.startsWith(date) ? body.slice(date.length).trimStart() : body;
  return `${date ? date + " " : ""}${prefix}${bodyNoDate}`.trim();
}

function renderUnifiedPrompt(mainlineItems, recalls) {
  const mainText = mainlineItems
    .map((m) => String(m?.line ?? m?.text ?? m?.summary ?? "").trim())
    .filter(Boolean)
    .join("\n");
  if (!recalls.length) return mainText;
  const recallBlock = `<recalled_memories>\n${recalls
    .map((r) => formatRecallLine(r))
    .filter(Boolean)
    .join("\n")}\n</recalled_memories>`;
  return mainText ? `${mainText}\n${recallBlock}` : recallBlock;
}

function fitMainlineToBudget(items, budget) {
  const selected = [];
  let usedTokens = 0;
  for (const item of items) {
    const text = String(item?.line ?? item?.text ?? item?.summary ?? "").trim();
    if (!text) continue;
    const cost = estimateTokensConservative(text);
    if (usedTokens + cost > budget) continue;
    selected.push(item);
    usedTokens += cost;
  }
  return { items: selected, usedTokens };
}

/**
 * 两阶段零浪费弹性预算上下文规划：
 * 1. 展开主线与月/年总结吸收集合作为前置排除集；
 * 2. 召回 + 知情边界过滤 + 软时间预算熔断；
 * 3. 0 召回时 100% 预算归还主线；有召回时严格保证 mainline + recall <= totalBudget。
 */
export function buildElasticContextPlan({
  journal = null,
  db = null,
  chat = [],
  activeBranchFp = "",
  activeSpeakerId = null,
  recentWindow = {},
  totalBudgetTokens = 0,
  maxRecallItems = 3,
  maxRecallRatio = 0.25,
  maxRecallTokens = Infinity,
  mainlineItems = null,
  deadlineMs = Infinity,
  recallFn = null,
} = {}) {
  const store = db ?? journal?.db ?? {};
  const budget = Math.max(0, Number(totalBudgetTokens) || 0);
  const baseMainline = Array.isArray(mainlineItems)
    ? mainlineItems
    : Array.isArray(store.mainlineCandidates)
      ? store.mainlineCandidates
      : [];

  const summaryIds = new Set(baseMainline.map((m) => m?.id).filter(Boolean));
  const absorbedIds = collectAbsorbedFloorIds(baseMainline);
  const supersededIds = new Set(store.errataSupersededIds ?? []);
  const recentFloorIndices =
    recentWindow.floorIndices instanceof Set
      ? recentWindow.floorIndices
      : new Set(recentWindow.floorIndices ?? []);
  const recentFloorFps =
    recentWindow.floorFps instanceof Set
      ? recentWindow.floorFps
      : new Set(recentWindow.floorFps ?? []);

  const excludedIds = new Set([...summaryIds, ...absorbedIds, ...supersededIds]);
  const deliveredFloors = new Set();
  for (const item of baseMainline) {
    for (const f of item?.sourceFloors ?? item?.coveredFloors ?? []) {
      if (Number.isInteger(f)) deliveredFloors.add(f);
    }
    if (Number.isInteger(item?.floor)) deliveredFloors.add(item.floor);
  }
  for (const f of recentFloorIndices) deliveredFloors.add(f);

  let degraded = null;
  let rawRecalls = [];
  const recallCap = Math.min(
    Number.isFinite(maxRecallTokens) ? maxRecallTokens : budget,
    Math.floor(budget * maxRecallRatio),
  );

  if (budget > 0 && recallCap > 0 && maxRecallItems > 0) {
    if (performance.now() > deadlineMs) {
      degraded = "time_budget";
    } else {
      const entityRegistry = Array.isArray(store.entityRegistry?.items)
        ? store.entityRegistry.items
        : Array.isArray(store.entityRegistry)
          ? store.entityRegistry
          : [];
      const candidates =
        typeof recallFn === "function"
          ? recallFn({
              db: store,
              chat,
              activeBranchFp,
              recentWindow,
              excludedIds,
              excludeFloorIndices: recentFloorIndices,
              excludeFloorFps: recentFloorFps,
              alreadyDeliveredFloors: deliveredFloors,
              topK: maxRecallItems * 2,
              deadlineMs,
            })
          : recallNaturalMemories({
              db: store,
              chat,
              alreadyDeliveredFloors: deliveredFloors,
              maxResults: maxRecallItems * 2,
              activeSpeakers: activeSpeakerId ? [activeSpeakerId] : null,
              entityRegistry,
            }).map((x) => x.item);

      if (performance.now() > deadlineMs) {
        degraded = "time_budget";
      }

      rawRecalls = (Array.isArray(candidates) ? candidates : []).filter((entry) => {
        const raw = entry?.raw ?? entry;
        const id = entry?.id ?? raw?.id;
        if (id && excludedIds.has(id)) return false;
        const floor = Number.isInteger(entry?.floor) ? entry.floor : raw?.floor;
        if (Number.isInteger(floor) && recentFloorIndices.has(floor)) return false;
        if (Number.isInteger(floor) && deliveredFloors.has(floor)) return false;
        const fp = entry?.floorFingerprint ?? raw?.floorFingerprint;
        if (fp && recentFloorFps.has(fp)) return false;
        const itemBranchFp = entry?.branchFingerprint ?? raw?.branchFingerprint;
        if (activeBranchFp && itemBranchFp && itemBranchFp !== activeBranchFp) return false;
        const sourceRefs = raw?.lineage?.sourceIds ?? raw?.sources ?? [];
        if (sourceRefs.some((s) => excludedIds.has(typeof s === "string" ? s : s?.id))) {
          return false;
        }
        return canSpeakerKnow(raw, activeSpeakerId);
      });
    }
  }

  // 弹性预算结算：关联弱 / 0 命中时召回占 0 token，主线拿 100% 预算
  const selectedRecalls = [];
  let recallContentTokens = 0;
  const wrapperCost = 18;
  for (const item of rawRecalls) {
    if (selectedRecalls.length >= maxRecallItems) break;
    if (performance.now() > deadlineMs) {
      degraded = "time_budget";
      break;
    }
    const cost = estimateTokensConservative(formatRecallLine(item));
    const projectedWrapper = selectedRecalls.length === 0 ? wrapperCost : 0;
    if (recallContentTokens + cost + projectedWrapper > recallCap) continue;
    selectedRecalls.push(item);
    recallContentTokens += cost;
  }

  const wrapperTokens = selectedRecalls.length > 0 ? wrapperCost : 0;
  const recallUsed = recallContentTokens + wrapperTokens;
  const mainlineBudget = Math.max(0, budget - recallUsed);
  const selectedMainline = fitMainlineToBudget(baseMainline, mainlineBudget);
  const promptText = renderUnifiedPrompt(selectedMainline.items, selectedRecalls);

  return {
    mainline: selectedMainline,
    recalls: selectedRecalls,
    budget: {
      total: budget,
      mainlineUsed: selectedMainline.usedTokens,
      recallUsed,
    },
    promptText,
    ...(degraded ? { degraded } : {}),
  };
}

/**
 * 纯只读消费：只向宿主扩展槽写入渲染文本，绝不修改 journal / entityRegistry / chat[]。
 */
export function applyHandoffPlan(plan, hostAdapter, key = "storyJournal") {
  const text = String(plan?.promptText ?? "");
  hostAdapter.setExtensionPrompt(
    key,
    text,
    hostAdapter.IN_PROMPT_POSITION ?? 1,
    hostAdapter.IN_PROMPT_DEPTH ?? 0,
  );
  return {
    injectedTokens: (plan?.budget?.mainlineUsed ?? 0) + (plan?.budget?.recallUsed ?? 0),
    recallCount: Array.isArray(plan?.recalls) ? plan.recalls.length : 0,
  };
}
