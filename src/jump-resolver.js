import { blockedArchive } from "./epistemic-partition.js";

const isFloor = value => Number.isSafeInteger(value) && value >= 0;
const first = e => e.floorRange?.[0] ?? e.index ?? e.startMesId;
const eligible = e => e && e.valid !== false && !e.retired && !e.displayOnly &&
  !blockedArchive(e) && e.knownBy?.length !== 0 && e.epistemic?.knownBy?.length !== 0;

// The caller supplies the current speaker's filterAuthorizedEntries result.
export function resolveFloorToEntries(authorizedEntries, mesId) {
  if (!isFloor(mesId)) return [];
  return authorizedEntries.filter(e => {
    if (!eligible(e)) return false;
    const start = first(e);
    const end = e.floorRange?.[1] ?? (e.index == null ? e.endMesId : undefined) ?? start;
    return isFloor(start) && isFloor(end) && start <= mesId && mesId <= end;
  });
}

export function resolveEntryToFloor(entry, { loadedMinMesId, loadedMaxMesId, externalHiddenSet } = {}) {
  const mesId = eligible(entry) ? first(entry) : null;
  if (!isFloor(mesId)) return {status:"INVALID_ENTRY", mesId:null};
  if (externalHiddenSet?.has(mesId) || externalHiddenSet?.has(String(mesId)))
    return {status:"EXTERNALLY_HIDDEN", mesId};
  if (!isFloor(loadedMinMesId) || !isFloor(loadedMaxMesId) || mesId < loadedMinMesId || mesId > loadedMaxMesId)
    return {status:"NOT_LOADED_IN_DOM", mesId};
  return {status:"READY_TO_SCROLL", mesId};
}
