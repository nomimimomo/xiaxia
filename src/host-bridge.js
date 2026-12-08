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

export function listConnectionProfiles(c) {
  const disabled = c?.extensionSettings?.disabledExtensions;
  if (Array.isArray(disabled) && disabled.includes("connection-manager")) {
    return {
      available: false,
      profiles: [],
      unsupported: [],
      reason:
        "酒馆「连接管理器（Connection Manager）」未启用，请先在酒馆启用并配置连接方案。",
    };
  }
  const svc = c?.ConnectionManagerRequestService;
  const rawList = c?.extensionSettings?.connectionManager?.profiles;
  const profiles = [];
  const unsupported = [];
  if (Array.isArray(rawList)) {
    const apiMap = c?.CONNECT_API_MAP;
    const allowed = (() => {
      try {
        return svc?.getAllowedTypes?.() ?? { openai: true, textgenerationwebui: true };
      } catch {
        return { openai: true, textgenerationwebui: true };
      }
    })();
    for (const p of rawList) {
      if (!p || typeof p !== "object" || !p.id) continue;
      const item = {
        id: String(p.id),
        name: String(p.name || p.id),
        api: String(p.api || ""),
        model: String(p.model || ""),
      };
      if (!p.api) {
        unsupported.push({ ...item, reason: "未绑定 API 类型" });
        continue;
      }
      let supported = false;
      let reason = "";
      if (typeof svc?.isProfileSupported === "function") {
        try {
          supported = !!svc.isProfileSupported(p);
          if (!supported) reason = "当前连接类型暂不支持独立摘要请求";
        } catch {
          supported = false;
          reason = "连接配置包含酒馆未识别的 API 类型";
        }
      } else if (apiMap && typeof apiMap === "object") {
        const mapped = apiMap[p.api];
        if (!mapped || !Object.hasOwn(allowed, mapped.selected)) {
          supported = false;
          reason = "当前连接类型暂不支持独立摘要请求";
        } else {
          supported =
            mapped.selected === "openai"
              ? !!mapped.source
              : mapped.selected === "textgenerationwebui"
                ? !!mapped.type
                : false;
          if (!supported) reason = "连接配置缺少必要的 API 来源信息";
        }
      } else {
        supported = true;
      }
      if (supported) profiles.push({ ...item, supported: true });
      else unsupported.push({ ...item, supported: false, reason });
    }
    return {
      available: typeof svc?.sendRequest === "function" || profiles.length > 0,
      profiles,
      unsupported,
      reason: profiles.length
        ? ""
        : unsupported.length
          ? "已读取到酒馆连接配置，但均暂不支持独立请求或未绑定 API。"
          : "酒馆中尚未创建可用的独立连接配置，请先在酒馆「连接管理器」中新建。",
    };
  }
  if (typeof svc?.getSupportedProfiles === "function") {
    try {
      const list = svc.getSupportedProfiles() ?? [];
      for (const p of list) {
        if (!p || !p.id) continue;
        profiles.push({
          id: String(p.id),
          name: String(p.name || p.id),
          api: String(p.api || ""),
          model: String(p.model || ""),
          supported: true,
        });
      }
      return {
        available: true,
        profiles,
        unsupported: [],
        reason: profiles.length
          ? ""
          : "酒馆中尚未创建可用的独立连接配置，请先在酒馆「连接管理器」中新建。",
      };
    } catch (e) {
      return {
        available: false,
        profiles: [],
        unsupported: [],
        reason: "读取酒馆独立连接失败：" + (e?.message || "未知原因"),
      };
    }
  }
  return {
    available: false,
    profiles: [],
    unsupported: [],
    reason: "当前酒馆环境未提供独立连接管理接口（ConnectionManagerRequestService）。",
  };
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
