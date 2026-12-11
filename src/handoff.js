import { contextPlan } from "./auto-context.js";
import { hasActiveChat } from "./host-bridge.js";
import { KEY } from "./model.js";

export async function handoff(j, chat, contextSize, type) {
  const c = j.context(),
    s = j.db?.settings;
  if (
    j.isPluginDisabled?.() ||
    s?.pluginDisabled ||
    s?.summaryMode === "disabled" ||
    !s?.inject ||
    !hasActiveChat(c) ||
    j.busy ||
    ["quiet", "impersonate"].includes(type)
  ) {
    c.setExtensionPrompt(KEY, "", 1, 0);
    j.preview = null;
    return;
  }
  try {
    await j.refresh();
    const epoch = j.epoch;
    // Unknown generation types and macro mode never remove visible source
    // text. Macro expansion can happen later, so its presence cannot safely
    // authorize deleting a source at this point in the lifecycle.
    const canReplace =
      type === "normal" &&
      s.injectMode !== "macro" &&
      (!s.deliveryMode || s.deliveryMode === "independent");
    const available = new Set();
    if (canReplace)
      for (const message of chat) {
        const id = message.extra?.storyJournalId;
        if (id) available.add(id);
      }
    for (const source of j.src)
      if (source.owned && source.system) available.add(source.id);
    const plan = await contextPlan(j, canReplace ? available : null);
    if (j.epoch !== epoch || j.identity() !== j.owner) return;
    if (canReplace && plan.sourceIds.length && !c.symbols?.ignore)
      throw Error("当前酒馆缺少请求副本忽略标记，未进行替换");
    const covered = new Set(plan.sourceIds),
      ignored = [],
      replacements = [];
    if (canReplace)
      for (let i = 0; i < chat.length; i++) {
        const id = chat[i].extra?.storyJournalId;
        if (!id || !covered.has(id)) continue;
        const message = structuredClone(chat[i]);
        message.extra ??= {};
        message.extra[c.symbols.ignore] = true;
        replacements.push({ index: i, message, old: chat[i], id });
      }
    // Register the replacement memory before touching the request copies.
    c.setExtensionPrompt(
      KEY,
      s.injectMode === "macro" ||
        (s.deliveryMode && s.deliveryMode !== "independent")
        ? ""
        : plan.text,
      s.position,
      s.depth,
      false,
      s.role,
    );
    try {
      for (const replacement of replacements) {
        chat[replacement.index] = replacement.message;
        ignored.push(replacement.id);
      }
    } catch (e) {
      for (const replacement of replacements)
        chat[replacement.index] = replacement.old;
      throw e;
    }
    j.preview = {
      ...plan,
      label: "本次生成已核验的请求副本承接（仍不等同网络发送成功）",
      replacedSources: ignored,
      contextSize,
      mode: s.injectMode,
    };
  } catch (e) {
    c.setExtensionPrompt(KEY, "", 1, 0);
    j.preview = null;
    console.error("[Story Journal handoff]", e);
  }
}
