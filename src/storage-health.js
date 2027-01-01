const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function scanOrphanPrequels(metaList, activeRefSet, { graceMs = 7 * 86400_000, now = Date.now() } = {}) {
  const candidates = [];
  if (!Number.isFinite(now) || !Number.isFinite(graceMs) || graceMs < 0) return candidates;
  for (const { bundleId, byteSize, lastAccessedAt, wiBackupUid } of metaList) {
    if (!bundleId || activeRefSet.has(bundleId) || !Number.isSafeInteger(lastAccessedAt) ||
        lastAccessedAt < 0 || now - lastAccessedAt <= graceMs) continue;
    const hasWiBackup = Number.isSafeInteger(wiBackupUid) && wiBackupUid >= 0 ||
      typeof wiBackupUid === "string" && wiBackupUid.trim().length > 0;
    candidates.push({ bundleId, byteSize: count(byteSize), lastAccessedAt, hasWiBackup, defaultChecked: hasWiBackup });
  }
  return candidates;
}

export async function purgeOrphanPrequels(bundleIds, { getLatestActiveRefSet, deleteBundle, metaById }) {
  let deleted = 0, skippedActive = 0, freedBytes = 0;
  for (const id of new Set(bundleIds)) {
    const meta = metaById instanceof Map ? metaById.get(id) : Object.hasOwn(metaById, id) && metaById[id];
    if (!meta || (meta.bundleId != null && meta.bundleId !== id)) continue;
    if ((await getLatestActiveRefSet()).has(id)) {
      skippedActive++;
      continue;
    }
    if (await deleteBundle(id) === false) continue;
    deleted++;
    freedBytes += count(meta.byteSize);
  }
  return { deleted, skippedActive, freedBytes };
}

function backupCounts(value) {
  const total = count(value?.total);
  const backedUp = Math.min(total, count(value?.backedUp));
  return { total, backedUp, ratio: total ? backedUp / total : null };
}

export async function probeStorageHealth({ getPrequelBackupCounts, nav = globalThis.navigator,
  win = globalThis.window } = {}) {
  let usageBytes = 0, quotaBytes = 0, persisted = null, quotaLevel = "unsupported";
  let isStandalonePWA = false, prequelBackup = backupCounts();
  try {
    isStandalonePWA = nav?.standalone === true ||
      win?.matchMedia?.("(display-mode: standalone)")?.matches === true;
  } catch { /* Optional display mode. */ }
  try {
    prequelBackup = backupCounts(await getPrequelBackupCounts?.());
  } catch { /* No verified counts. */ }
  try {
    const storage = nav?.storage;
    const estimate = await storage?.estimate?.();
    usageBytes = count(estimate?.usage);
    quotaBytes = count(estimate?.quota);
    const result = await storage?.persisted?.();
    if (typeof result === "boolean") persisted = result;
    if (quotaBytes && usageBytes === estimate?.usage) {
      const ratio = usageBytes / quotaBytes;
      quotaLevel = ratio >= 0.85 ? "critical" : ratio >= 0.70 ? "warn" : "ok";
    }
  } catch { /* Insecure contexts and denied storage access are expected. */ }
  const usageRatio = quotaBytes > 0 ? usageBytes / quotaBytes : null;
  const needsBackupWarning = prequelBackup.total > prequelBackup.backedUp &&
    (persisted !== true || (usageRatio !== null && usageRatio >= 0.70));
  return { usageBytes, quotaBytes, usageRatio, quotaLevel, persisted,
    isStandalonePWA, prequelBackup, needsBackupWarning };
}

// Only for an explicit user gesture.
export async function requestPersistentStorage(nav = globalThis.navigator) {
  let supported = false;
  try {
    const storage = nav?.storage;
    supported = typeof storage?.persist === "function";
    return { supported, granted: supported && await storage.persist() === true };
  } catch { return { supported, granted: false }; }
}

export function summarizeStorageHealth(snapshot) {
  const level = snapshot?.quotaLevel;
  return {
    quotaLevel: ["critical", "warn", "ok"].includes(level) ? level : "unsupported",
    persisted: typeof snapshot?.persisted === "boolean" ? snapshot.persisted : null,
    isStandalonePWA: snapshot?.isStandalonePWA === true,
    prequelBackup: backupCounts(snapshot?.prequelBackup),
    needsBackupWarning: snapshot?.needsBackupWarning === true,
  };
}
