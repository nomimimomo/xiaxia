import { chooseLayers, defaults, KEY, activeBranchId } from "./model.js";


export function planScope(j) {
  return {owner:j.owner,epoch:j.epoch,bookId:j.db.bookId,branchId:activeBranchId(j.db),
    window:j.db.settings.window,revision:j.db.revision};
}

export function planKey(j) {
  const {settings,records,archives,events,anniversaries} = j.db;
  return JSON.stringify([planScope(j),settings,records,archives,events,anniversaries,
    j.src.map(s=>[s.id,s.hash,s.index])]);
}

export async function contextPlan(j, available = null) {
  const s = j.db.settings;
  const channel = s.deliveryMode === "note" ? "note"
    : s.deliveryMode === "world" ? "world"
    : s.injectMode === "macro" ? "macro" : "extensionPrompt";
  const placement = {
    channel, key: KEY, position: s.position, depth: s.depth, role: s.role,
  };

  const scope = planScope(j);
  const all = j.src.filter(x=>!x.isTrueSystem).map(x=>x.id);
  const status = {scope,registered:false,sent:null,selected:false,segments:[],
    coveredSourceIds:[],uncoveredSourceIds:all,reasons:[]};
  if (j.isPluginDisabled?.()) return {
    ...status,reasons:["插件已停用"],
    text: "", tokens: 0, chosen: [], omitted: [], sourceIds: [], capacity: null,
    emptyReason: s.inject ? "插件已停用" : "注入关闭", ...placement,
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
    // A legacy standalone month may be read in a local selection preview only.
    requireCompleteSources: true,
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
  const covered = new Set(plan.sourceIds);
  const reasons = new Set(plan.omitted.map(x=>x.reason));
  if (!s.inject) reasons.add("注入关闭");
  if (plan.emptyReason) reasons.add(plan.emptyReason);
  if (j.db.records.some(r=>r.displayOnly)) reasons.add("仅展示摘要不替代原文");
  if (j.db.records.some(r=>r.sourceState !== "complete")) reasons.add("来源未核实");
  return {
    ...status,...plan, ...placement,selected:!!plan.text,
    coveredSourceIds:plan.sourceIds,
    uncoveredSourceIds:all.filter(id=>!covered.has(id)),
    reasons:[...reasons],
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
