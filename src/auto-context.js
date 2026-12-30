import { buildPrequelPromptSection, prequelWarmup } from "./context-prequel.js";
import { buildCompactHandoff } from "./handoff-format.js";
import { chooseLayers, defaults, KEY, activeBranchId } from "./model.js";
import { estimateTokensConservative } from "./entity-registry.js";
import { canSpeakerKnowWithSources } from "./epistemic.js";
import { recallNaturalMemories } from "./recall.js";
import { journalPresence } from "./group-presence.js";
import { hasSecrets, evaluateSecretAccess, computeSecretScopeHash, collectAllRestrictedSourceIds, isItemBlockedBySecrets } from "./secrets.js";

import { RECALL_KEY, assembleDualZones, normalizeStablePrefix, splitCandidates, splitDualZoneBudget } from "./cache-split.js";

const messageId = m => m?.extra?.storyJournalId;

// coreChat may omit hidden messages, expand tools or rewrite prompt text.
// Resolve its last identifiable message in live coordinates, never by ordinal.
export function resolveInterceptorPolicy(type, chatArg, liveChat) {
  const dryRun = type === "dry_run" || type?.dryRun === true;
  const kind = dryRun ? "dry_run" : type ?? "normal";
  const policy = {
    type: kind, dryRun, clear: kind === "quiet" || kind === "impersonate",
    allowSideEffects: kind === "normal" || kind === "group_chat",
    floorLimit: Infinity,
  };
  if (kind !== "regenerate" && kind !== "swipe") return policy;
  const live = Array.isArray(liveChat) ? liveChat : [];
  const request = Array.isArray(chatArg) ? chatArg : live;
  policy.floorLimit = 0;
  if (!request.length || !live.length) return policy;
  const ids = new Map();
  for (let i = 0; i < live.length; i++) {
    const id = messageId(live[i]);
    if (id) ids.set(id, ids.has(id) ? -1 : i);
  }
  let fingerprints;
  const fingerprint = m => (m?.is_user ? "u" : "a") + m?.mes;
  for (let i = request.length - 1; i >= 0; i--) {
    const m = request[i], id = messageId(m);
    if (!id && !m?.mes) continue;
    if (!id && !fingerprints) {
      fingerprints = new Map();
      for (let k = 0; k < live.length; k++) {
        const key = fingerprint(live[k]);
        fingerprints.set(key, fingerprints.has(key) ? -1 : k);
      }
    }
    const index = id ? ids.get(id) : fingerprints.get(fingerprint(m));
    if (index == null || index < 0) continue;
    const target = index === live.length - 1;
    // A transformed predecessor is still a valid anchor when the target is gone.
    const omit = !String(m?.mes ?? "").trim() || (target && (!live[index].is_user || m.mes !== live[index].mes));
    policy.floorLimit = index + (omit ? 0 : 1);
    break;
  }
  return policy;
}

export function filterRecordsForInterceptorChat(records, policy, chatArg) {
  if (policy.clear) return [];
  if (!Number.isFinite(policy.floorLimit)) return records;
  if (Array.isArray(chatArg) && !chatArg.length) return [];
  return records.filter(r => (r.floorEnd ?? r.floorRange?.[1] ?? r.index ?? r.floor ?? -1) < policy.floorLimit &&
    !r.sourceFloors?.some(f => f >= policy.floorLimit));
}

export function interceptorView(j, policy, chatArg) {
  const c = j.context();
  const view = Object.create(j);
  if (Object.hasOwn(j, "activeSpeaker")) view.activeSpeaker = j.activeSpeaker;
  view.db = { ...j.db, settings: { ...j.db.settings } };
  if (policy.type === "continue") view.db.settings.window = Math.max(1, Number(view.db.settings.window) || 0);
  if (!Number.isFinite(policy.floorLimit)) return view;
  const chat = (c.chat ?? []).slice(0, policy.floorLimit);
  view.context = () => ({ ...c, chat });
  view.src = j.src.filter(s => s.index < policy.floorLimit);
  const allowed = new Set(view.src.filter(s => {
    const m = chat[s.index];
    return m && (!messageId(m) || messageId(m) === s.id) && (s.raw == null || s.raw === m.mes);
  }).map(s => s.id));
  const filter = rows => filterRecordsForInterceptorChat(rows ?? [], policy, chatArg);
  view.db.records = filter(j.db.records).filter(r =>
    (!r.sourceId || allowed.has(r.sourceId)) && (r.sourceIds ?? []).every(id => allowed.has(id)));
  const kept = new Set(view.db.records.map(r => r.id));
  // Rebuild derived recall items from the projected records only.
  delete view.db.allRecallableItems;
  for (const key of ["archives", "events", "anniversaries"]) {
    view.db[key] = filter(j.db[key]).filter(r => (r.sources ?? []).every(ref => kept.has(ref.id ?? ref)));
  }
  return view;
}

function fnvMixStr(h, value) {
  if (value === undefined || value === null || value === "") return h;
  const s = typeof value === "string" ? value : String(value);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h;
}

function fnvMixInt(h, n) {
  h ^= (n | 0) & 0xffff;
  h = Math.imul(h, 0x01000193);
  h ^= ((n | 0) >>> 16) & 0xffff;
  return Math.imul(h, 0x01000193);
}

function fnvMixList(h, list) {
  if (!Array.isArray(list)) return fnvMixInt(h, 0);
  h = fnvMixInt(h, 1);
  h = fnvMixInt(h, list.length);
  for (let i = 0; i < list.length; i++) {
    const v = list[i];
    h = typeof v === "number" ? fnvMixInt(h, v) : fnvMixStr(h, v);
  }
  return h;
}

function digestCollection(h, list) {
  if (!Array.isArray(list)) return fnvMixInt(h, 0);
  h = fnvMixInt(h, list.length);
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    if (!x) continue;
    h = fnvMixStr(h, x.id);
    h = fnvMixInt(h, x.revision ?? 0);
    h = fnvMixInt(h, x.updatedAt ?? 0);
    h = fnvMixInt(
      h,
      (x.valid === false ? 0 : 1) |
        (x.retired ? 2 : 0) |
        (x.displayOnly ? 4 : 0) |
        (x.epistemic?.legacyUnverifiedEpistemic ? 0x10 : 0) |
        (x.epistemic?.restricted ? 0x20 : 0) |
        (x.restricted ? 0x40 : 0) |
        (x.dirty ? 0x80 : 0) |
        (x.resolution?.evidenceInvalid ? 0x100 : 0),
    );
    h = fnvMixStr(h, x.date?.value);
    h = fnvMixStr(h, x.occurredDate);
    h = fnvMixStr(h, x.factKind);
    h = fnvMixStr(h, x.epistemic?.factKind);
    h = fnvMixStr(h, x.sourceState);
    h = fnvMixStr(h, x.scopeKind);
    h = fnvMixStr(h, x.scopeKey);
    h = fnvMixStr(h, x.dirtyReason);
    h = x.epistemic && Object.hasOwn(x.epistemic, "knownBy")
      ? fnvMixList(h, x.epistemic.knownBy)
      : fnvMixInt(h, -1);
    h = Object.hasOwn(x, "knownBy")
      ? fnvMixList(h, x.knownBy)
      : fnvMixInt(h, -1);
    h = fnvMixList(h, x.epistemic?.participants);
    h = fnvMixList(h, x.participants);
    h = fnvMixList(h, x.dirtyFloors);
    h = fnvMixList(h, x.dirtyRecordIds);
    h = fnvMixStr(h, x.resolution?.status);
    h = fnvMixInt(h, x.resolution?.resolvedFloor ?? -1);
    if (typeof x.text === "string" && x.text.length) {
      const len = x.text.length;
      h = fnvMixInt(h, len);
      const end1 = Math.min(len, 12);
      for (let k = 0; k < end1; k++) {
        h ^= x.text.charCodeAt(k);
        h = Math.imul(h, 0x01000193);
      }
      if (len > 12) {
        const mid = len >> 1;
        const midEnd = Math.min(len, mid + 8);
        for (let k = mid; k < midEnd; k++) {
          h ^= x.text.charCodeAt(k);
          h = Math.imul(h, 0x01000193);
        }
        const tailStart = Math.max(midEnd, len - 12);
        for (let k = tailStart; k < len; k++) {
          h ^= x.text.charCodeAt(k);
          h = Math.imul(h, 0x01000193);
        }
      }
    }
  }
  return h;
}

export function planScope(j) {
  const c = j.context?.();
  const s = j.db?.settings;
  const { activeSpeaker, isGroupChat, groupId } = journalPresence(j, c);
  return {
    owner: j.owner,
    epoch: j.epoch,
    bookId: j.db.bookId,
    branchId: activeBranchId(j.db),
    window: s.window,
    revision: j.db.revision,
    activeSpeaker,
    isGroupChat,
    groupId,
  };
}

// Preserve the full source check at both asynchronous delivery boundaries.
const sourceDigests = new WeakMap();
function digestSources(seed, src) {
  const old = sourceDigests.get(src);
  if (old?.seed === seed && old.ids.length === src.length) {
    let i = 0;
    for (; i < src.length; i++) {
      const s = src[i];
      if (old.ids[i] !== s?.id || old.hashes[i] !== s?.hash ||
          old.flags[i] !== (s ? ((s.index ?? i) << 1) | (s.system ? 1 : 0) : -1)) break;
    }
    if (i === src.length) return old.digest;
  }
  const ids = [], hashes = [], flags = new Int32Array(src.length);
  let digest = fnvMixInt(seed, src.length);
  for (let i = 0; i < src.length; i++) {
    const s = src[i];
    ids.push(s?.id);
    hashes.push(s?.hash);
    flags[i] = s ? ((s.index ?? i) << 1) | (s.system ? 1 : 0) : -1;
    if (!s) continue;
    digest = fnvMixStr(digest, s.id);
    digest = fnvMixStr(digest, s.hash);
    digest = fnvMixInt(digest, flags[i]);
  }
  sourceDigests.set(src, { seed, ids, hashes, flags, digest });
  return digest;
}

export function planKey(j) {
  const { settings, records, archives, events, anniversaries, errata } = j.db;
  const scope = planScope(j);
  let h = 0x811c9dc5;
  h = digestCollection(h, records);
  h = digestCollection(h, archives);
  h = digestCollection(h, events);
  h = digestCollection(h, anniversaries);
  if (errata && typeof errata === "object") {
    const keys = Object.keys(errata).sort();
    h = fnvMixInt(h, keys.length);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const e = errata[k];
      h = fnvMixStr(h, k);
      h = fnvMixInt(h, e?.revision ?? 0);
      h = fnvMixInt(h, e?.updatedAt ?? 0);
    }
  }
  h = fnvMixInt(h, settings?.compactHandoff ? 1 : 0);
  h = fnvMixInt(h, settings?.cacheSplitMode === true ? 1 : 0);
  h = fnvMixStr(h, settings?.cacheFreezeStep);
  const src = Array.isArray(j.src) ? j.src : [];
  h = digestSources(h, src);
  if (settings?.cacheSplitMode === true) {
    // Recheck live bytes too when the host edits a floor while tokenization is pending.
    const chat = j.context()?.chat ?? [];
    h = fnvMixInt(h, chat.length);
    for (const x of src) {
      const live = chat[x?.index];
      h = fnvMixStr(h, messageId(live));
      if (live?.mes !== x?.raw) h = fnvMixStr(fnvMixInt(h, x?.index), live?.mes);
    }
    for (const r of records ?? []) {
      h = fnvMixStr(h, r.text);
      for (const ref of r.sourceRefs ?? []) h = fnvMixStr(fnvMixStr(h, ref.id), ref.hash);
      h = fnvMixList(h, r.sourceIds);
      h = fnvMixStr(h, r.branchId);
      h = fnvMixStr(h, r.bookId);
      h = fnvMixInt(h, r.pendingEvidence ? 1 : 0);
    }
  }
  const secHash = computeSecretScopeHash(j.db, scope.activeSpeaker, {
    isGroupChat: scope.isGroupChat,
    groupId: scope.groupId,
    branchId: scope.branchId,
  });
  if (secHash !== "s0") h = fnvMixStr(h, secHash);
  const digestHex = (h >>> 0).toString(16).padStart(8, "0");
  const baseKey = `${JSON.stringify([scope, settings])}|${digestHex}|r${records?.length ?? 0}a${archives?.length ?? 0}e${events?.length ?? 0}n${anniversaries?.length ?? 0}s${src.length}`;
  return secHash === "s0" ? baseKey : `${baseKey}|${secHash}`;
}

export async function contextPlan(j, available = null, explainPrequels = null) {
  const s = j.db.settings;
  const channel = s.deliveryMode === "note" ? "note"
    : s.deliveryMode === "world" ? "world"
    : s.injectMode === "macro" ? "macro" : "extensionPrompt";
  const placement = {
    channel, key: KEY, position: s.position, depth: s.depth, role: s.role,
  };

  const scope = planScope(j);
  const status = {scope,registered:false,sent:null,selected:false,segments:[],
    coveredSourceIds:[],uncoveredSourceIds:[],reasons:[]};
  const split = s.cacheSplitMode === true;
  const splitInfo = data => ({ enabled: true, recallKey: RECALL_KEY,
    zoneBDepth: Math.min(1, Math.max(0, Number(s.cacheRecallDepth ?? 1) || 0)),
    ...assembleDualZones({ ...scope, prevState: j.preview?.cacheSplit, ...data }) });
  const denied = scope.isGroupChat && !scope.activeSpeaker;
  if (j.isPluginDisabled?.() || denied) {
    if (denied) await prequelWarmup.warmup(j);
    const reason = denied ? "群聊说话人不可用" : "插件已停用";
    const all = [];
    for (let i = 0; i < j.src.length; i++) {
      const x = j.src[i];
      if (!x.isTrueSystem) all.push(x.id);
    }
    return {
      ...(split ? { cacheSplit: splitInfo({ watermark: null }) } : {}),
      ...status,uncoveredSourceIds:all,reasons:[reason],
      text: "", tokens: 0, chosen: [], omitted: [], sourceIds: [], capacity: null,
      emptyReason: s.inject ? reason : "注入关闭", ...placement,
    };
  }
  const c = j.context(), max = Number(c.maxContext);
  const configured = Number(s.budget);
  const budget = Number.isFinite(configured) && configured >= 0
    ? configured : defaults.budget;
  // The host owns its preset/output budget. Never subtract estimates from the
  // user's memory allocation; only a known, smaller context limit can cap it.
  const totalBudget = Number.isFinite(max) && max > 0 ? Math.min(budget, max) : budget;
  const limits = split && splitDualZoneBudget(totalBudget);
  const allowance = split ? limits.zoneB : totalBudget;
  const { activeSpeaker, isGroupChat } = scope;
  const secretsActive = hasSecrets(j.db);
  let secZoneA = null;
  let secZoneB = null;
  let filteredSecretSources = null;
  let restrictedSecretSources = null;
  if (secretsActive) {
    const liveSourceIds = new Set();
    const liveHashes = new Map();
    for (let i = 0; i < j.src.length; i++) {
      const x = j.src[i];
      if (!x?.id) continue;
      liveSourceIds.add(x.id);
      if (x.hash !== undefined) liveHashes.set(x.id, x.hash);
    }
    const disabledMembers = journalPresence(j, c).mutedMembers ?? [];
    const atFloor = Array.isArray(c.chat) && c.chat.length ? c.chat.length - 1 : Infinity;
    const secBaseOpts = {
      viewerEntityId: activeSpeaker,
      atFloor,
      branchId: scope.branchId,
      isGroupChat,
      groupId: scope.groupId,
      disabledMembers,
      liveSourceIds,
      liveHashes,
    };
    secZoneA = evaluateSecretAccess(j.db, { ...secBaseOpts, channel: "prompt_zone_a" });
    secZoneB = evaluateSecretAccess(j.db, { ...secBaseOpts, channel: "prompt_zone_b" });
    filteredSecretSources = new Set([
      ...secZoneA.filteredSourceIds,
      ...secZoneB.filteredSourceIds,
    ]);
    restrictedSecretSources = collectAllRestrictedSourceIds(j.db);
  }
  const warming = s.inject && allowance > 0 ? prequelWarmup.warmup(j) : null;
  const selected = {
    ...j.db,
    ...(secretsActive && Array.isArray(j.db.records)
      ? { records: j.db.records.filter(r => !isItemBlockedBySecrets(r, j.db, secZoneB)) }
      : {}),
    activeSpeaker,
    failClosedOnMissingSpeaker: isGroupChat,
    // A legacy standalone month may be read in a local selection preview only.
    requireCompleteSources: true,
    settings: {
      ...s,
      budget: allowance,
      injectFloors: true,
      injectMonths: true,
      injectYears: true,
      injectEvents: true,
      anniversaryInject: true,
    },
  };
  const zones = split && splitCandidates(selected, j.src, { ...scope, chat: c.chat });
  if (split && secretsActive && restrictedSecretSources.size > 0) {
    zones.baseline.records = zones.baseline.records.filter(r => {
      if (r?.secretId || (Array.isArray(r?.secretIds) && r.secretIds.length)) return false;
      if (r?.sourceId && restrictedSecretSources.has(r.sourceId)) return false;
      if (Array.isArray(r?.sourceIds) && r.sourceIds.some(id => restrictedSecretSources.has(id))) return false;
      if (Array.isArray(r?.sourceRefs) && r.sourceRefs.some(ref => ref?.id && restrictedSecretSources.has(ref.id))) return false;
      return true;
    });
  }
  const count = t => c.getTokenCountAsync(t);
  const empty = () => ({ text: "", tokens: 0, segments: [], chosen: [], sourceIds: [], omitted: [] });
  let base;
  if (split) {
    zones.baseline.settings.budget = limits.zoneA;
    base = limits.zoneA && zones.baseline.records.length
      ? await chooseLayers(zones.baseline, j.src, count, available, zones.recallDb) : empty();
    base.text = normalizeStablePrefix(base.text);
    base.tokens = base.text ? await count(base.text) : 0;
    if (!base.text || !Number.isFinite(base.tokens) || base.tokens < 0 || base.tokens > limits.zoneA)
      base = empty();
  }
  let plan;
  if (!split) plan = await chooseLayers(selected, j.src, count, available, j.db);
  else if (limits.zoneB && (zones.dynamic.records.length || zones.dynamic.anniversaries.length))
    plan = await chooseLayers(zones.dynamic, j.src, count, available, zones.recallDb);
  else plan = empty();
  // 零浪费弹性自然回忆补充：兼容已有 entityRegistry 与内存只读合并的宿主角色/记录结构化实体
  let recalls = [];
  let recallTokens = 0;
  let finalText = plan.text;
  let finalTokens = plan.tokens;
  if (!split && s.compactHandoff === true && finalText) {
    const byId = new Map();
    for (const col of [j.db.records, j.db.archives, j.db.events, j.db.anniversaries]) {
      for (const item of col ?? []) if (item?.id) byId.set(item.id, item);
    }
    const chosenItems = (plan.chosen ?? []).map((id) => byId.get(id)).filter(Boolean);
    if (chosenItems.length) {
      const compact = buildCompactHandoff({
        journal: chosenItems,
        isGroupChat,
        ...(activeSpeaker ? { activeSpeakerId: activeSpeaker } : {}),
      });
      if (compact) {
        const measured = await c.getTokenCountAsync(compact);
        if (Number.isFinite(measured) && measured <= allowance) {
          finalText = compact;
          finalTokens = measured;
        }
      }
    }
  }
  const persistedRegistry = Array.isArray(j.db.entityRegistry?.items)
    ? j.db.entityRegistry.items
    : [];
  const runtimeHosts = Array.isArray(j.runtimeHostEntities)
    ? j.runtimeHostEntities.map((ch) => ({
        id: `char:${ch.avatarKey}`,
        kind: "person",
        name: ch.name,
        avatarKey: ch.avatarKey,
        roleTags: ch.roleTags ?? ["card"],
      }))
    : [];
  const registryMap = new Map();
  for (const e of [...persistedRegistry, ...runtimeHosts]) {
    if (e?.id && !registryMap.has(e.id)) registryMap.set(e.id, e);
  }
  const registryItems = [...registryMap.values()];
  if (registryItems.length > 0 && allowance > 0 && s.inject) {
    const deliveredFloors = new Set();
    for (const seg of split ? [...base.segments, ...(plan.segments ?? [])] : plan.segments ?? []) {
      for (const [a, b] of seg.ranges ?? []) {
        for (let f = a; f <= b; f++) deliveredFloors.add(f);
      }
    }
    const recordsById = new Map();
    for (const rec of j.db.records ?? []) {
      if (rec?.id && !rec.displayOnly && rec.valid !== false) recordsById.set(rec.id, rec);
    }
    const rawHits = recallNaturalMemories({
      db: split ? zones.recallDb : j.db,
      chat: Array.isArray(c.chat) ? c.chat : [],
      alreadyDeliveredFloors: deliveredFloors,
      maxResults: 3,
      activeSpeakers: activeSpeaker ? [activeSpeaker] : null,
      failClosedOnMissingSpeaker: isGroupChat,
      entityRegistry: registryItems,
    }).filter((hit) => {
      const target = hit.item?.raw ?? hit.item;
      if (target?.displayOnly === true) return false;
      if (secretsActive && isItemBlockedBySecrets(target, j.db, secZoneB)) return false;
      return canSpeakerKnowWithSources(target, activeSpeaker, recordsById, {
        failClosedOnMissingSpeaker: isGroupChat,
      });
    });
    const remBudget = Math.max(0, allowance - plan.tokens);
    const recallCap = Math.min(Math.floor(totalBudget * 0.25), remBudget);
    const chosenLines = [];
    for (const hit of rawHits) {
      const line = String(hit.item?.text ?? "").trim();
      if (!line) continue;
      const safeLine = line.replace(/<\/?recalled_memories\b[^>]*>/gi, (m) =>
        m.replace(/</g, "&lt;").replace(/>/g, "&gt;"),
      );
      const nextLines = [...chosenLines, safeLine];
      const nextBlock = `<recalled_memories>\n${nextLines.join("\n")}\n</recalled_memories>`;
      const blockCost = estimateTokensConservative(nextBlock);
      if (blockCost > recallCap) continue;
      const nextFull = plan.text ? `${plan.text}\n${nextBlock}` : nextBlock;
      const measuredTotal = await c.getTokenCountAsync(nextFull);
      if (!Number.isFinite(measuredTotal) || measuredTotal > allowance) continue;
      recalls.push(hit.item);
      chosenLines.push(safeLine);
      finalText = nextFull;
      finalTokens = measuredTotal;
      recallTokens = Math.max(0, measuredTotal - plan.tokens);
    }
  }
  if (secretsActive && s.inject && allowance > 0 && secZoneB?.allowed?.length) {
    for (const item of secZoneB.allowed) {
      if (item?.restricted === false) continue;
      const line = String(item?.text ?? "").trim();
      if (!line) continue;
      const nextText = finalText ? `${finalText}\n${line}` : line;
      const measured = await count(nextText);
      if (!Number.isFinite(measured) || measured > allowance) continue;
      finalText = nextText;
      finalTokens = measured;
    }
  }
  const past = warming && await warming;
  if (past?.length) {
    const chosen = new Set(split ? [...base.chosen, ...plan.chosen] : plan.chosen);
    const currentLayers = [j.db.records, j.db.archives, j.db.events]
      .flatMap(rows => (rows ?? []).filter(r => r.factHash && chosen.has(r.id)));
    const section = await buildPrequelPromptSection({
      prequelRecords: past, allowance, activeSpeaker, isGroupChat,
      currentText: finalText, currentTokens: finalTokens, currentLayers,
      getTokenCountAsync: t => c.getTokenCountAsync(t),
    });
    if (section) {
      const joined = finalText ? finalText + "\n" + section : section;
      const total = await c.getTokenCountAsync(joined);
      if (prequelWarmup.isCurrent(j, past) && JSON.stringify(scope) === JSON.stringify(planScope(j)) &&
          Number.isFinite(total) && total >= 0 && total <= allowance) {
        if (explainPrequels) plan.prequels = explainPrequels(past, section, {
          activeSpeaker, isGroupChat, allowance, currentLayers, currentTokens: finalTokens,
        });
        finalText = joined;
        finalTokens = total;
      }
    }
  }
  if (split) {
    // The host counts two prompts separately. Check the joined preview as well.
    const joined = [base.text, finalText].filter(Boolean).join("\n");
    const cost = finalText ? await count(finalText) : 0;
    const merged = base.text && finalText ? await count(joined) : base.tokens + cost;
    if (!Number.isFinite(cost) || cost < 0 || cost > limits.zoneB ||
        !Number.isFinite(merged) || merged < 0 || merged > totalBudget) {
      plan = empty();
      recalls = [];
      recallTokens = 0;
      finalText = "";
      finalTokens = base.tokens;
    } else finalTokens = Math.max(merged, base.tokens + cost);
    plan.cacheSplit = splitInfo({ stableText: base.text, privateText: finalText, watermark: zones.watermark });
    finalText = [base.text, plan.cacheSplit.zoneBText].filter(Boolean).join("\n");
    for (const k of ["chosen", "segments", "sourceIds", "omitted"])
      plan[k] = [...(base[k] ?? []), ...(plan[k] ?? [])];
  }
  const coveredSourceIds = filteredSecretSources && filteredSecretSources.size > 0
    ? (plan.sourceIds ?? []).filter(id => !filteredSecretSources.has(id))
    : plan.sourceIds;
  const covered = new Set(coveredSourceIds);
  const uncoveredSourceIds = [];
  for (let i = 0; i < j.src.length; i++) {
    const x = j.src[i];
    if (!x.isTrueSystem && !covered.has(x.id)) uncoveredSourceIds.push(x.id);
  }
  const reasons = new Set(plan.omitted.map(x=>x.reason));
  if (!s.inject) reasons.add("注入关闭");
  if (!finalText && plan.emptyReason) reasons.add(plan.emptyReason);
  if (j.db.records.some(r=>r.displayOnly)) reasons.add("仅展示摘要不替代原文");
  if (j.db.records.some(r=>r.sourceState !== "complete")) reasons.add("来源未核实");
  return {
    ...status,...plan, text: finalText, tokens: finalTokens, recalls, recallTokens, ...placement,selected:!!finalText,
    coveredSourceIds,
    uncoveredSourceIds,
    ...(secretsActive ? {
      secretFilteredCount: secZoneB?.filteredCount ?? 0,
      secretFilteredSourceIds: [...filteredSecretSources],
      secretScopeHash: secZoneB?.scopeHash ?? "s0",
    } : {}),
    reasons:[...reasons],
    emptyReason: finalText ? "" : allowance === 0
      ? "记忆预算设为 0，请在设置中增加预算" : plan.emptyReason || "没有可用的记忆文本",
    capacity: {
      contextLimit: Number.isFinite(max) && max > 0 ? max : null,
      configuredBudget: budget,
      availableForMemory: totalBudget,
      label: totalBudget < budget ? "记忆预算受宿主上下文上限限制" : "使用显式记忆预算；不扣减预设估算",
    },
  };
}
