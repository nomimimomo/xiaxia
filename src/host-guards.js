import { normalizeCharacterId, normalizeGroupId, resolveChatId } from "./host-bridge.js";

const record = value => value !== null && typeof value === "object" && !Array.isArray(value);
const pending = reason => ({ ready: false, reason });

export function bindHostCacheInvalidation(ctx, onInvalidate) {
  const source = ctx?.eventSource, subscriptions = new Map();
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const [event, fn] of subscriptions)
      (source.off ?? source.removeListener)?.call(source, event, fn);
    subscriptions.clear();
  }
  if (typeof source?.on !== "function" || typeof onInvalidate !== "function") return dispose;
  try {
    for (const name of ["MESSAGE_SWIPED", "MESSAGE_EDITED", "MESSAGE_DELETED", "MESSAGE_UPDATED", "CHAT_CHANGED"]) {
      const event = ctx.eventTypes?.[name];
      if (event == null || subscriptions.has(event)) continue;
      const handler = () => { if (!disposed) onInvalidate(name); };
      source.on(event, handler);
      subscriptions.set(event, handler);
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return dispose;
}

export function assessHostHydration(ctx, expectedChatId) {
  if (!record(ctx)) return pending("chat_or_metadata_unready");
  const id = resolveChatId(ctx);
  if (!id || (expectedChatId !== undefined && id !== expectedChatId))
    return pending("chat_id_mismatch");
  if (!Array.isArray(ctx.chat) || !record(ctx.chatMetadata))
    return pending("chat_or_metadata_unready");
  const gid = normalizeGroupId(ctx.groupId);
  const characters = Array.isArray(ctx.characters) ? ctx.characters : [];
  if (gid !== null) {
    const group = Array.isArray(ctx.groups) && ctx.groups.find(g => String(g?.id) === gid);
    if (!group) return pending("group_missing");
    const avatars = new Set(characters.map(c => c?.avatar).filter(Boolean));
    if (!Array.isArray(group.members) || !group.members.length ||
        !Array.from(group.members).every(member => avatars.has(member)))
      return pending("group_members_unhydrated");
  } else {
    const cid = normalizeCharacterId(ctx.characterId);
    if (cid === null || !record(characters[cid])) return pending("character_missing");
  }
  return { ready: true, reason: null };
}

export function createChatSwitchGuard({
  getContext, onHydrated, scheduleRetry = setTimeout, maxRetries = 3,
}) {
  let switchEpoch = 0;
  const limit = Math.min(3, Math.max(0, Math.floor(Number(maxRetries) || 0)));
  async function switchChat(expectedChatId) {
    const epoch = ++switchEpoch;
    const current = () => epoch === switchEpoch;
    for (let attempt = 0; attempt <= limit; attempt++) {
      if (!current()) return pending("stale");
      let ctx;
      try { ctx = await getContext(); } catch { ctx = null; }
      if (!current()) return pending("stale");
      const state = assessHostHydration(ctx, expectedChatId);
      if (state.ready) {
        await onHydrated(ctx, epoch, current);
        return current() ? state : pending("stale");
      }
      if (attempt === limit) return state;
      await new Promise(resolve => scheduleRetry(resolve, 20 * (attempt + 1)));
    }
  }
  return { switchChat, get switchEpoch() { return switchEpoch; } };
}
