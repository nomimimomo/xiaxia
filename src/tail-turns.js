import { buildRpTurns, isManualSummaryFloor } from "./model-core.js";
import { isUserInputSource } from "./new-date.js";

export function buildTailWindowTurns(db, src, windowSize, helpers = {}) {
  const ids = db?.settings?.excludedSourceIds;
  const excluded = new Set(ids ?? db?.settings?.excluded ?? []);
  const skip = helpers.isExcluded ?? (s => excluded.has(ids ? s.id : s.index));
  const manual = helpers.isManualSummaryFloor ?? isManualSummaryFloor;
  const input = helpers.isUserInputSource ?? isUserInputSource;
  const limit = Math.max(0, Math.trunc(windowSize) || 0);
  const visible = s => s && !s.isTrueSystem && !skip(s) && !manual(s);
  const primary = s => s.index === 0 || !(s.user || input(s));
  let start = src.length, count = 0;
  for (let i = src.length - 1; i >= 0; i--) {
    const s = src[i];
    if (!visible(s)) continue;
    if (primary(s) && count++ === limit) break;
    start = i;
  }
  const turns = buildRpTurns(db, src.slice(start));
  // Only consumers requesting absolute ordinals need a prefix count.
  let offset;
  if (start) for (const turn of turns) {
    const local = turn.turnIndex;
    Object.defineProperty(turn, "turnIndex", {
      configurable: true, enumerable: true,
      get() {
        if (offset === undefined) {
          offset = 0;
          for (let i = 0; i < start; i++)
            if (visible(src[i]) && primary(src[i])) offset++;
        }
        return offset + local;
      },
    });
  }
  return turns;
}
