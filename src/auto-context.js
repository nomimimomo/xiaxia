import { chooseLayers, defaults, KEY, activeBranchId } from "./model.js";
import { canSpeakerKnow, estimateTokensConservative } from "./entity-registry.js";
import { recallNaturalMemories } from "./recall.js";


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
  // 零浪费弹性自然回忆补充：仅当存在 entityRegistry 且有预算时启用，0 命中时原文本零改动
  let recalls = [];
  let recallTokens = 0;
  let finalText = plan.text;
  let finalTokens = plan.tokens;
  const registryItems = j.db.entityRegistry?.items;
  if (Array.isArray(registryItems) && registryItems.length > 0 && allowance > 0 && s.inject) {
    const deliveredFloors = new Set();
    for (const seg of plan.segments ?? []) {
      for (const [a, b] of seg.ranges ?? []) {
        for (let f = a; f <= b; f++) deliveredFloors.add(f);
      }
    }
    const activeSpeaker = c.name2 ?? null;
    const rawHits = recallNaturalMemories({
      db: j.db,
      chat: Array.isArray(c.chat) ? c.chat : [],
      alreadyDeliveredFloors: deliveredFloors,
      maxResults: 3,
      activeSpeakers: activeSpeaker ? [activeSpeaker] : null,
      entityRegistry: registryItems,
    }).filter((hit) => canSpeakerKnow(hit.item?.raw ?? hit.item, activeSpeaker));
    const recallCap = Math.floor(allowance * 0.25);
    const chosenLines = [];
    for (const hit of rawHits) {
      const line = String(hit.item?.text ?? "").trim();
      if (!line) continue;
      const cost = estimateTokensConservative(line);
      if (recallTokens + cost > recallCap) continue;
      if (finalTokens + recallTokens + cost + (chosenLines.length === 0 ? 18 : 0) > allowance) continue;
      recalls.push(hit.item);
      chosenLines.push(line);
      recallTokens += cost;
    }
    if (chosenLines.length > 0) {
      const block = `<recalled_memories>\n${chosenLines.join("\n")}\n</recalled_memories>`;
      finalText = finalText ? `${finalText}\n${block}` : block;
      finalTokens += recallTokens + 18;
    }
  }
  const covered = new Set(plan.sourceIds);
  const reasons = new Set(plan.omitted.map(x=>x.reason));
  if (!s.inject) reasons.add("注入关闭");
  if (plan.emptyReason) reasons.add(plan.emptyReason);
  if (j.db.records.some(r=>r.displayOnly)) reasons.add("仅展示摘要不替代原文");
  if (j.db.records.some(r=>r.sourceState !== "complete")) reasons.add("来源未核实");
  return {
    ...status,...plan, text: finalText, tokens: finalTokens, recalls, recallTokens, ...placement,selected:!!finalText,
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
