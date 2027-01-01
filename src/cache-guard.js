import { resolveGroupPresenceAndSpeaker } from "./group-presence.js";

// Advisory only. An unknown limit cannot support a pressure warning.
export function evaluateContextWatermark(estimatedTokens, contextLimit, reservedReplyTokens = 0) {
  const positive = n => Number.isFinite(n) && n > 0 ? n : 0;
  const limit = positive(contextLimit);
  const usageRatio = limit ? positive(estimatedTokens) / Math.max(1, limit - positive(reservedReplyTokens)) : 0;
  return { usageRatio, level: usageRatio >= 0.8 ? "critical" : usageRatio >= 0.75 ? "warn" : "ok" };
}

// Staircase idea inspired by ST-Message-Chunker (MIT). Only propose a boundary.
// A hard token ceiling takes precedence over the preferred tail length.
export function computeSafeChunkCut(promptMessages, {
  minKeep = 4, chunkStep = 10, maxTokens = Infinity,
  estimateTokens = m => Math.ceil(String(m?.content ?? m?.mes ?? "").length / 4),
} = {}) {
  const n = promptMessages.length;
  const step = Number.isSafeInteger(chunkStep) && chunkStep > 0 ? chunkStep : 10;
  const keep = Number.isSafeInteger(minKeep) && minKeep >= 0 ? minKeep : 4;
  let cutIdx = Math.floor(Math.max(0, n - keep) / step) * step;
  if (Number.isFinite(maxTokens)) {
    let total = 0;
    for (let i = n - 1; i >= cutIdx; i--) {
      total += Math.max(0, estimateTokens(promptMessages[i]));
      if (!Number.isFinite(total) || total > maxTokens) {
        cutIdx = Math.min(n, Math.ceil((i + 1) / step) * step);
        break;
      }
    }
  }
  const proposed = cutIdx;
  if (promptMessages[cutIdx]?.role === "tool") {
    let start = cutIdx;
    while (start && promptMessages[start - 1]?.role === "tool") start--;
    const caller = promptMessages[start - 1];
    if (caller?.role === "assistant" && caller.tool_calls?.length) {
      while (promptMessages[cutIdx]?.role === "tool") cutIdx++;
    }
  }
  return { cutIdx, toolPairAdjusted: cutIdx !== proposed, droppedCount: cutIdx };
}

// Prefer dropping a complete tool block. If the protected tail overlaps
// the block, retain the caller and every parallel response instead.
export function alignCutBeyondOrphanTools(messages, rawCut, cachingAtDepth = -1, minKeep = 4) {
  const keep = Number.isSafeInteger(minKeep) && minKeep >= 0 ? minKeep : 4;
  const depth = Number.isSafeInteger(cachingAtDepth) && cachingAtDepth >= 0 ? cachingAtDepth + 2 : 0;
  const limit = Math.max(0, messages.length - Math.max(keep, depth));
  let cut = Number.isSafeInteger(rawCut) ? Math.max(0, Math.min(rawCut, limit)) : 0;
  if (!cut) return 0;
  const caller = i => messages[i]?.role === "assistant" && messages[i].tool_calls?.length;
  if (messages[cut]?.role === "tool") {
    let end = cut;
    while (end < limit && messages[end]?.role === "tool") end++;
    if (messages[end]?.role !== "tool") return end;
    while (cut && messages[cut]?.role === "tool") cut--;
  }
  while (cut && caller(cut - 1)) cut--;
  return cut;
}

export function outletPosition(context) {
  const key = context?.world_info_position?.outlet;
  return Number.isSafeInteger(key) && key >= 0 ? key : null;
}

export function probeNamedOutlets(context, outletName = "SJ_Stable") {
  const outletPositionKey = outletPosition(context);
  const name = typeof outletName === "string" ? outletName : "";
  const target = name.trim().toLowerCase();
  const misplacements = [];
  let nameValid = !!target && name === name.trim() && (target !== "sj_stable" || name === "SJ_Stable");
  function scan(zone, value) {
    if (!target || typeof value !== "string") return;
    for (const match of value.matchAll(/\{\{\s*outlet::([^{}]*)\}\}/gi)) {
      if (match[1].trim().toLowerCase() !== target) continue;
      const mismatch = match[1] !== name;
      if (mismatch) nameValid = false;
      misplacements.push({ zone, reason: mismatch ? "name-case-or-whitespace" : "forbidden-outlet-macro" });
    }
  }
  const card = context?.characters?.[context.characterId] ?? context?.character ?? context?.characterCard;
  for (const field of ["description", "personality", "scenario"]) {
    scan("character." + field, card?.[field] ?? card?.data?.[field]);
  }
  scan("authorsNote", context?.authorsNote ?? context?.authorNote ?? context?.chatMetadata?.note_prompt);
  const bound = context?.boundWorldInfo ?? context?.worldInfo;
  const entries = context?.worldInfoEntries ?? context?.boundWorldInfoEntries ??
    (Array.isArray(bound) ? bound : bound?.entries);
  for (const entry of Object.values(entries ?? {})) scan("worldInfo", entry?.content);
  return { supported: outletPositionKey !== null, outletPositionKey, nameValid, misplacements };
}

// Direct callers may have a flat mute list instead of a host group object.
export function groupSpeaker(store, context, activeSpeaker) {
  const groupId = context?.groupId ?? store.groupId ?? 0;
  const groups = context?.groups ?? store.groups;
  const group = Array.isArray(groups) && groups.find(g => String(g?.id) === String(groupId));
  const muted = [group?.disabled_members, context?.disabledMembers, store.disabledMembers].filter(Array.isArray).flat();
  return resolveGroupPresenceAndSpeaker({ groupId, isGroupChat: true, activeSpeaker,
    characters: context?.characters ?? store.characters,
    groups: [{ id: groupId, members: group?.members, disabled_members: muted }],
  }).activeSpeaker;
}
