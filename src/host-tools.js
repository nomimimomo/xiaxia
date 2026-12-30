import { activeBranchId, DEFAULT_BRANCH_ID } from "./model-core.js";
import { canSpeakerKnowWithSources, cleanPlaceholder } from "./epistemic.js";
import { journalPresence } from "./group-presence.js";
import { aggregateEntityStatus } from "./entity-status.js";
import { hasSecrets, evaluateSecretAccess, isItemBlockedBySecrets } from "./secrets.js";

export const READONLY_TOOL_NAMES = Object.freeze([
  "sj_search_archive",
  "sj_entity_timeline",
]);

const MAX_CALLS_PER_TURN = 2;
const MAX_OUTPUT_CHARS = 2400;
const STOP_TEXT = "未找到更多归档记录，请直接基于现有上下文作答，不要再次调用此工具。";
const TOOL_MARKER = Symbol.for("sj.readonly.tool");

const registeredTools = new Map();
const turnStates = new Map();

function isDisabled(journal) {
  const settings = journal?.db?.settings;
  if (!settings) return true;
  if (settings.enableReadonlyTools !== true) return true;
  if (settings.pluginDisabled === true) return true;
  if (settings.summaryMode === "disabled") return true;
  if (journal.isPluginDisabled?.()) return true;
  return false;
}

export function canUseReadonlyTools(ctx, journal) {
  if (!journal || !ctx) return false;
  if (journal?.db?.settings?.enableReadonlyTools !== true) return false;
  if (journal.isPluginDisabled?.() || journal.db.settings.pluginDisabled || journal.db.settings.summaryMode === "disabled") {
    return false;
  }
  if (typeof ctx.registerFunctionTool !== "function") return false;
  if (ctx.isToolCallingSupported?.() === false) return false;
  return true;
}

function safeParseArgs(args) {
  if (args && typeof args === "object" && !Array.isArray(args)) return args;
  if (typeof args === "string") {
    try {
      const parsed = JSON.parse(args);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function normalizeArgValue(val) {
  if (typeof val === "string") return val.trim().toLowerCase().replace(/\s+/g, " ");
  if (Array.isArray(val)) return val.map(normalizeArgValue);
  if (val && typeof val === "object") {
    const out = {};
    for (const k of Object.keys(val).sort()) {
      if (val[k] !== undefined) out[k] = normalizeArgValue(val[k]);
    }
    return out;
  }
  return val;
}

function canonicalArgKey(toolName, args) {
  return `${toolName}:${JSON.stringify(normalizeArgValue(args))}`;
}

function scrubOutput(text) {
  let out = String(text ?? "");
  // Remove local drive paths (e.g., C:\foo\bar or D:/secret/file.txt)
  out = out.replace(/(?:^|(?<=[\s"'`(（\[,;；，、：]))[A-Za-z]:[\\/][^\s"'`)）\]<>，。；、]+/g, "[已脱敏路径]");
  // Also catch any remaining bare drive root tokens
  out = out.replace(/[A-Za-z]:[\\/]/g, "[已脱敏路径]");
  // Remove bracketed IPv6 literals
  out = out.replace(/\[(?:[0-9a-fA-F]{0,4}:){2,}[0-9a-fA-F:.]{0,15}\](?::\d+)?/g, "[已脱敏地址]");
  // Remove uncompressed/multi-group IPv6 (4+ groups; never matches HH:MM:SS timestamps)
  out = out.replace(/\b(?:[0-9a-fA-F]{1,4}:){3,}[0-9a-fA-F]{0,4}\b/g, "[已脱敏地址]");
  // Remove compressed IPv6 containing :: (never matches HH:MM:SS timestamps)
  out = out.replace(/(?<![0-9a-zA-Z:])(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)?::(?:[0-9a-fA-F]{1,4}(?::[0-9a-fA-F]{1,4})*)?(?![0-9a-zA-Z:])/g, (m) =>
    m === "::" ? m : "[已脱敏地址]",
  );
  // Remove IPv4 addresses (optionally with :port)
  out = out.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[已脱敏地址]");
  // Remove standalone unknown placeholders
  out = out.replace(/\bunknown\b/gi, "");
  out = out.replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (out.length > MAX_OUTPUT_CHARS) {
    out = out.slice(0, MAX_OUTPUT_CHARS - 1).trimEnd() + "…";
  }
  return out;
}

function getChatLength(ctx) {
  if (!ctx || typeof ctx !== "object") return 0;
  const desc = Object.getOwnPropertyDescriptor(ctx, "chat");
  if (!desc || !("value" in desc)) return 0;
  return Array.isArray(desc.value) ? desc.value.length : 0;
}

function floorOf(rec) {
  const f = rec?.floorEnd ?? rec?.index ?? rec?.floor ?? rec?.floorStart;
  return Number.isInteger(f) && f >= 0 ? f : null;
}

function checkGuardsAndCircuit(toolName, rawArgs, getContext, getJournal) {
  const ctx = getContext?.();
  const journal = getJournal?.();
  if (!ctx || !journal?.db) return { blocked: true };
  if (journal.hasChat === false) return { blocked: true };
  if (typeof journal.identity === "function" && journal.owner !== journal.identity()) return { blocked: true };
  if (isDisabled(journal)) return { blocked: true };
  if (typeof ctx.canPerformToolCalls === "function" && ctx.canPerformToolCalls("normal") !== true) {
    return { blocked: true };
  }

  const db = journal.db;
  const chatLen = getChatLength(ctx);
  const turnKey = `${journal.epoch ?? 0}:${db.revision ?? 0}:${chatLen}`;
  let state = turnStates.get(turnKey);
  if (!state) {
    if (turnStates.size >= 16) turnStates.delete(turnStates.keys().next().value);
    state = { count: 0, seenArgs: new Set() };
    turnStates.set(turnKey, state);
  }

  const args = safeParseArgs(rawArgs);
  const argKey = canonicalArgKey(toolName, args);
  if (state.count >= MAX_CALLS_PER_TURN || state.seenArgs.has(argKey)) {
    return { blocked: true };
  }
  state.count++;
  state.seenArgs.add(argKey);

  const presence = journalPresence(journal, ctx);
  if (presence.isGroupChat && presence.failClosed) {
    return { blocked: true };
  }

  const branchId = activeBranchId(db);
  const maxFloor = chatLen > 0 ? chatLen - 1 : -1;
  return { blocked: false, ctx, journal, db, branchId, maxFloor, presence, args };
}

function eligibleBranchRecords(db, branchId, maxFloor) {
  const all = Array.isArray(db.records) ? db.records : [];
  const recordsById = new Map();
  const eligible = [];
  for (const r of all) {
    if (!r || typeof r !== "object") continue;
    if (r.id) recordsById.set(r.id, r);
    if (r.valid === false || r.retired === true) continue;
    if ((r.branchId ?? DEFAULT_BRANCH_ID) !== branchId) continue;
    const f = floorOf(r);
    if (maxFloor >= 0 && f !== null && f > maxFloor) continue;
    eligible.push(r);
  }
  return { eligible, recordsById };
}

function evaluateToolSecrets(db, branchId, maxFloor, presence) {
  if (!hasSecrets(db)) return null;
  return evaluateSecretAccess(db, {
    viewerEntityId: presence.activeSpeaker,
    atFloor: maxFloor >= 0 ? maxFloor : Infinity,
    branchId,
    channel: "tool_read",
    isGroupChat: presence.isGroupChat,
    groupId: presence.groupId,
    disabledMembers: presence.mutedMembers ?? [],
  });
}

function runSearchArchive(rawArgs, getContext, getJournal) {
  const guard = checkGuardsAndCircuit("sj_search_archive", rawArgs, getContext, getJournal);
  if (guard.blocked) return STOP_TEXT;
  const { db, branchId, maxFloor, presence, args } = guard;
  const query = cleanPlaceholder(args.query ?? args.keyword ?? "")?.toLowerCase() ?? "";
  const fromFloor = Number.isInteger(args.fromFloor) && args.fromFloor >= 0 ? args.fromFloor : null;
  const toFloor = Number.isInteger(args.toFloor) && args.toFloor >= 0 ? args.toFloor : null;
  const rawLimit = Number.isInteger(args.limit) ? args.limit : 5;
  const limit = Math.max(1, Math.min(10, rawLimit));

  const { eligible, recordsById } = eligibleBranchRecords(db, branchId, maxFloor);
  const aclOpts = { failClosedOnMissingSpeaker: presence.isGroupChat };
  const secEval = evaluateToolSecrets(db, branchId, maxFloor, presence);

  const matches = [];
  for (const r of eligible) {
    const f = floorOf(r);
    if (fromFloor !== null && (f === null || f < fromFloor)) continue;
    if (toFloor !== null && (f === null || f > toFloor)) continue;
    if (!canSpeakerKnowWithSources(r, presence.activeSpeaker, recordsById, aclOpts)) continue;
    if (secEval && isItemBlockedBySecrets(r, db, secEval)) continue;

    if (query) {
      const hay = [
        r.text,
        r.summary,
        r.date?.value,
        r.structured?.time,
        r.structured?.location,
        r.structured?.people,
        r.location,
        r.participants,
        r.items,
        r.epistemic?.participants,
        r.epistemic?.items,
      ].flat().filter(Boolean).join(" ").toLowerCase();
      if (!hay.includes(query)) continue;
    }
    matches.push(r);
  }

  if (!matches.length) return STOP_TEXT;
  matches.sort((a, b) => (floorOf(a) ?? -1) - (floorOf(b) ?? -1));
  const lines = matches.slice(0, limit).map((r) => {
    const f = floorOf(r);
    const dateVal = cleanPlaceholder(r.date?.value ?? r.epistemic?.occurredDate ?? r.occurredDate ?? r.structured?.time);
    const loc = cleanPlaceholder(r.structured?.location ?? r.location);
    const body = cleanPlaceholder(r.text ?? r.summary) ?? "";
    const meta = [f !== null ? `#${f}` : "", dateVal ?? "", loc ?? ""].filter(Boolean).join(" ");
    return meta ? `[${meta}] ${body}` : body;
  }).filter(Boolean);

  if (!lines.length) return STOP_TEXT;
  const scrubbed = scrubOutput(lines.join("\n"));
  return scrubbed || STOP_TEXT;
}

function runEntityTimeline(rawArgs, getContext, getJournal) {
  const guard = checkGuardsAndCircuit("sj_entity_timeline", rawArgs, getContext, getJournal);
  if (guard.blocked) return STOP_TEXT;
  const { db, branchId, maxFloor, presence, args } = guard;
  const target = cleanPlaceholder(args.entity ?? args.name ?? args.query ?? "")?.toLowerCase() ?? "";

  const { eligible, recordsById } = eligibleBranchRecords(db, branchId, maxFloor);
  const secEval = evaluateToolSecrets(db, branchId, maxFloor, presence);
  const safeEligible = secEval
    ? eligible.filter((r) => !isItemBlockedBySecrets(r, db, secEval))
    : eligible;
  const prequels = Array.isArray(db.prequels)
    ? db.prequels.filter(
        (p) =>
          p &&
          p.valid !== false &&
          (p.branchId ?? DEFAULT_BRANCH_ID) === branchId &&
          (!secEval || !isItemBlockedBySecrets(p, db, secEval)),
      )
    : [];

  const status = aggregateEntityStatus(safeEligible, prequels, {
    activeSpeaker: presence.activeSpeaker,
    isGroupChat: presence.isGroupChat,
    recordsById,
  });

  const sections = [
    ["人物", status.people],
    ["地点", status.locations],
    ["物品", status.items],
  ];
  const lines = [];
  for (const [label, rows] of sections) {
    for (const row of rows ?? []) {
      const name = cleanPlaceholder(row?.name);
      if (!name) continue;
      if (target && !name.toLowerCase().includes(target)) continue;
      const parts = [label + ":" + name];
      if (row.lastFloor !== null && Number.isInteger(row.lastFloor)) parts.push(`#${row.lastFloor}`);
      if (row.lastDate) parts.push(row.lastDate);
      if (row.lastLocation) parts.push(row.lastLocation);
      if (Array.isArray(row.relatedItems) && row.relatedItems.length) {
        parts.push(`物品:${row.relatedItems.join("、")}`);
      }
      if (Array.isArray(row.pendingFollowUps) && row.pendingFollowUps.length) {
        parts.push(`待跟进:${row.pendingFollowUps.length}`);
      }
      lines.push(parts.join(" · "));
    }
  }

  if (!lines.length) return STOP_TEXT;
  const scrubbed = scrubOutput(lines.join("\n"));
  return scrubbed || STOP_TEXT;
}

function buildToolDefinitions(getContext, getJournal) {
  return [
    {
      name: "sj_search_archive",
      displayName: "检索剧情归档",
      description: "只读检索当前分支已整理且当前说话角色有权知情的剧情归档摘要。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "关键词（地点、人物或事件）" },
          fromFloor: { type: "integer", minimum: 0, description: "起始楼层" },
          toFloor: { type: "integer", minimum: 0, description: "结束楼层" },
          limit: { type: "integer", minimum: 1, maximum: 10, description: "返回条数上限" },
        },
        additionalProperties: false,
      },
      action: (args) => runSearchArchive(args, getContext, getJournal),
      stealth: false,
      formatMessage: () => "正在只读检索剧情归档…",
    },
    {
      name: "sj_entity_timeline",
      displayName: "查询实体时间线",
      description: "只读查询当前分支已知人物、地点或物品的最近记录与待跟进事项。",
      parameters: {
        type: "object",
        properties: {
          entity: { type: "string", description: "实体名称或关键词" },
        },
        additionalProperties: false,
      },
      action: (args) => runEntityTimeline(args, getContext, getJournal),
      stealth: false,
      formatMessage: () => "正在只读查询实体时间线…",
    },
  ];
}

export function registerReadonlyTools(getContext, getJournal) {
  const ctx = getContext?.();
  const journal = getJournal?.();
  if (!canUseReadonlyTools(ctx, journal)) {
    return { ok: false, registered: [] };
  }
  const defs = buildToolDefinitions(getContext, getJournal);
  const added = [];
  for (const def of defs) {
    if (registeredTools.has(def.name)) continue;
    const toolObj = { ...def, [TOOL_MARKER]: true };
    ctx.registerFunctionTool(toolObj);
    registeredTools.set(def.name, toolObj);
    added.push(def.name);
  }
  return { ok: true, registered: [...registeredTools.keys()], added };
}

export function unregisterReadonlyTools(getContext) {
  const ctx = getContext?.();
  const removed = [];
  for (const name of [...registeredTools.keys()]) {
    try {
      ctx?.unregisterFunctionTool?.(name);
    } catch {
      // Ignore host unregister errors during teardown
    }
    registeredTools.delete(name);
    removed.push(name);
  }
  turnStates.clear();
  return { removed };
}
