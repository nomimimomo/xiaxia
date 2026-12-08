import { KEY } from "./model.js";
import {
  normalizeCharacterId,
  normalizeChatFileName,
  normalizeGroupId,
  resolveChatId,
  splitChatFile,
} from "./host-bridge.js";

const statusCache = new Map();

function bookKey(kind, ownerRef, chatId) {
  return `${kind}:${ownerRef ?? ""}:${normalizeChatFileName(chatId)}`;
}

function parseTimestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
    const m = value.match(
      /(\d{4})-(\d{1,2})-(\d{1,2})[\s@T]+(\d{1,2})[h:](\d{1,2})(?:[m:](\d{1,2}))?/i,
    );
    if (m) {
      return Date.UTC(
        Number(m[1]),
        Number(m[2]) - 1,
        Number(m[3]),
        Number(m[4]),
        Number(m[5]),
        Number(m[6] || 0),
      );
    }
  }
  return 0;
}

function inspectJournalStatus(meta) {
  const db = meta?.[KEY];
  if (!db || typeof db !== "object") return null;
  const recordCount = Array.isArray(db.records)
    ? db.records.filter((r) => r && r.valid !== false && !r.retired).length
    : 0;
  const archiveCount = Array.isArray(db.archives)
    ? db.archives.filter((a) => a && a.valid !== false).length
    : 0;
  return {
    organized: recordCount > 0 || archiveCount > 0,
    recordCount,
    archiveCount,
  };
}

export function rememberBookStatus(kind, ownerRef, chatId, meta) {
  const status = inspectJournalStatus(meta);
  if (status) statusCache.set(bookKey(kind, ownerRef, chatId), status);
}

export function isSameBook(ctx, book) {
  if (!ctx || !book) return false;
  const currentChat = normalizeChatFileName(resolveChatId(ctx));
  const targetChat = normalizeChatFileName(book.chatId);
  if (!currentChat || currentChat !== targetChat) return false;
  if (book.kind === "group") {
    return (
      normalizeGroupId(ctx.groupId) !== null &&
      normalizeGroupId(ctx.groupId) === normalizeGroupId(book.groupId)
    );
  }
  if (normalizeGroupId(ctx.groupId) !== null) return false;
  const cid = normalizeCharacterId(ctx.characterId);
  const currentAvatar = cid !== null ? ctx.characters?.[cid]?.avatar : "";
  if (book.avatar && currentAvatar) return currentAvatar === book.avatar;
  return cid !== null && String(cid) === String(book.characterId);
}

async function runPool(items, concurrency, worker) {
  const queue = items.slice();
  const runners = Array.from(
    { length: Math.min(concurrency, queue.length) },
    async () => {
      while (queue.length) {
        const item = queue.shift();
        await worker(item);
      }
    },
  );
  await Promise.all(runners);
}

export async function listBooks(ctx, options = {}) {
  const headers = ctx?.getRequestHeaders?.() ?? {};
  const fetchFn = options.fetch ?? globalThis.fetch;
  const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 5));
  const books = [];
  const seen = new Set();

  const currentChatId = resolveChatId(ctx);
  const currentGroupId = normalizeGroupId(ctx?.groupId);
  const currentCharId = normalizeCharacterId(ctx?.characterId);
  if (currentChatId && ctx?.chatMetadata) {
    const ownerRef =
      currentGroupId !== null
        ? currentGroupId
        : (ctx.characters?.[currentCharId]?.avatar ?? String(currentCharId ?? ""));
    rememberBookStatus(
      currentGroupId !== null ? "group" : "character",
      ownerRef,
      currentChatId,
      ctx.chatMetadata,
    );
  }

  const pushBook = (entry) => {
    const key = bookKey(
      entry.kind,
      entry.kind === "group" ? entry.groupId : entry.avatar || entry.characterId,
      entry.chatId,
    );
    if (seen.has(key)) return;
    seen.add(key);
    const cached = statusCache.get(key) ?? entry._status ?? null;
    const organized = !!cached?.organized;
    const recordCount = cached?.recordCount ?? 0;
    const archiveCount = cached?.archiveCount ?? 0;
    const isCurrent = isSameBook(ctx, entry);
    books.push({
      id: key,
      kind: entry.kind,
      title: entry.title || entry.chatId,
      chatId: entry.chatId,
      fileName: entry.fileName || entry.chatId,
      characterId: entry.characterId ?? null,
      characterName: entry.characterName || (entry.kind === "group" ? "群组存档" : "角色存档"),
      avatar: entry.avatar || "",
      groupId: entry.groupId ?? null,
      lastModified: entry.lastModified || 0,
      messageCount: entry.messageCount ?? null,
      preview: entry.preview || "",
      isCurrent,
      organized,
      recordCount,
      archiveCount,
      statusLabel: organized ? "已整理" : "待整理",
    });
  };

  const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
  if (typeof fetchFn === "function" && characters.length) {
    const entries = characters
      .map((ch, index) => ({ ch, index }))
      .filter(({ ch }) => ch && typeof ch === "object" && ch.avatar);
    await runPool(entries, concurrency, async ({ ch, index }) => {
      try {
        const res = await fetchFn("/api/characters/chats", {
          method: "POST",
          cache: "no-store",
          headers,
          body: JSON.stringify({ avatar_url: ch.avatar }),
        });
        if (!res?.ok) return;
        const raw = await res.json();
        if (!raw || typeof raw !== "object" || raw.error === true) return;
        const list = Array.isArray(raw) ? raw : Object.values(raw);
        for (const item of list) {
          if (!item || typeof item !== "object" || !item.file_name) continue;
          const chatId = normalizeChatFileName(item.file_name);
          if (!chatId) continue;
          pushBook({
            kind: "character",
            title: chatId,
            chatId,
            fileName: String(item.file_name),
            characterId: index,
            characterName: ch.name || "未命名角色",
            avatar: ch.avatar,
            groupId: null,
            lastModified: parseTimestamp(item.last_mes ?? item.lastModified),
            messageCount:
              item.chat_items !== undefined ? Number(item.chat_items) : null,
            preview: typeof item.mes === "string" ? item.mes.slice(0, 120) : "",
            _status: inspectJournalStatus(item.chat_metadata),
          });
        }
      } catch {
        /* Per-character read failure must not block the remaining shelf. */
      }
    });
  }

  const groups = Array.isArray(ctx?.groups) ? ctx.groups : [];
  for (const group of groups) {
    if (!group || typeof group !== "object" || group.id === undefined) continue;
    const chatIds = Array.isArray(group.chats) && group.chats.length
      ? group.chats
      : group.chat_id
        ? [group.chat_id]
        : [];
    for (const rawId of chatIds) {
      const chatId = normalizeChatFileName(rawId);
      if (!chatId) continue;
      pushBook({
        kind: "group",
        title: chatId,
        chatId,
        fileName: String(rawId),
        characterId: null,
        characterName: group.name || "群组存档",
        avatar: group.avatar_url || "",
        groupId: String(group.id),
        lastModified: parseTimestamp(group.date_last_chat),
        messageCount: null,
        preview: "",
      });
    }
  }

  // Always include the currently active chat even if not yet listed by the server.
  if (currentChatId) {
    if (currentGroupId !== null) {
      const group = groups.find((g) => String(g?.id) === currentGroupId);
      pushBook({
        kind: "group",
        title: normalizeChatFileName(currentChatId),
        chatId: normalizeChatFileName(currentChatId),
        fileName: currentChatId,
        characterId: null,
        characterName: group?.name || ctx?.name2 || "群组存档",
        avatar: group?.avatar_url || "",
        groupId: currentGroupId,
        lastModified: parseTimestamp(group?.date_last_chat) || Date.now(),
        messageCount: Array.isArray(ctx?.chat) ? ctx.chat.length : null,
        preview: "",
        _status: inspectJournalStatus(ctx?.chatMetadata),
      });
    } else if (currentCharId !== null) {
      const ch = characters[currentCharId];
      pushBook({
        kind: "character",
        title: normalizeChatFileName(currentChatId),
        chatId: normalizeChatFileName(currentChatId),
        fileName: currentChatId,
        characterId: currentCharId,
        characterName: ch?.name || ctx?.name2 || "当前存档",
        avatar: ch?.avatar || "",
        groupId: null,
        lastModified: parseTimestamp(ch?.date_last_chat) || Date.now(),
        messageCount: Array.isArray(ctx?.chat) ? ctx.chat.length : null,
        preview: "",
        _status: inspectJournalStatus(ctx?.chatMetadata),
      });
    }
  }

  books.sort(
    (a, b) =>
      Number(b.isCurrent) - Number(a.isCurrent) ||
      (b.lastModified || 0) - (a.lastModified || 0) ||
      b.title.localeCompare(a.title),
  );
  return books;
}

export async function readBook(ctx, book, options = {}) {
  if (!book || !book.chatId) throw Error("未指定要翻阅的存档");
  const fetchFn = options.fetch ?? globalThis.fetch;
  if (typeof fetchFn !== "function") throw Error("当前环境缺少网络读取能力");
  const headers = ctx?.getRequestHeaders?.() ?? {};
  const isGroup = book.kind === "group";
  const endpoint = isGroup ? "/api/chats/group/get" : "/api/chats/get";
  const payload = isGroup
    ? { id: book.chatId }
    : {
        ch_name: book.characterName || "",
        file_name: normalizeChatFileName(book.chatId),
        avatar_url: book.avatar || "",
      };
  const response = await fetchFn(endpoint, {
    method: "POST",
    cache: "no-store",
    headers,
    body: JSON.stringify(payload),
  });
  if (!response?.ok) throw Error("无法读取该存档：" + (response?.status ?? "网络错误"));
  const raw = await response.json();
  const { chatMetadata, messages } = splitChatFile(raw);
  const ownerRef = isGroup ? book.groupId : book.avatar || book.characterId;
  rememberBookStatus(book.kind, ownerRef, book.chatId, chatMetadata);

  const characters = Array.isArray(ctx?.characters) ? ctx.characters : [];
  const charIndex =
    !isGroup && book.avatar
      ? characters.findIndex((c) => c?.avatar === book.avatar)
      : -1;
  const resolvedCharId = isGroup
    ? null
    : charIndex >= 0
      ? charIndex
      : book.characterId ?? null;

  return {
    readOnly: true,
    chat: messages,
    chatMetadata,
    chatId: normalizeChatFileName(book.chatId),
    characterId: resolvedCharId,
    groupId: isGroup ? normalizeGroupId(book.groupId) : null,
    characters,
    groups: Array.isArray(ctx?.groups) ? ctx.groups : [],
    name1: ctx?.name1 ?? "",
    name2: book.characterName || ctx?.name2 || "",
    mainApi: ctx?.mainApi ?? "",
    maxContext: ctx?.maxContext,
    chatCompletionSettings: ctx?.chatCompletionSettings,
    extensionSettings: ctx?.extensionSettings,
    getRequestHeaders: () => headers,
    getTokenCountAsync: (text) =>
      ctx?.getTokenCountAsync
        ? ctx.getTokenCountAsync(text)
        : Promise.resolve(String(text ?? "").length),
    getPresetManager: (api) => ctx?.getPresetManager?.(api),
    substituteParams: (text) => ctx?.substituteParams?.(text) ?? text,
    setExtensionPrompt() {},
    updateChatMetadata() {},
    saveChat: async () => {
      throw Error("正在只读翻阅存档，请先打开对应聊天再进行保存或整理");
    },
    saveMetadata: async () => {
      throw Error("正在只读翻阅存档，请先打开对应聊天再进行保存或整理");
    },
  };
}

export async function openBookChat(ctx, book) {
  if (!ctx || !book || !book.chatId) throw Error("无法打开指定存档");
  if (book.kind === "group") {
    if (typeof ctx.openGroupChat !== "function")
      throw Error("当前酒馆接口不支持直接打开群组聊天");
    await ctx.openGroupChat(book.groupId, book.chatId);
    return;
  }
  const characters = Array.isArray(ctx.characters) ? ctx.characters : [];
  let targetId =
    book.avatar
      ? characters.findIndex((c) => c?.avatar === book.avatar)
      : -1;
  if (targetId < 0 && book.characterId !== null && book.characterId !== undefined)
    targetId = Number(book.characterId);
  if (targetId < 0 || !characters[targetId])
    throw Error("未找到该存档对应的角色卡");
  const currentCharId = normalizeCharacterId(ctx.characterId);
  if (
    normalizeGroupId(ctx.groupId) !== null ||
    currentCharId !== targetId
  ) {
    if (typeof ctx.selectCharacterById !== "function")
      throw Error("当前酒馆接口不支持自动切换角色");
    await ctx.selectCharacterById(targetId);
  }
  if (typeof ctx.openCharacterChat !== "function")
    throw Error("当前酒馆接口不支持直接切换聊天存档");
  await ctx.openCharacterChat(normalizeChatFileName(book.chatId));
}
