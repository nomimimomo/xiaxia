// SillyTavern host adapter: resolves chat identity, normalizes save readback
// fingerprints, reads independent API profiles safely, and isolates optional
// host DOM synchronization so backend modules run cleanly without a DOM.

export function normalizeChatFileName(name) {
  return String(name ?? "").replace(/\.jsonl$/i, "");
}

export function normalizeCharacterId(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
  const text = String(value).trim();
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text);
  return text;
}

export function normalizeGroupId(value) {
  if (value === undefined || value === null || value === "") return null;
  return String(value);
}

export function resolveChatId(c) {
  if (!c || typeof c !== "object") return null;
  const direct = c.chatId;
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  try {
    const current = c.getCurrentChatId?.();
    if (typeof current === "string" && current.trim()) return current.trim();
  } catch {}
  const gid = normalizeGroupId(c.groupId);
  if (gid && Array.isArray(c.groups)) {
    const group = c.groups.find((g) => String(g?.id) === gid);
    if (typeof group?.chat_id === "string" && group.chat_id.trim())
      return group.chat_id.trim();
  }
  const cid = normalizeCharacterId(c.characterId);
  if (cid !== null && Array.isArray(c.characters)) {
    const ch = c.characters[cid];
    if (typeof ch?.chat === "string" && ch.chat.trim()) return ch.chat.trim();
  }
  return null;
}

export function hasActiveChat(c) {
  return resolveChatId(c) !== null;
}

export function chatIdentity(c) {
  const gid = normalizeGroupId(c?.groupId);
  const cid = gid !== null ? null : normalizeCharacterId(c?.characterId);
  const chatId = resolveChatId(c);
  return JSON.stringify([gid, cid, chatId]);
}

export function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value))
    return (
      "[" +
      value
        .map((item) => (item === undefined ? "null" : canonicalJson(item)))
        .join(",") +
      "]"
    );
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return (
    "{" +
    keys.map((k) => JSON.stringify(k) + ":" + canonicalJson(value[k])).join(",") +
    "}"
  );
}

export function extractChatMetadata(data) {
  if (!Array.isArray(data) || !data.length) return null;
  const first = data[0];
  if (first && typeof first === "object" && Object.hasOwn(first, "chat_metadata"))
    return first.chat_metadata ?? {};
  const header = data.find(
    (item) =>
      item && typeof item === "object" && Object.hasOwn(item, "chat_metadata"),
  );
  return header ? (header.chat_metadata ?? {}) : null;
}

export function splitChatFile(data) {
  if (!Array.isArray(data) || !data.length)
    return { chatMetadata: {}, messages: [] };
  const first = data[0];
  const isHeader =
    first &&
    typeof first === "object" &&
    (Object.hasOwn(first, "chat_metadata") ||
      (Object.hasOwn(first, "user_name") &&
        Object.hasOwn(first, "character_name") &&
        !Object.hasOwn(first, "mes")));
  if (isHeader) {
    return {
      chatMetadata:
        first.chat_metadata && typeof first.chat_metadata === "object"
          ? structuredClone(first.chat_metadata)
          : {},
      messages: data.slice(1),
    };
  }
  return { chatMetadata: {}, messages: data.slice() };
}


export function listConnectionProfiles(context, binding = "") {
  const profiles = [], unsupported = [];
  const result = (state, reason, bindingValid = false) => ({
    state, reason, profiles, unsupported, bindingValid,
    available: state === "ready" || state === "invalidBinding",
    canSend: state === "ready" && bindingValid,
  });
  try {
    const c = typeof context === "function" ? context() : context;
    const settings = c?.extensionSettings;
    if (!settings) return result("loading", "等待酒馆设置加载");
    if (settings.disabledExtensions?.includes("connection-manager"))
      return result("disabled", "连接管理器未启用");
    const svc = c.ConnectionManagerRequestService;
    if (typeof svc?.sendRequest !== "function")
      return result("serviceMissing", "连接管理器缺少独立请求服务");
    const raw = settings.connectionManager?.profiles;
    // One malformed provider can make the host's aggregate filter throw.
    let supported;
    try { supported = svc.getSupportedProfiles?.(); }
    catch {
      if (!Array.isArray(raw) || typeof svc.isProfileSupported !== "function") throw Error();
    }
    const list = raw ?? supported;
    if (!Array.isArray(list) || (supported !== undefined && !Array.isArray(supported)))
      throw Error();
    if (!list.length) return result("empty", "连接管理器尚无配置");
    const ids = new Set(), duplicates = new Set();
    for (const p of list) {
      if (ids.has(p?.id)) duplicates.add(p?.id);
      ids.add(p?.id);
    }
    let failed = false;
    for (const p of list) {
      const id = p?.id;
      if (typeof id !== "string" || !id.trim() || id !== id.trim()) continue;
      const item = {id, name:String(p.name || id), api:String(p.api || ""), model:String(p.model || "")};
      let ok = false;
      try {
        if (!duplicates.has(id) && item.api && (!supported || supported.some(x=>x?.id === id))) {
          if (typeof svc.isProfileSupported === "function") ok = svc.isProfileSupported(p) === true;
          else if (supported) ok = true;
          else if (c.CONNECT_API_MAP) {
            const m = c.CONNECT_API_MAP[item.api];
            const allowed = svc.getAllowedTypes?.() ?? {openai:true,textgenerationwebui:true};
            ok = !!m && Object.hasOwn(allowed,m.selected) && allowed[m.selected] !== false &&
              (m.selected === "openai" ? !!m.source : m.selected === "textgenerationwebui" && !!m.type);
          } else ok = item.api === "openai";
        }
      } catch { failed = true; }
      if (ok) profiles.push({...item,supported:true});
      else unsupported.push({...item,reason:"配置重复、不完整或连接类型暂不支持"});
    }
    if (!profiles.length) return failed ? result("readError","连接能力校验失败")
      : result("unsupported","没有受支持的独立连接");
    const valid = profiles.some(p=>p.id === binding);
    if (binding && !valid) return result("invalidBinding","所选独立连接已失效或暂不支持");
    return result("ready", valid ? "" : "请选择独立 API 连接", valid);
  } catch {
    profiles.length = unsupported.length = 0;
    return result("readError", "读取连接管理器失败，请刷新");
  }
}

export function setFloatingPromptDom(text) {
  const input = globalThis.document?.querySelector?.("#extension_floating_prompt");
  if (input) input.value = String(text ?? "");
}

export async function withMaskedFloatingPrompt(shouldMask, fn, shouldRestore) {
  const input = globalThis.document?.querySelector?.("#extension_floating_prompt");
  const previous = input?.value;
  if (input && shouldMask) {
    input.value = String(previous ?? "").replace(
      /<!-- story-journal:start -->[\s\S]*?<!-- story-journal:end -->/,
      "",
    );
  }
  try {
    return await fn();
  } finally {
    if (input && previous !== undefined && (!shouldRestore || shouldRestore())) {
      input.value = previous;
    }
  }
}

export function setMessageHiddenDom(index, hidden) {
  const node = globalThis.document?.querySelector?.(
    `#chat .mes[mesid="${index}"]`,
  );
  if (node) node.setAttribute("is_system", String(!!hidden));
}

// Cross-check live SillyTavern host signals to avoid false-positive "generation in progress"
// locks when a previous generation ended abnormally or a quiet prompt fired GENERATION_STARTED.
// Returns `true` if definitely generating, `false` if definitely idle, or `null` if unknown.
export function detectHostGenerating(c) {
  if (typeof c?.isGenerating === "boolean") return c.isGenerating;
  if (c?.streamingProcessor) {
    if (typeof c.streamingProcessor.isFinished === "boolean") {
      return !c.streamingProcessor.isFinished;
    }
    return true;
  }
  const doc = globalThis.document;
  if (doc && typeof doc.querySelector === "function") {
    const stopBtn = doc.querySelector("#mes_stop");
    const sendBtn = doc.querySelector("#send_but");
    if (stopBtn && sendBtn) {
      const stopHidden =
        stopBtn.hidden ||
        stopBtn.style?.display === "none" ||
        stopBtn.classList?.contains?.("displayNone") ||
        (typeof globalThis.window?.getComputedStyle === "function" &&
          globalThis.window.getComputedStyle(stopBtn)?.display === "none");
      const sendVisible =
        !sendBtn.hidden &&
        sendBtn.style?.display !== "none" &&
        !sendBtn.classList?.contains?.("displayNone") &&
        (typeof globalThis.window?.getComputedStyle !== "function" ||
          globalThis.window.getComputedStyle(sendBtn)?.display !== "none");
      if (stopHidden && sendVisible) return false;
      if (!stopHidden && !sendVisible) return true;
    }
  }
  return null;
}
