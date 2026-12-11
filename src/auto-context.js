import { chooseLayers, defaults, KEY } from "./model.js";

export async function contextPlan(j, available = null) {
  const s = j.db.settings;
  const channel = s.deliveryMode === "note" ? "note"
    : s.deliveryMode === "world" ? "world"
    : s.injectMode === "macro" ? "macro" : "extensionPrompt";
  const placement = {
    channel, key: KEY, position: s.position, depth: s.depth, role: s.role,
  };
  if (j.isPluginDisabled?.()) return {
    text: "", tokens: 0, chosen: [], omitted: [], sourceIds: [], capacity: null,
    emptyReason: "插件已停用", ...placement,
  };
  const c = j.context(), max = Number(c.maxContext);
  const configured = Number(s.budget);
  const budget = Number.isFinite(configured) && configured >= 0
    ? configured : defaults.budget;
  // The host owns its preset/output budget. Never subtract estimates from the
  // user's memory allocation; only a known, smaller context limit can cap it.
  const allowance = Number.isFinite(max) && max > 0 ? Math.min(budget, max) : budget;
  const selected = {
    ...j.db,
    settings: {
      ...s,
      budget: allowance,
      injectFloors: true,
      injectMonths: true,
      injectYears: true,
      injectEvents: true,
      anniversaryInject: true,
    },
  };
  const plan = await chooseLayers(
    selected, j.src, (t) => c.getTokenCountAsync(t), available,
  );
  return {
    ...plan, ...placement,
    emptyReason: plan.text ? "" : allowance === 0
      ? "记忆预算设为 0，请在设置中增加预算" : plan.emptyReason || "没有可用的记忆文本",
    capacity: {
      contextLimit: Number.isFinite(max) && max > 0 ? max : null,
      configuredBudget: budget,
      availableForMemory: allowance,
      label: allowance < budget ? "记忆预算受宿主上下文上限限制" : "使用显式记忆预算；不扣减预设估算",
    },
  };
}
