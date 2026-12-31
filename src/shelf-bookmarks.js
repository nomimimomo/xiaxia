import { normalizeChatFileName, normalizeGroupId, resolveChatId } from "./host-bridge.js";

const KEY = "sj_bookmarks_v1";
const limit = 64;
let cache = new Map(), serialized, memoryOnly = false;

export function makeBookmarkScopeKey(bookOrCtx) {
  const b = bookOrCtx ?? {};
  const file = normalizeChatFileName(b.chatFile || b.chatId || b.fileName || resolveChatId(b));
  const group = normalizeGroupId(b.groupId);
  const isGroup = b.kind === "group" || b.isGroup === true || group !== null;
  const owner = isGroup ? group : b.avatar || b.characters?.[b.characterId]?.avatar;
  return file && owner ? (isGroup ? "g:" : "c:") + owner + "::" + file : null;
}

function clean(value) {
  const savedFloor = value?.savedFloor ?? value?.rawFloor ?? value?.floor;
  if (!Number.isSafeInteger(savedFloor) || savedFloor < 0) return null;
  const sourceId = typeof value.sourceId === "string" ? value.sourceId : null;
  return Object.freeze({ savedFloor, sourceId });
}

// Shelf rendering takes one read-only snapshot without promoting every visible card.
export function bookmarkSnapshot() {
  if (!memoryOnly) {
    try {
      const raw = globalThis.localStorage.getItem(KEY);
      if (raw !== serialized) {
        const next = new Map();
        for (const [key, value] of Object.entries(JSON.parse(raw || "{}")).slice(-limit)) {
          const item = clean(value);
          if (item) next.set(key, item);
        }
        cache = next;
        serialized = raw;
      }
    } catch { memoryOnly = true; }
  }
  return new Map(cache);
}

function promote(key, item) {
  cache.delete(key);
  cache.set(key, item);
  if (cache.size > limit) cache.delete(cache.keys().next().value);
  if (memoryOnly) return;
  try {
    serialized = JSON.stringify(Object.fromEntries(cache));
    globalThis.localStorage.setItem(KEY, serialized);
  } catch { memoryOnly = true; }
}

export function saveReadingBookmark(scopeKey, bookmark) {
  const item = clean(bookmark);
  if (!scopeKey || !item) return;
  bookmarkSnapshot();
  promote(scopeKey, item);
}

export function loadReadingBookmark(scopeKey) {
  const item = bookmarkSnapshot().get(scopeKey);
  if (item) promote(scopeKey, item);
  return item ?? null;
}

export function resolveBookmarkFloor(chat, bookmark) {
  if (!Array.isArray(chat) || !chat.length) return -1;
  if (bookmark?.sourceId) {
    const i = chat.findIndex(m => m?.extra?.storyJournalId === bookmark.sourceId || m?.sourceId === bookmark.sourceId);
    if (i >= 0) return i;
  }
  return Math.min(clean(bookmark)?.savedFloor ?? Infinity, chat.length - 1);
}
