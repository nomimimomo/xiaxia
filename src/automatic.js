import {
  activeBranchId,
  makeCompositeKey,
  slidingWindowState,
} from "./model.js";

// v1.1 Fixed-length sliding window incremental rolling summary:
// - Keeps the most recent N floors as full raw text without summarizing them.
// - Whenever new floors arrive and push older floors out of window N, only the
//   oldest unarchived floor(s) that slid out of the window are summarized one-by-one.
// - Roll/swipe on recent floors never re-summarizes already archived history.
// - Failures are keyed by compositeKey (sourceId::contentVersion::branchId) and are
//   never retried automatically on reload, edit, or chat switch.
export async function summarizeCompleted(j, ids) {
  if (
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
    (s) => ids.includes(s.id) && !s.system && !s.user,
  );
  if (!assistant.length) return;

  // Determine how many new floors were added in this completed turn (assistant + adjacent user).
  const newIndexes = new Set(
    assistant.flatMap((s) => [
      s.index,
      ...(j.src[s.index - 1]?.user ? [s.index - 1] : []),
    ]),
  );
  const budgetSlots = Math.max(1, newIndexes.size);

  const win = slidingWindowState(j.db, j.src);
  if (!win.slidOutPending.length) return;

  const targets = win.slidOutPending.slice(0, budgetSlots);
  for (const source of targets) {
    if (epoch !== j.epoch || j.db.settings.summaryMode !== "auto") break;
    const compositeKey = makeCompositeKey(source.id, source.hash, branchId);
    if (
      j.db.records.some(
        (r) =>
          r.valid &&
          (r.branchId ?? "main") === branchId &&
          r.sourceId === source.id &&
          r.hash === source.hash,
      )
    )
      continue;
    j.db.settings.autoAttempts ??= {};
    if (
      j.db.settings.autoAttempts[compositeKey] === true ||
      j.db.settings.autoAttempts[source.id] === source.hash
    )
      continue;
    j.db.settings.autoAttempts[compositeKey] = true;
    const keepKeys = new Set(
      j.src
        .slice(-120)
        .map((s) => makeCompositeKey(s.id, s.hash, branchId)),
    );
    const keepIds = new Set(j.src.slice(-120).map((s) => s.id));
    for (const key of Object.keys(j.db.settings.autoAttempts)) {
      if (!keepKeys.has(key) && !keepIds.has(key))
        delete j.db.settings.autoAttempts[key];
    }
    await j.save();
    await j.batch(source.index, source.index, true);
  }
}
