// Read-only audit and projection for externally hidden SillyTavern chat floors.
// Pure ES module: never mutates chat[], mes, or host state.
import { sha256Fallback } from "./crypto.js";

export const NATIVE_SYS_TYPES = new Set([
  "generic",
  "help",
  "welcome",
  "slash_commands",
  "comment",
  "assistant_note",
  "call",
]);

function normalizeToken(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function getCharacterList(context) {
  const chars = context?.characters;
  if (Array.isArray(chars)) return chars.filter(Boolean);
  if (chars && typeof chars === "object") {
    return Object.values(chars).filter(Boolean);
  }
  return [];
}

function getActiveCharacter(context) {
  const chars = context?.characters;
  const id = context?.characterId;
  if (!chars || id === undefined || id === null || id === "") return null;
  return chars[id] ?? chars[String(id)] ?? null;
}

function getRelevantGroups(context) {
  const groups = Array.isArray(context?.groups)
    ? context.groups.filter(Boolean)
    : [];
  if (!groups.length) return [];
  const groupId = context?.groupId;
  if (groupId !== undefined && groupId !== null && groupId !== "") {
    const matched = groups.filter((g) => String(g.id) === String(groupId));
    if (matched.length) return matched;
  }
  // Fallback when caller provides groups without groupId in a group context
  if (
    context?.characterId === undefined ||
    context?.characterId === null ||
    context?.characterId === ""
  ) {
    return groups;
  }
  return [];
}

/**
 * Determine whether a message belongs to a known chat participant (single or group chat).
 * @param {object} msg
 * @param {object} [context]
 * @returns {boolean}
 */
export function isKnownParticipant(msg, context) {
  if (!msg || typeof msg !== "object" || !context || typeof context !== "object") {
    return false;
  }

  const msgName = normalizeToken(msg.name);
  const msgAvatar = normalizeToken(msg.original_avatar || msg.force_avatar);
  if (!msgName && !msgAvatar) return false;

  const knownNames = new Set();
  const knownAvatars = new Set();

  const addName = (v) => {
    const t = normalizeToken(v);
    if (t) knownNames.add(t);
  };
  const addAvatar = (v) => {
    const t = normalizeToken(v);
    if (t) knownAvatars.add(t);
  };

  addName(context.name1);
  addName(context.name2);

  // Single-chat active character
  const activeChar = getActiveCharacter(context);
  if (activeChar) {
    addName(activeChar.name);
    addAvatar(activeChar.avatar);
  }

  // Group-chat members (avatar filenames or names) resolved against characters list
  const groups = getRelevantGroups(context);
  if (groups.length) {
    const allChars = getCharacterList(context);
    const charByAvatar = new Map();
    const charByName = new Map();
    for (const ch of allChars) {
      const av = normalizeToken(ch.avatar);
      const nm = normalizeToken(ch.name);
      if (av) charByAvatar.set(av, ch);
      if (nm) charByName.set(nm, ch);
    }

    for (const group of groups) {
      if (!Array.isArray(group.members)) continue;
      for (const member of group.members) {
        const token = normalizeToken(member);
        if (!token) continue;
        addAvatar(token);
        addName(token);
        const byAv = charByAvatar.get(token);
        if (byAv) {
          addName(byAv.name);
          addAvatar(byAv.avatar);
        }
        const byNm = charByName.get(token);
        if (byNm) {
          addName(byNm.name);
          addAvatar(byNm.avatar);
        }
      }
    }
  }

  if (msgAvatar && knownAvatars.has(msgAvatar)) return true;
  if (msgName && knownNames.has(msgName)) return true;
  return false;
}

/**
 * Classify a single chat floor without mutating it.
 * @param {object} msg
 * @param {object} [context]
 * @returns {"visible" | "sj_hidden" | "native_system" | "external_hidden_story"}
 */
export function classifyFloor(msg, context) {
  if (msg?.is_system !== true) return "visible";
  if (Boolean(msg.extra?.storyJournalHidden)) return "sj_hidden";
  if (msg.is_user === true) return "external_hidden_story";

  const extraType = String(msg.extra?.type || "").trim().toLowerCase();
  if (NATIVE_SYS_TYPES.has(extraType)) return "native_system";
  if (extraType === "narrator") return "external_hidden_story";

  const hasGenerationOrParticipantSignal =
    Boolean(msg.extra?.api) ||
    Boolean(msg.extra?.model) ||
    (Array.isArray(msg.swipes) && msg.swipes.length > 1) ||
    Boolean(msg.gen_started) ||
    isKnownParticipant(msg, context);

  if (!hasGenerationOrParticipantSignal) return "native_system";
  return "external_hidden_story";
}

function buildRangeFingerprint(chat, safeStart, safeEnd, entries) {
  const parts = [`v1|${safeStart}|${safeEnd}|${entries.length}`];
  for (const { index, kind, msg } of entries) {
    const isSystem = msg?.is_system === true ? 1 : 0;
    const sjHidden = msg?.extra?.storyJournalHidden ? 1 : 0;
    const isUser = msg?.is_user === true ? 1 : 0;
    const extraType = String(msg?.extra?.type || "").trim().toLowerCase();
    const swipeId =
      msg?.swipe_id !== undefined && msg?.swipe_id !== null
        ? String(msg.swipe_id)
        : "";
    const swipeCount = Array.isArray(msg?.swipes) ? msg.swipes.length : 0;
    parts.push(
      `${index}:${kind}:${isSystem}:${sjHidden}:${isUser}:${extraType}:${swipeId}:${swipeCount}`,
    );
  }
  return sha256Fallback(parts.join("\n"));
}

/**
 * Audit a 0-based inclusive floor range [start, end] in chat[] without mutating chat[].
 * @param {Array<object>} chat
 * @param {number} start
 * @param {number} end
 * @param {object} [context]
 * @returns {{
 *   start: number,
 *   end: number,
 *   visibleIds: number[],
 *   sjHiddenIds: number[],
 *   externalHiddenIds: number[],
 *   nativeSystemIds: number[],
 *   fingerprint: string
 * }}
 */
export function auditHiddenRange(chat, start, end, context) {
  const list = Array.isArray(chat) ? chat : [];
  const rawStart = Number.isFinite(Number(start)) ? Math.floor(Number(start)) : 0;
  const rawEnd =
    end === undefined || end === null
      ? list.length - 1
      : Number.isFinite(Number(end))
        ? Math.floor(Number(end))
        : list.length - 1;

  const safeStart = Math.max(0, rawStart);
  const safeEnd = Math.min(list.length - 1, rawEnd);

  const visibleIds = [];
  const sjHiddenIds = [];
  const externalHiddenIds = [];
  const nativeSystemIds = [];
  const entries = [];

  if (list.length > 0 && safeStart <= safeEnd) {
    for (let i = safeStart; i <= safeEnd; i++) {
      const msg = list[i];
      const kind = classifyFloor(msg, context);
      entries.push({ index: i, kind, msg });
      if (kind === "visible") visibleIds.push(i);
      else if (kind === "sj_hidden") sjHiddenIds.push(i);
      else if (kind === "external_hidden_story") externalHiddenIds.push(i);
      else nativeSystemIds.push(i);
    }
  }

  const fingerprint = buildRangeFingerprint(list, safeStart, safeEnd, entries);
  return {
    start: safeStart,
    end: safeEnd,
    visibleIds,
    sjHiddenIds,
    externalHiddenIds,
    nativeSystemIds,
    fingerprint,
  };
}

/**
 * Verify that the floor visibility/classification state within an audited range
 * has not drifted since the audit was taken.
 * @param {Array<object>} chat
 * @param {object} audit
 * @param {object} [context]
 * @returns {boolean}
 */
export function verifyScopeFingerprint(chat, audit, context) {
  if (
    !audit ||
    typeof audit !== "object" ||
    typeof audit.fingerprint !== "string" ||
    !Number.isInteger(audit.start) ||
    !Number.isInteger(audit.end)
  ) {
    return false;
  }
  const current = auditHiddenRange(chat, audit.start, audit.end, context);
  return (
    current.start === audit.start &&
    current.end === audit.end &&
    current.fingerprint === audit.fingerprint
  );
}

/**
 * Format a minimal status notice for externally hidden story floors.
 * Returns empty string when there are no external hidden floors.
 * @param {object} audit
 * @returns {string}
 */
export function formatExternalHiddenNotice(audit) {
  const ids = Array.isArray(audit?.externalHiddenIds)
    ? [...audit.externalHiddenIds]
        .filter((n) => Number.isInteger(n) && n >= 0)
        .sort((a, b) => a - b)
    : [];
  if (!ids.length) return "";

  const ranges = [];
  let runStart = ids[0];
  let runEnd = ids[0];
  for (let i = 1; i < ids.length; i++) {
    const n = ids[i];
    if (n === runEnd) continue;
    if (n === runEnd + 1) {
      runEnd = n;
    } else {
      ranges.push(runStart === runEnd ? `#${runStart}` : `#${runStart}\u2013#${runEnd}`);
      runStart = n;
      runEnd = n;
    }
  }
  ranges.push(runStart === runEnd ? `#${runStart}` : `#${runStart}\u2013#${runEnd}`);

  return `含 ${ids.length} 条外部隐藏楼层（${ranges.join("、")}）`;
}

/**
 * Build a read-only projection of messages from an audited range without ever mutating chat[].
 * @param {Array<object>} chat
 * @param {object} audit
 * @param {{ includeExternalHidden?: boolean, includeSjHidden?: boolean }} [options]
 * @returns {{
 *   messages: Array<Readonly<{ index: number, name: string, is_user: boolean, mes: string, send_date: string | number, kind: string }>>,
 *   excludedExternalFloors: number[]
 * }}
 */
export function buildReadOnlyProjection(
  chat,
  audit,
  { includeExternalHidden = false, includeSjHidden = true } = {},
) {
  const list = Array.isArray(chat) ? chat : [];
  if (!audit || typeof audit !== "object") {
    return { messages: [], excludedExternalFloors: [] };
  }

  const kindByIndex = new Map();
  for (const idx of audit.visibleIds || []) kindByIndex.set(idx, "visible");
  for (const idx of audit.sjHiddenIds || []) kindByIndex.set(idx, "sj_hidden");
  for (const idx of audit.externalHiddenIds || []) {
    kindByIndex.set(idx, "external_hidden_story");
  }
  for (const idx of audit.nativeSystemIds || []) {
    kindByIndex.set(idx, "native_system");
  }

  const start = Number.isInteger(audit.start) ? audit.start : 0;
  const end = Number.isInteger(audit.end) ? audit.end : -1;
  const messages = [];

  for (let index = start; index <= end; index++) {
    const kind = kindByIndex.get(index);
    if (!kind || kind === "native_system") continue;
    if (kind === "sj_hidden" && !includeSjHidden) continue;
    if (kind === "external_hidden_story" && !includeExternalHidden) continue;
    const msg = list[index];
    if (!msg || typeof msg !== "object") continue;

    messages.push(
      Object.freeze({
        index,
        name: typeof msg.name === "string" ? msg.name : String(msg.name ?? ""),
        is_user: Boolean(msg.is_user),
        mes: typeof msg.mes === "string" ? msg.mes : String(msg.mes ?? ""),
        send_date: msg.send_date ?? "",
        kind,
      }),
    );
  }

  const excludedExternalFloors = includeExternalHidden
    ? []
    : [...(audit.externalHiddenIds || [])];

  return { messages, excludedExternalFloors };
}
