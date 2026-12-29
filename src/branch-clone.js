import { chatIdentity } from "./host-bridge.js";
import { normalizeChatLockKey } from "./cross-tab.js";
import { sha256Fallback } from "./crypto.js";

export function buildChatOwnerKey({ characterId, groupId, chatId }) {
  return chatIdentity({ characterId, groupId, chatId });
}

export function detectBranchClone(storedDb, hostMeta, currentOwner) {
  const parentOwner = storedDb?.owner ?? null;
  const parentBookId = storedDb?.bookId ?? null;
  const mainChat = String(hostMeta?.main_chat ?? "").trim();
  const mismatch = !!parentOwner && parentOwner !== currentOwner;
  const changed = !!storedDb && !!mainChat && storedDb.mainChatSnapshot !== mainChat;
  const isClone = !!mainChat && (mismatch || changed);
  return {
    isClone, kind: isClone ? "branch_clone" : mismatch ? "rename_only" : null,
    reason: mismatch ? "owner_mismatch" : changed ? "main_chat_changed" : null,
    parentOwner, parentBookId, mainChat,
  };
}

// FNV-1a over the UTF-8 bytes of the primary floor, independent of turn hashes.
export function mesHash(mes) {
  let h = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(String(mes ?? "")))
    h = BigInt.asUintN(64, (h ^ BigInt(byte)) * 0x100000001b3n);
  return h.toString(16).padStart(16, "0");
}

function sharedRecord(record, messages) {
  const [start, end] = Array.isArray(record.floorRange)
    ? record.floorRange : [record.index, record.index];
  const index = record.index ?? end;
  if (![start, end, index].every(Number.isInteger) ||
      start < 0 || start > index || index > end || end >= messages.length) return false;
  const message = messages[index];
  if (!message || (record.sourceId && message.extra?.storyJournalId !== record.sourceId))
    return false;
  if (record.sourceIds?.length) {
    let matched = 0;
    for (let i = start; i <= end && matched < record.sourceIds.length; i++)
      if (messages[i]?.extra?.storyJournalId === record.sourceIds[matched]) matched++;
    if (matched !== record.sourceIds.length) return false;
  }
  return !record.mesHash || record.mesHash === mesHash(message.mes);
}

export function projectForkedDb(storedDb, chatMessages, cloneInfo, currentOwner, nowIso) {
  const db = structuredClone(storedDb);
  const { kind, parentOwner, parentBookId, mainChat, reason } = cloneInfo;
  const pendingForkCommit = kind === "branch_clone" || kind === "rename_only";
  if (pendingForkCommit) db.owner = currentOwner;
  let retiredCount = 0;
  if (kind === "branch_clone") {
    // Two tabs opening the same unsaved branch must contend for the same lock.
    db.bookId = sha256Fallback(JSON.stringify(["fork", parentBookId, parentOwner, currentOwner, mainChat]));
    db.mainChatSnapshot = mainChat;
    db.forkedFrom = Object.freeze({ parentOwner, parentBookId, mainChat, detectedAt: nowIso, reason });
    for (const record of db.records ?? []) {
      if (!record || record.retired || record.valid === false) continue;
      if (!sharedRecord(record, chatMessages)) {
        record.retired = true;
        record.valid = false;
        retiredCount++;
      }
    }
    for (const key of Object.keys(db))
      if (/^(worldMirror|noteMirror|worldInfoMirror|deliveryWorldHash)/.test(key)) delete db[key];
    db.archiveDrafts = [];
    db.tasks = (db.tasks ?? []).filter(task => task?.status === "done");
    for (const container of [db, ...db.tasks])
      for (const field of ["drafts", "quarantinedDrafts", "uncertainBatches"])
        if (field in container) container[field] = [];
    if (Array.isArray(db.settings?.prequelRefs)) Object.freeze(db.settings.prequelRefs);
  }
  return { db, lockKey: normalizeChatLockKey(db.owner, db.bookId), pendingForkCommit, retiredCount };
}
