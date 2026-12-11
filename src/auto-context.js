import { chooseLayers, slidingWindowState } from "./model.js";

export async function contextPlan(j, available = null) {
  if (j.isPluginDisabled?.()) return {
    text: "", tokens: 0, chosen: [], omitted: [], sourceIds: [], capacity: null,
    emptyReason: "插件已停用", position: j.db.settings.position, depth: j.db.settings.depth, role: j.db.settings.role,
  };
  const c = j.context(),
    max = Number(c.maxContext),
    s = j.db.settings;
  let allowance = s.budget;
  let estimation = null;
  if (Number.isFinite(max) && max > 0) {
    const win = slidingWindowState(j.db, j.src);
    const recentSources =
      s.window > 0
        ? [
            ...win.windowTurns.flatMap((t) => t.sources),
            ...(win.turns.trailingUsers ?? []),
          ]
        : [];
    const recent = recentSources.map((x) => x.raw).join("\n");
    const preset = c.chatCompletionSettings;
    const refs =
      preset?.prompt_order?.find(
        (x) => String(x.character_id) === String(c.characterId),
      )?.order ??
      preset?.prompt_order?.[0]?.order ??
      [];
    const enabled = new Set(refs.filter((x) => x.enabled).map((x) => x.identifier));
    const base = (preset?.prompts ?? [])
      .filter((x) => !x.marker && enabled.has(x.identifier))
      .map((x) => x.content ?? "")
      .join("\n");
    const fixed = await c.getTokenCountAsync(recent + "\n" + base);
    const output =
      Number(c.chatCompletionSettings?.openai_max_tokens ?? s.outputBudget) ||
      2000;
    allowance = Math.max(
      0,
      Math.min(Math.floor(max / 3), max - fixed - output - Math.ceil(max * 0.1)),
    );
    estimation = {
      contextLimit: max,
      estimatedFixed: fixed,
      reservedOutput: output,
      availableForMemory: allowance,
      label: "按可见正文与预设估算；酒馆还会合并其他原生上下文",
    };
  }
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
    selected,
    j.src,
    (t) => c.getTokenCountAsync(t),
    available,
  );
  plan.capacity = estimation;
  return plan;
}
