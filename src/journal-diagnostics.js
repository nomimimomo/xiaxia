import { activeBranchId, DEFAULT_BRANCH_ID } from "./model-core.js";
import { getDerivedCacheEpoch } from "./derived-cache.js";
import { blockedArchive } from "./epistemic-partition.js";
import { detectEnvCapabilities } from "./env-compat.js";
import { runRuntimeSelfCheck } from "./runtime-self-check.js";
import { classifyHiddenFloorOwner, classifyThirdPartyMounts } from "./third-party-probe.js";

const list = value => Array.isArray(value) ? value : [];
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;

// Keep owner strings, message bodies, host entity names and preview text out
// of both the snapshot and the report. Never spread a host object.
export function buildJournalDiagnosticsSnapshot(ctx = {}) {
  const { db, tabCoord } = ctx;
  const host = typeof ctx.context === "function" ? ctx.context() : ctx.context;
  const chat = list(host?.chat);
  const branch = activeBranchId(db);
  const tasks = list(db?.tasks).filter(t => (t?.branchId ?? DEFAULT_BRANCH_ID) === branch);
  const total = key => tasks.reduce((n, task) => n + list(task?.[key]).length, 0);
  const rt = tabCoord?.getRuntimeMode?.();
  const caps = detectEnvCapabilities({
    isSecureContext: globalThis.isSecureContext !== false,
    hasSubtle: Boolean(globalThis.crypto?.subtle),
    hasWebLocks: Boolean(globalThis.navigator?.locks?.request),
    hasStorage: tabCoord?.mode !== "memory",
  });
  const lock = rt?.lockMode ?? caps.lockMode;
  const externalHiddenAfter = chat.filter(m =>
    m?.is_system && classifyHiddenFloorOwner(m) !== "story-journal").length;
  return {
    hydrated: Boolean(db && Array.isArray(host?.chat)),
    sourceCount: list(ctx.src).length,
    hostEntityCount: list(ctx.runtimeHostEntities).length,
    hasPreview: Boolean(ctx.preview),
    lockMode: ["web_locks", "storage_lease", "memory_only"].includes(lock) ? lock : null,
    hashMode: caps.hashMode,
    fencingToken: count(rt?.fencingToken) ?? 0,
    externalHiddenAfter,
    cacheEpoch: db ? count(getDerivedCacheEpoch(db)) : 0,
    quarantinedDrafts: total("quarantinedDrafts"),
    uncertainBatches: total("uncertainBatches"),
    blockedBuckets: list(db?.archives).filter(blockedArchive).length,
  };
}

export async function collectJournalSelfCheck(ctx, options = {}) {
  const epoch = ctx.epoch;
  const snapshot = buildJournalDiagnosticsSnapshot(ctx);
  // Journal supplies the precomputed digest (or promise). Missing evidence
  // must fail integrity checks, never silently substitute the baseline.
  const currentSha256 = await options.currentSha256;
  if (epoch !== ctx.epoch) throw Error("自检期间聊天已切换");
  const mounts = classifyThirdPartyMounts(options.domDescriptors, options.panelRect);
  return runRuntimeSelfCheck({
    ...snapshot,
    baselineSha256: ctx.baselineSha256,
    currentSha256,
    externalHiddenBefore: count(options.externalHiddenBefore),
    widgetOverlap: Boolean(options.widgetOverlap) ||
      mounts.some(m => m.owner !== "story-journal" && m.overlaps),
    visualViewport: options.visualViewport,
    panelRect: options.panelRect,
  });
}

