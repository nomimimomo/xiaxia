import { estimateTokensConservative } from "./entity-registry.js";
import { floorScope, visibleFloor } from "./epistemic-partition.js";

const floor = t => t.mesId ?? t.startIndex ?? t.index;
const external = s => s.externalHidden || ((s.isHidden || s.hidden || s.is_system || s.system) &&
  !(s.hasJournalHiddenFlag || s.extra?.storyJournalHidden === true || s.owned));

export function planBackfillWaves(turns, options = {}) {
  const { order = "recent_first", tailOrder = "chronological",
    batchSize = 6, recentPriorityCount = 24 } = options;
  const size = Number.isInteger(batchSize) ? Math.max(1, Math.min(50, batchSize)) : 6;
  const blocked = new Set([...(options.summarizedIds ?? []), ...(options.archivedIds ?? []),
    ...(options.tombstonedIds ?? [])]);
  const ranges = [];
  for (const item of [...(options.quarantinedDrafts ?? []), ...(options.uncertainBatches ?? []),
    ...(options.skippedRanges ?? [])]) {
    // Stable keys take precedence over historical floor positions after a deletion.
    if (item == null) continue;
    const ids = Array.isArray(item.keys) && item.keys.length ? item.keys : item.turnIds ?? item.floorIds;
    if (ids?.length) for (const id of ids) blocked.add(id);
    else if (typeof item !== "object") blocked.add(item);
    else if (item.compositeKey != null || item.mesId != null || item.turnId != null)
      blocked.add(item.compositeKey ?? item.mesId ?? item.turnId);
    else ranges.push(item.floorRange ?? (Array.isArray(item) ? item :
      [item.start ?? item.startIndex, item.end ?? item.endIndex]));
  }
  const hidden = new Set(options.externalHiddenIds ?? []);
  const pending = [];
  const seen = new Set();
  for (const t of turns) {
    const id = floor(t);
    const sources = t.sources?.length ? t.sources : [t];
    let skip = false;
    for (const s of sources) {
      if (external(s)) hidden.add(floor(s) ?? id);
      if (hidden.has(floor(s) ?? id) || s.isTrueSystem) skip = true;
    }
    if (skip || !Number.isSafeInteger(id) || [t, ...sources].some(s => floorScope(s).scopeKind === "restricted" &&
        !visibleFloor(s, options.activeSpeaker)) ||
        seen.has(id) || t.summarized || t.isSummarized || t.archived || t.isArchived ||
        t.tombstone || t.tombstoned || t.isTombstoned || t.quarantined || t.uncertain || t.skipped ||
        ["done", "summarized", "archived", "tombstoned", "quarantined", "uncertain", "skipped"].includes(t.status) ||
        [t.compositeKey, t.id, id].some(key => key != null && blocked.has(key)) ||
        ranges.some(([a,b]) => a <= (t.endIndex ?? id) && b >= id)) continue;
    seen.add(id);
    pending.push(t);
  }
  const waves = [];
  function append(list, reverse) {
    for (let offset = 0; offset < list.length; offset += size) {
      const end = reverse ? list.length - offset : Math.min(list.length, offset + size);
      const chunk = list.slice(reverse ? Math.max(0, end - size) : offset, end);
      waves.push({ turnIds: chunk.map(floor), turns: chunk });
    }
  }
  const recent = order === "recent_first";
  const count = recent ? Math.max(0, Math.trunc(recentPriorityCount) || 0) : 0;
  const split = Math.max(0, pending.length - count);
  append(pending.slice(split), true);
  const priorityWaveCount = waves.length;
  append(pending.slice(0, split), recent && tailOrder === "reverse_waves");
  return { waves, totalPendingTurns: pending.length, externalHiddenCount: hidden.size,
    estimatedWaves: waves.length, priorityWaveCount };
}

export function estimateBackfillCost(waves, { maxCallsPerRun = 5, systemPromptTokens = 350,
  minOutputTokens = 80, maxOutputTokens = 200 } = {}) {
  const result = { waves: waves.length, turns: 0, minTokens: 0, maxTokens: 0,
    firstRunWaves: Math.min(waves.length, Math.max(0, Math.trunc(maxCallsPerRun))),
    firstRunMinTokens: 0, firstRunMaxTokens: 0 };
  waves.forEach(({ turns }, i) => {
    const input = turns.reduce((sum, t) => sum + estimateTokensConservative(
      t.text ?? t.raw ?? t.sources?.map(s => s.raw ?? s.text).join("\n")), systemPromptTokens);
    const min = input + turns.length * minOutputTokens;
    const max = input + turns.length * maxOutputTokens;
    result.turns += turns.length;
    result.minTokens += min;
    result.maxTokens += max;
    if (i < result.firstRunWaves) {
      result.firstRunMinTokens += min;
      result.firstRunMaxTokens += max;
    }
  });
  return result;
}

export function advanceBackfillBudget(state, usedCalls = 1) {
  const callsRemaining = Math.max(0, state.callsRemaining - Math.max(0, Math.trunc(usedCalls)));
  return { ...state, callsRemaining, ...(callsRemaining === 0 ? { pausedReason: "budget_cap" } : {}) };
}
