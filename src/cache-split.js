import { evaluateContextWatermark, probeNamedOutlets } from "./cache-guard.js";
import { activeBranchId } from "./model-core.js";
import { floorScope } from "./epistemic-partition.js";
import { resolveGroupPresenceAndSpeaker } from "./group-presence.js";
import { buildTailWindowTurns } from "./tail-turns.js";

export const RECALL_KEY = "storyJournal_z_recall";

export function normalizeStablePrefix(text) {
  return String(text ?? "").replace(/\r\n?/g, "\n")
    .replace(/\{\{\s*(?:time|date|datetime|weekday)\s*\}\}|\bunknown\b/gi, "").trim();
}

function mix(h, value) {
  const text = String(value);
  h = Math.imul(h ^ text.length, 16777619);
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

function partition(db, src, options) {
  const branchId = activeBranchId(db), owner = options.owner ?? db.owner ?? null;
  const bookId = db.bookId, settings = db.settings ?? {};
  const size = Number(options.chunkSize ?? settings.cacheFreezeStep);
  const step = Number.isSafeInteger(size) && size > 0 ? size : 10;
  const byId = new Map(), covered = new Set(), excluded = new Set(settings.excludedSourceIds);
  for (const x of src) if (x?.id) byId.set(x.id, byId.has(x.id) ? null : x);
  const records = (db.records ?? []).filter(r => {
    if (!r?.valid || r.dirty || r.pendingEvidence || r.displayOnly || r.imported ||
        r.branchId !== branchId || r.bookId !== bookId || r.sourceState !== "complete" ||
        !r.sourceIds?.length || r.sourceRefs?.length !== r.sourceIds.length) return false;
    if (!r.sourceIds.every((id, i) => {
      const x = byId.get(id), ref = r.sourceRefs[i];
      return x?.hash && !x.ambiguous && !x.isTrueSystem && ref?.id === id && ref.hash === x.hash && !excluded.has(id) &&
        (!options.chat || (x.index < options.chat.length &&
          (!options.chat[x.index]?.extra?.storyJournalId || options.chat[x.index].extra.storyJournalId === id) &&
          (x.raw == null || options.chat[x.index]?.mes === x.raw)));
    })) return false;
    for (const id of r.sourceIds) covered.add(id);
    return true;
  });
  let end = src.length;
  if (settings.window > 0) {
    const tail = buildTailWindowTurns(db, src, settings.window);
    end = tail[0]?.startIndex ?? tail.trailingUsers?.[0]?.index ?? end;
  }
  let n = 0;
  while (n < end && src[n]?.index === n && (src[n].isTrueSystem || covered.has(src[n].id))) n++;
  const frozenUpToFloor = n - n % step - 1;
  let hash = 2166136261;
  for (let i = 0; i <= frozenUpToFloor; i++) {
    const x = src[i];
    hash = mix(mix(mix(hash, x.id), x.hash), x.raw);
  }
  const scopeKey = JSON.stringify([owner, bookId, branchId, options.isGroupChat, options.groupId ?? null, step]);
  const watermark = { frozenUpToFloor, floorHash: hash.toString(16), branchId, owner, bookId, scopeKey };
  return { records, byId, watermark };
}

export function computeFreezeWatermark(db, src, options = {}) {
  return partition(db, src, options).watermark;
}

export function isWatermarkValid(prev, next) {
  return !!prev && !!next && ["scopeKey","owner","bookId","branchId","frozenUpToFloor","floorHash"]
    .every(k => prev[k] === next[k]);
}

export function splitDualZoneBudget(allowance) {
  const total = Number.isFinite(allowance) ? Math.max(0, Math.floor(allowance)) : 0;
  const zoneA = Math.floor(total * 0.75);
  return { zoneA, zoneB: total - zoneA };
}

export function assembleDualZones({ stableText, recallText, privateText, watermark, prevState,
  isGroupChat, activeSpeaker }) {
  const blocks = [];
  const zoneAText = normalizeStablePrefix(String(stableText ?? "").replace(
    /<recalled_memories\b[^>]*>[\s\S]*?(?:<\/recalled_memories>|$)/gi,
    block => { blocks.push(block); return ""; },
  ));
  const denied = isGroupChat && resolveGroupPresenceAndSpeaker({ isGroupChat, activeSpeaker }).failClosed;
  const zoneBText = denied ? "" : [privateText, ...blocks, recallText].filter(Boolean).join("\n");
  const stableHash = mix(2166136261, zoneAText).toString(16);
  const prefixHit = prevState?.stableHash === stableHash && prevState.zoneAText === zoneAText && isWatermarkValid(prevState.watermark, watermark);
  return { zoneAText, zoneBText, stableHash, prefixHit,
    prefixStreak: prefixHit ? (prevState.prefixStreak ?? 0) + 1 : 0, watermark };
}

// Rebuild candidates, never reuse prompt bytes or a recall index from a different scope.
export function splitCandidates(db, src, options) {
  const { records, byId, watermark } = partition(db, src, options);
  const stable = [], dynamic = [];
  for (const r of records) {
    const frozen = r.sourceIds.every(id => byId.get(id).index <= watermark.frozenUpToFloor);
    const publicRow = floorScope(r).scopeKind === "public" && !r.epistemic?.legacyUnverifiedEpistemic &&
      !r.knownBy?.length && !r.scopeKey?.startsWith?.("restricted:");
    (frozen && publicRow && !r.sources && !/<\/?recalled_memories\b/i.test(r.text)
      ? stable : dynamic).push(r);
  }
  const validIds = new Set(records.map(r => r.id));
  const stableIds = new Set(stable.map(r => r.id));
  const current = x => (!x.branchId || x.branchId === watermark.branchId) &&
    (!x.bookId || x.bookId === watermark.bookId) &&
    x.sources?.length && x.sources.every(ref => validIds.has(ref.id ?? ref));
  // Reconciliation updates derived validity in place. Keep the projected view local.
  const project = rows => rows.filter(current).map(row => ({ ...row }));
  const recallDb = { ...db, records, archives: project(db.archives), events: project(db.events),
    anniversaries: options.isGroupChat ? [] : project(db.anniversaries), allRecallableItems: undefined };
  const archives = recallDb.archives.filter(a => !a.dirty && !a.dirtyFloors?.length &&
    !a.dirtyRecordIds?.length && floorScope(a).scopeKind === "public" &&
    !a.epistemic?.legacyUnverifiedEpistemic && !/<\/?recalled_memories\b/i.test(a.text) &&
    a.sources.every(ref => stableIds.has(ref.id ?? ref)));
  return { watermark, recallDb,
    baseline: { ...db, records: stable, archives, events: [], anniversaries: [], errata: {},
      settings: { ...db.settings, window: 0 } },
    dynamic: { ...recallDb, records: dynamic } };
}

// Named outlets are diagnostic only. Never send a WI enum to setExtensionPrompt.
export function previewWatermark(c, plan, contextSize, settings) {
  try {
    const estimated = c.estimatedTokens ?? plan.tokens;
    const mark = evaluateContextWatermark(estimated, plan.capacity?.contextLimit ?? contextSize,
      c.reservedReplyTokens);
    if (settings.cacheSplitMode === true && settings.namedOutlets === true) {
      const probe = probeNamedOutlets(c, settings.outletName);
      mark.outletReady = probe.supported && probe.nameValid && !probe.misplacements.length;
    }
    return Object.freeze({ ...mark, memoryOnly: c.estimatedTokens == null });
  } catch {
    return Object.freeze({ ...evaluateContextWatermark(plan.tokens, contextSize), memoryOnly: true });
  }
}
