import { contextPlan } from "./auto-context.js";
import { hasActiveChat } from "./host-bridge.js";
import { KEY } from "./model.js";

export async function handoff(j, chat, contextSize, type) {
  const c = j.context(), s = j.db?.settings;
  if (
    j.isPluginDisabled?.() || s?.pluginDisabled ||
    s?.summaryMode === "disabled" || !s?.inject || !hasActiveChat(c) ||
    j.busy || j._summarizing || ["quiet", "impersonate"].includes(type)
  ) {
    c.setExtensionPrompt(KEY, "", 1, 0);
    j.preview = null;
    return;
  }
  try {
    await j.refresh();
    const epoch = j.epoch;
    // Delivery is independent of which sources the host kept in its request
    // copies. Do not mutate messages or require the optional symbols.ignore API.
    const plan = await contextPlan(j);
    if (j.epoch !== epoch || j.identity() !== j.owner) return;
    c.setExtensionPrompt(
      KEY, plan.channel === "extensionPrompt" ? plan.text : "",
      plan.position, plan.depth, false, plan.role,
    );
    j.preview = {
      ...plan,
      label: "已登记记忆注入通道（仍不等同网络发送成功）",
      replacedSources: [], contextSize, mode: s.injectMode,
    };
  } catch (e) {
    c.setExtensionPrompt(KEY, "", 1, 0);
    j.preview = null;
    console.error("[Story Journal handoff]", e);
  }
}
