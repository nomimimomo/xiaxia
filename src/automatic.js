import {
  activeBranchId,
  isTurnArchived,
  makeCompositeKey,
  slidingWindowState,
} from "./model.js";

// v1.2 RP Turn-Based Sliding Window Rolling Summary (Auto "摘要" Pipeline):
// - Only automatic progression / sliding window rolling uses the "摘要" (floor) pipeline.
// - Turn unit: Floor 0 (opening) is 1 standalone turn; afterwards [preceding userinput + following char]
//   is 1 turn, or a standalone char if no preceding userinput; manual summary floors are skipped.
// - Keeps the most recent N complete RP turns as full raw text without summarizing them.
// - When a new turn completes and pushes older turn(s) out of window N, only the oldest unarchived
//   turn(s) that slid out are summarized one-by-one, bound by compositeKey (sourceId::contentVersion::branchId).
// - Roll/swipe on recent floors never re-summarizes already archived history.
// - Disabled plugin mode immediately no-ops without touching chat or invoking models.
export async function summarizeCompleted(j, ids) {
  if (
    j.isPluginDisabled?.() ||
    j.db?.settings.pluginDisabled ||
    j.db?.settings.summaryMode !== "auto" ||
    j.isMainGenerating?.() ||
    j.generation ||
    j.busy ||
    !ids?.length
  )
    return;
  const epoch = j.epoch;
  await j.refresh();
  const branchId = activeBranchId(j.db);
  const assistant = j.src.filter(
    (s) => ids.includes(s.id) && !s.isTrueSystem && !s.user && !s.manualSummary,
  );
  if (!assistant.length) return;

  const win = slidingWindowState(j.db, j.src);
  const slidOut = win.slidOutPendingTurns ?? [];
  if (!slidOut.length) return;

  // Each completed assistant reply represents 1 newly completed RP turn -> advance by matching slot count.
  // When window === 0, allow summarizing all slid-out turns (e.g., opening + first reply).
  const budgetSlots =
    win.windowSize === 0 ? slidOut.length : Math.max(1, assistant.length);
  const targets = slidOut.slice(0, budgetSlots);

  for (const turn of targets) {
    if (
      epoch !== j.epoch ||
      j.isPluginDisabled?.() ||
      j.db.settings.summaryMode !== "auto"
    )
      break;
    const compositeKey =
      turn.compositeKey ??
      makeCompositeKey(turn.primary.id, turn.contentVersion, branchId);
    if (isTurnArchived(j.db, turn, branchId)) continue;
    j.db.settings.autoAttempts ??= {};
    if (
      j.db.settings.autoAttempts[compositeKey] === true ||
      j.db.settings.autoAttempts[turn.primary.id] === turn.contentVersion
    )
      continue;
    j.db.settings.autoAttempts[compositeKey] = true;
    const keepKeys = new Set(
      (win.turns ?? [])
        .slice(-120)
        .map((t) => makeCompositeKey(t.primary.id, t.contentVersion, branchId)),
    );
    const keepIds = new Set((win.turns ?? []).slice(-120).map((t) => t.primary.id));
    for (const key of Object.keys(j.db.settings.autoAttempts)) {
      if (!keepKeys.has(key) && !keepIds.has(key))
        delete j.db.settings.autoAttempts[key];
    }
    await j.save();
    await j.batch(turn.startIndex, turn.endIndex, true, false, {
      trigger: "auto",
      promptKind: "floor",
    });
  }
}
