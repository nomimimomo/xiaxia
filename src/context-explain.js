import { activeBranchId } from "./model-core.js";
import { blockedArchive, visibleFloor } from "./epistemic-partition.js";
import { canSpeakerKnowWithSources, cleanPlaceholder } from "./epistemic.js";
import { resolveGroupPresenceAndSpeaker } from "./group-presence.js";
import { buildTailWindowTurns } from "./tail-turns.js";
import { estimateTokensConservative } from "./entity-registry.js";
import { escapeTagBoundary } from "./context-prequel.js";
import { claimKind, mergeWithPrequelBudget } from "./prequel.js";

export const REASON_LABELS = Object.freeze({
  EXCLUDED_RETIRED: "已停用", EXCLUDED_OTHER_BRANCH: "其他分支",
  EXCLUDED_DISPLAY_ONLY: "仅展示", EXCLUDED_EPISTEMIC_DENIED: "无知情权",
  EXCLUDED_BLOCKED_ARCHIVE: "归档受阻", EXCLUDED_NEAR_WINDOW: "近窗原文",
  EXCLUDED_ABSORBED_BY_ARCHIVE: "归档覆盖", INCLUDED_MAINLINE: "主线",
  INCLUDED_RECALL: "回忆", INCLUDED_PREQUEL: "前传", EXCLUDED_OVER_BUDGET: "预算不足",
});

const idOf = x => x?.raw?.id ?? x?.id ?? x;
const start = r => r.floorStart ?? r.floorRange?.[0] ?? r.index ?? r.floor ?? r.prequelFloor;
const end = r => r.floorEnd ?? r.floorRange?.[1] ?? start(r);

export function summarizeExplanation(entries) {
  const counts = {};
  for (const { reasonCode } of entries) counts[reasonCode] = (counts[reasonCode] ?? 0) + 1;
  return counts;
}

// The host plan contains the final, token-trimmed prequel section, not its IDs.
// Only inspect the permitted rows on a diagnostic request.
export function selectedPrequels(rows, section, { activeSpeaker, isGroupChat, allowance, currentLayers, currentTokens }) {
  const ranked = mergeWithPrequelBudget({
    prequelRecords: rows, activeSpeaker, failClosedOnMissingSpeaker: isGroupChat,
    totalTokenBudget: allowance, currentLayers: [{ tokens: currentTokens },
      ...currentLayers.map(r => ({ factHash: r.factHash, tokens: 0 }))],
  });
  let rest = section.slice(section.indexOf("\n") + 1);
  return ranked.filter(r => {
    const text = cleanPlaceholder(r.text ?? r.summary ?? r.content);
    const kind = claimKind(r) === "fact" ? "事实" : "非事实";
    const line = escapeTagBoundary("【" + kind + "】" + (cleanPlaceholder(r.period ?? r.occurredDate) ?? "") + " " + text) + "\n";
    if (!text || !rest.startsWith(line)) return false;
    rest = rest.slice(line.length);
    return true;
  });
}

export function explainContextSelection(db, src, plan, options = {}) {
  const settings = db.settings ?? {};
  const ctx = { groupId: db.groupId, isGroupChat: db.isGroupChat, ...plan.scope, ...options, ...(options.context ?? options.ctx) };
  const { activeSpeaker, isGroupChat, failClosed } = resolveGroupPresenceAndSpeaker(ctx, settings);
  const records = new Map((db.records ?? []).map(r => [r.id, r]));
  const archives = new Set(db.archives ?? []);
  const main = new Set((plan.chosen ?? []).map(idOf));
  const recall = new Set((plan.recalls ?? []).map(idOf));
  const past = new Set(), volumes = new Map();
  for (const item of plan.prequels ?? []) {
    const row = item?.raw ?? item;
    if (!row?.id) { past.add(idOf(item)); continue; }
    if (!volumes.has(row.refId)) volumes.set(row.refId, new Map());
    volumes.get(row.refId).set(row.id, row);
  }
  const absorbed = new Set();
  for (const a of archives) if (main.has(a.id) || recall.has(a.id))
    for (const ref of a.sources ?? []) absorbed.add(idOf(ref));

  const recent = new Set(), recentFloors = new Set();
  const windowSize = Number(plan.scope?.window ?? settings.window ?? 5);
  if (windowSize > 0) {
    const tail = buildTailWindowTurns(db, src, windowSize);
    for (const s of [...tail.flatMap(t => t.sources), ...(tail.trailingUsers ?? [])]) {
      recent.add(s.id);
      recentFloors.add(s.index);
    }
  }
  const near = r => recent.has(r.sourceId) || r.sourceIds?.some(id => recent.has(id)) ||
    (!r.sourceId && !r.sourceIds?.length && recentFloors.has(end(r)));
  const remaining = Math.max(0, (plan.capacity?.availableForMemory ?? settings.budget ?? 0) - (plan.tokens ?? 0));
  const candidates = [...records.values(), ...archives];
  const seen = new Set(candidates.map(r => r.id));
  for (const item of plan.recalls ?? []) {
    const r = item?.raw ?? item;
    if (r?.id && !seen.has(r.id)) {
      candidates.push(r);
      seen.add(r.id);
    }
  }
  // A volume may reuse a current-chat record ID. Keep its ancestry separate.
  const prequelRows = new Set();
  for (const volume of volumes.values()) for (const row of volume.values()) {
    if (!row.refId && !row.origin && seen.has(row.id)) past.add(row.id);
    else {
      candidates.push(row);
      prequelRows.add(row);
    }
  }
  return candidates.map(r => {
    const prequel = prequelRows.has(r);
    const sources = prequel ? volumes.get(r.refId) : records;
    const archive = archives.has(r);
    const refs = archive ? (r.sources ?? []).map(x => records.get(idOf(x))).filter(Boolean) : [];
    const entry = { id: r.id, floorStart: start(r) ?? null, floorEnd: end(r) ?? null };
    for (const ref of refs) {
      if (start(ref) != null && (entry.floorStart == null || start(ref) < entry.floorStart)) entry.floorStart = start(ref);
      if (end(ref) != null && (entry.floorEnd == null || end(ref) > entry.floorEnd)) entry.floorEnd = end(ref);
    }
    const reason = reasonCode => ({ ...entry, reasonCode });
    if (r.retired || r.valid === false) return reason("EXCLUDED_RETIRED");
    if (!prequel && r.branchId && r.branchId !== activeBranchId(db)) return reason("EXCLUDED_OTHER_BRANCH");
    if (r.displayOnly) return reason("EXCLUDED_DISPLAY_ONLY");
    if (failClosed || !canSpeakerKnowWithSources(r, activeSpeaker, sources, { failClosedOnMissingSpeaker: isGroupChat }) ||
        (isGroupChat && ((!archive || r.scopeKind === "restricted") && !visibleFloor(r, activeSpeaker) ||
          refs.some(x => !visibleFloor(x, activeSpeaker))))) {
      return { ...reason("EXCLUDED_EPISTEMIC_DENIED"), redacted: isGroupChat || options.redactEpistemic !== false };
    }
    if (archive && blockedArchive(r)) return reason("EXCLUDED_BLOCKED_ARCHIVE");
    if (!prequel && (near(r) || refs.some(near))) return reason("EXCLUDED_NEAR_WINDOW");
    if (!prequel && absorbed.has(r.id)) return reason("EXCLUDED_ABSORBED_BY_ARCHIVE");
    const tokens = estimateTokensConservative(String(r.text ?? r.summary ?? r.content ?? ""));
    const included = prequel ? "INCLUDED_PREQUEL" : main.has(r.id) ? "INCLUDED_MAINLINE" : recall.has(r.id) ? "INCLUDED_RECALL" :
      past.has(r.id) ? "INCLUDED_PREQUEL" : null;
    return included ? { ...reason(included), tokens } :
      { ...reason("EXCLUDED_OVER_BUDGET"), neededExtraTokens: Math.max(1, tokens - remaining) };
  });
}
