import { sanitizeHostProbeReport } from "./host-probe.js";
import { sanitizeExportPayload } from "./sanitize-export.js";
import { classifyHiddenFloorOwner, classifyThirdPartyMounts } from "./third-party-probe.js";

function ownershipCounts(host, stats) {
  const floors = stats?.hiddenFloors ?? host?.hiddenFloors;
  const mounts = classifyThirdPartyMounts(stats?.domDescriptors ?? host?.domDescriptors,
    stats?.journalRect ?? host?.journalRect);
  function count(owners) {
    const totals = { storyJournal: 0, native: 0, external: 0, unspecified: 0 };
    for (const owner of owners) {
      if (owner === "story-journal") totals.storyJournal++;
      else if (owner === "st-native") totals.native++;
      else if (owner === "external-unspecified") totals.unspecified++;
      else totals.external++;
    }
    return totals;
  }
  const hidden = count(Array.isArray(floors) ? floors.map(classifyHiddenFloorOwner) : []);
  if (!Array.isArray(floors)) {
    hidden.storyJournal = Number(stats?.hiddenAudit?.pluginHidden ?? 0);
    hidden.unspecified = Number(stats?.hiddenAudit?.externalHidden ?? 0);
  }
  return { hidden, mounts: count(mounts.map(m => m.owner)),
    overlaps: mounts.filter(m => m.overlaps).length };
}

const SAFE_ERROR_CODE_RE = /^[A-Z0-9_]{2,40}$/;

// 输出前二次敏感扫描黑名单（不含任何真实本机路径字面量）
const FORBIDDEN_PATTERNS = [
  {
    kind: "API_KEY",
    re: /\b(?:sk-[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/i,
  },
  { kind: "IP_ADDRESS", re: /\b(?:\d{1,3}\.){3}\d{1,3}\b/ },
  { kind: "URL", re: /\b(?:https?|wss?|file):\/\/\S+/i },
  {
    kind: "LOCAL_PATH",
    re: /(?:[A-Za-z]:\\|\/(?:Users|home|storage\/emulated|var|etc|mnt)\/)/,
  },
];

const REPORT_SCHEMA_TOKENS = new Set([
  "web_locks",
  "local_storage_lease",
  "single",
  "group",
  "unclassified_error",
  "unknown_stage",
]);

/**
 * 收集动态反查探针（实体名、近期摘要片段、聊天采样片段）。
 */
export function collectLeakProbes(journal, hostMeta = {}) {
  const probes = new Set();
  function addProbe(value) {
    if (typeof value !== "string") return;
    const text = value.trim();
    if (text.length >= 2 && !REPORT_SCHEMA_TOKENS.has(text.toLowerCase())) {
      probes.add(text.slice(0, 12));
    }
  }
  for (const secrets of [journal?.secrets, journal?.db?.secrets, journal?.journal?.secrets]) {
    for (const item of Object.values(secrets?.items ?? {})) {
      for (const value of [item?.title, item?.text, item?.body, item?.content, item?.note, item?.notes]) addProbe(value);
      if (Array.isArray(item?.facts)) for (const fact of item.facts) addProbe(fact?.text);
    }
    for (const ev of Object.values(secrets?.evidences ?? {})) {
      for (const value of [ev?.entityId, ev?.entityName, ev?.relayedBy, ev?.note, ev?.notes]) addProbe(value);
    }
  }
  for (const name of hostMeta?.entityNames ?? []) {
    const s = String(name ?? "").trim();
    if (s.length >= 2 && !REPORT_SCHEMA_TOKENS.has(s.toLowerCase())) {
      probes.add(s);
    }
  }
  const summaries = journal?.summaries ?? journal?.records ?? [];
  for (const s of summaries.slice(-10)) {
    const frag = String(s?.summary ?? s?.text ?? "").trim().slice(0, 12);
    if (frag.length >= 4) probes.add(frag);
  }
  for (const mes of (hostMeta?.chatSampleSnippets ?? []).slice(-5)) {
    const frag = String(mes ?? "").trim().slice(0, 12);
    if (frag.length >= 4) probes.add(frag);
  }
  return [...probes];
}

/**
 * 输出前二次敏感扫描门禁：静态正则 + 叶子值动态探针 + 字符串长度与换行约束。
 */
export function assertDiagnosticReportSafe(reportJson, leakProbes = []) {
  for (const { kind, re } of FORBIDDEN_PATTERNS) {
    if (re.test(reportJson)) return { safe: false, reason: `BLOCKED_${kind}` };
  }

  let parsed;
  try {
    parsed = JSON.parse(reportJson);
  } catch {
    return { safe: false, reason: "BLOCKED_INVALID_JSON" };
  }

  const normalizedProbes = (leakProbes ?? [])
    .map((p) => String(p ?? "").trim().toLowerCase())
    .filter((p) => p.length >= 2);

  // 仅对 JSON 叶子值做动态探针与字符串约束校验，避免与白名单键名冲突
  const stack = [parsed];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (typeof cur === "string") {
      if (cur.length > 64 || /[\r\n]/.test(cur)) {
        return { safe: false, reason: "BLOCKED_STRING_CONSTRAINT" };
      }
      const lower = cur.toLowerCase();
      for (const probe of normalizedProbes) {
        if (lower.includes(probe)) {
          return { safe: false, reason: "BLOCKED_CONTENT_LEAK" };
        }
      }
    } else if (cur && typeof cur === "object") {
      stack.push(...Object.values(cur));
    }
  }
  return { safe: true };
}

/**
 * 纯白名单构造脱敏诊断报告，绝不拷贝聊天原文、摘要正文、角色名、地名、密钥或路径。
 */
export function buildSanitizedDiagnosticReport(journal, hostMeta = {}, runtimeStats = {}) {
  const summaries = Array.isArray(journal?.summaries)
    ? journal.summaries
    : Array.isArray(journal?.records)
      ? journal.records
      : [];
  const periods = Array.isArray(journal?.periods)
    ? journal.periods
    : Array.isArray(journal?.archives)
      ? journal.archives
      : [];
  const entities = Array.isArray(journal?.entityRegistry?.items)
    ? journal.entityRegistry.items
    : [];

  const persistedBytes = Number(runtimeStats?.persistedBytes ?? 0);
  const report = {
    reportVersion: 1,
    pluginVersion: /^\d+(?:\.\d+){1,2}$/.test(String(hostMeta?.pluginVersion))
      ? String(hostMeta.pluginVersion).slice(0, 24) : "0.0",
    schemaVersion: Number(journal?.schemaVersion ?? journal?.schema ?? 0),
    generatedAt: new Date(hostMeta?.nowMs ?? Date.now()).toISOString().slice(0, 19) + "Z",
    env: {
      isSecureContext: Boolean(hostMeta?.isSecureContext),
      lockBackend:
        hostMeta?.lockBackend === "web_locks" ? "web_locks" : "local_storage_lease",
      chatKind: hostMeta?.isGroup ? "group" : "single",
      mobileViewport: Boolean(hostMeta?.viewportWidth && hostMeta.viewportWidth <= 480),
    },
    storage: {
      persistedBytes,
      withinBudget: persistedBytes <= 600 * 1024,
      stateVersion: Number(journal?.stateVersion ?? journal?.revision ?? 0),
      hasMigrationRollback: Boolean(journal?.migrationRollback),
    },
    counts: {
      chatFloors: Number(hostMeta?.chatFloors ?? 0),
      summaries: summaries.length,
      periodsMonth: periods.filter(
        (p) => p?.kind === "month" || (typeof p?.period === "string" && p.period.length === 7),
      ).length,
      periodsYear: periods.filter(
        (p) => p?.kind === "year" || (typeof p?.period === "string" && p.period.length === 4),
      ).length,
      entitiesTotal: entities.length,
      entitiesWithAvatar: entities.filter((e) => Boolean(e?.avatarKey)).length,
      legacyHistory: Array.isArray(journal?.legacyHistory) ? journal.legacyHistory.length : 0,
      auditLog: Array.isArray(journal?.auditLog)
        ? journal.auditLog.length
        : Array.isArray(journal?.logs)
          ? journal.logs.length
          : 0,
      dirtyPeriods: periods.filter(
        (p) => p?.dirty === true || p?.dirtyFloors?.length > 0 || p?.dirtyRecordIds?.length > 0,
      ).length,
      lockedPeriods: periods.filter(
        (p) => p?.locked === true || p?.manual === true || p?.protected === true || p?.manualLock === true,
      ).length,
      openPromises: summaries.filter((s) => {
        const kind = s?.factKind ?? s?.epistemic?.factKind;
        return Boolean(kind && kind !== "fact" && !s?.resolution?.status);
      }).length,
      sourceMissing: summaries.filter((s) => s?.sourceState === "source_missing").length,
      legacyUnverifiedEpistemic: summaries.filter(
        (s) => s?.epistemic?.legacyUnverifiedEpistemic === true,
      ).length,
    },
    thirdParty: ownershipCounts(hostMeta, runtimeStats),
    hiddenAudit: {
      pluginHidden: Number(runtimeStats?.hiddenAudit?.pluginHidden ?? 0),
      externalHidden: Number(runtimeStats?.hiddenAudit?.externalHidden ?? 0),
      systemFloors: Number(runtimeStats?.hiddenAudit?.systemFloors ?? 0),
      visibleFloors: Number(runtimeStats?.hiddenAudit?.visibleFloors ?? 0),
    },
    perf: {
      recentHandoffMs: (runtimeStats?.recentHandoffMs ?? [])
        .slice(-5)
        .map((n) => Math.round(Number(n) * 10) / 10),
      timeGuardHits: Number(runtimeStats?.timeGuardHits ?? 0),
      cacheHitRate: Math.round(Number(runtimeStats?.cacheHitRate ?? 0) * 1000) / 1000,
    },
    recentErrors: (runtimeStats?.recentErrors ?? []).slice(-10).map((e) => ({
      code: SAFE_ERROR_CODE_RE.test(String(e?.code ?? ""))
        ? String(e.code)
        : "UNCLASSIFIED_ERROR",
      stage: SAFE_ERROR_CODE_RE.test(String(e?.stage ?? ""))
        ? String(e.stage)
        : "UNKNOWN_STAGE",
      httpStatus: Number.isInteger(e?.httpStatus) ? e.httpStatus : null,
      atMs: Number(e?.atMs ?? 0),
    })),
  };

  const summary = sanitizeExportPayload(journal, "diagnostic");
  const secrets = summary.secrets ?? summary.db?.secrets ?? summary.journal?.secrets;
  if (secrets) report.secrets = secrets;
  const hostProbe = runtimeStats?.hostProbe ?? hostMeta?.hostProbe;
  if (hostProbe != null) report.hostProbe = sanitizeHostProbeReport(hostProbe);
  const json = JSON.stringify(report, null, 2);
  const scan = assertDiagnosticReportSafe(json, collectLeakProbes(journal, hostMeta));
  if (!scan.safe) {
    return { ok: false, blockedReason: scan.reason, json: null };
  }
  return { ok: true, report, json };
}
