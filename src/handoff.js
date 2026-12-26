import { contextPlan, planKey } from "./auto-context.js";
import { hasActiveChat } from "./host-bridge.js";
import { KEY } from "./model.js";
import { RuntimeIndexCache } from "./perf-guard.js";

const handoffIndexCache = new RuntimeIndexCache(2);

export async function handoff(j, chat, contextSize, type) {
  const c = j.context(), s = j.db?.settings;
  j.registration = null;
  const epoch = j.epoch;
  if (
    j.isPluginDisabled?.() || s?.pluginDisabled ||
    s?.summaryMode === "disabled" || !s?.inject || !hasActiveChat(c) ||
    j.busy || j._summarizing || ["quiet", "impersonate"].includes(type)
  ) {
    c.setExtensionPrompt(KEY, "", 1, 0);
    j.preview = null;
    return;
  }
  const t0 = typeof performance?.now === "function" ? performance.now() : Date.now();
  try {
    await j.refresh();
    const key = planKey(j);
    // Warm read-only derived cache without touching chat_metadata or saveChat
    handoffIndexCache.getOrBuild(j.owner || j.db?.bookId || "default", j.db);
    // Delivery is independent of which sources the host kept in its request
    // copies. Do not mutate messages or require the optional symbols.ignore API.
    const plan = await contextPlan(j);
    if (key !== planKey(j) || j.epoch !== epoch || j.identity() !== j.owner) return;
    const result = await c.setExtensionPrompt(
      KEY, plan.channel === "extensionPrompt" ? plan.text : "",
      plan.position, plan.depth, false, plan.role,
    );
    if (epoch !== j.epoch || j.identity() !== j.owner || key !== planKey(j)) return;
    plan.registered = result !== false && plan.channel === "extensionPrompt" && !!plan.text;
    plan.gapSourceIds = j.src.filter(x=>x.system && x.owned &&
      (!plan.registered || !plan.coveredSourceIds.includes(x.id))).map(x=>x.id);
    j.registration = {key,plan};
    const elapsedMs = (typeof performance?.now === "function" ? performance.now() : Date.now()) - t0;
    j.preview = {
      ...plan,
      elapsedMs,
      label: !plan.registered ? "未登记扩展槽，实发未核实" : "已登记记忆注入通道（仍不等同网络发送成功）",
      replacedSources: [], contextSize, mode: s.injectMode,
    };
  } catch (e) {
    if (epoch !== j.epoch) return;
    c.setExtensionPrompt(KEY, "", 1, 0);
    j.preview = null;
    console.error("[Story Journal handoff]", e);
  }
}
