import { contextPlan, planKey, planScope, resolveInterceptorPolicy, interceptorView } from "./auto-context.js";
export { resolveInterceptorPolicy, filterRecordsForInterceptorChat } from "./auto-context.js";
import { hasActiveChat } from "./host-bridge.js";
import { KEY } from "./model.js";

export async function handoff(j, chat, contextSize, type, options = {}) {
  const c = j.context(), s = j.db?.settings;
  const policy = resolveInterceptorPolicy(options?.dryRun ? "dry_run" : type, chat, c.chat);
  if (policy.dryRun) {
    if (type === "quiet" || type === "impersonate" || !s?.inject || !hasActiveChat(c))
      return { text: "", tokens: 0, chosen: [], registered: false, scope: planScope(j) };
    const key = planKey(j);
    const plan = await contextPlan(interceptorView(j, policy, chat), null, options?.explainPrequels);
    return key === planKey(j) && (!j.identity || j.identity() === j.owner) ? plan : null;
  }
  const seq = (j._handoffSeq = (j._handoffSeq ?? 0) + 1);
  const enqueuePromptWrite = (fn) => {
    const prev = j._promptWriteChain ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    j._promptWriteChain = next;
    return next;
  };
  j.registration = null;
  const epoch = j.epoch;
  if (
    j.isPluginDisabled?.() || s?.pluginDisabled ||
    s?.summaryMode === "disabled" || !s?.inject || !hasActiveChat(c) ||
    j.busy || j._summarizing || policy.clear
  ) {
    await enqueuePromptWrite(async () => {
      if (j._handoffSeq !== seq) return;
      try { await c.setExtensionPrompt(KEY, "", 1, 0); } catch {}
    });
    if (j._handoffSeq === seq) j.preview = null;
    return;
  }
  const t0 = typeof performance?.now === "function" ? performance.now() : Date.now();
  try {
    if (policy.allowSideEffects) await j.refresh();
    if (j._handoffSeq !== seq || j.epoch !== epoch || j.identity() !== j.owner) return;
    const key = planKey(j);
    const view = policy.allowSideEffects ? j : interceptorView(j, policy, chat);
    const plan = await contextPlan(view);
    if (j._handoffSeq !== seq || key !== planKey(j) || j.epoch !== epoch || j.identity() !== j.owner) return;
    await enqueuePromptWrite(async () => {
      if (j._handoffSeq !== seq || key !== planKey(j) || j.epoch !== epoch || j.identity() !== j.owner) return;
      const result = await c.setExtensionPrompt(
        KEY, plan.channel === "extensionPrompt" ? plan.text : "",
        plan.position, plan.depth, false, plan.role,
      );
      if (epoch !== j.epoch || j.identity() !== j.owner || key !== planKey(j)) {
        if (j._handoffSeq === seq) {
          try { await c.setExtensionPrompt(KEY, "", 1, 0); } catch {}
          j.registration = null;
          j.preview = null;
        }
        return;
      }
      if (j._handoffSeq !== seq) return;
      plan.registered = result !== false && plan.channel === "extensionPrompt" && !!plan.text;
      const covered = new Set(plan.coveredSourceIds);
      const gapSourceIds = [];
      const src = j.src;
      for (let i = 0; i < src.length; i++) {
        const x = src[i];
        if (x.system && x.owned && (!plan.registered || !covered.has(x.id))) {
          gapSourceIds.push(x.id);
        }
      }
      plan.gapSourceIds = gapSourceIds;
      // A request-specific projection never authorizes automatic hiding.
      if (policy.allowSideEffects) j.registration = { key, plan };
      const elapsedMs = (typeof performance?.now === "function" ? performance.now() : Date.now()) - t0;
      j.preview = {
        ...plan,
        elapsedMs,
        label: !plan.registered ? "未登记扩展槽，实发未核实" : "已登记记忆注入通道（仍不等同网络发送成功）",
        replacedSources: [], contextSize, mode: s.injectMode,
      };
    });
  } catch (e) {
    if (epoch !== j.epoch) return;
    await enqueuePromptWrite(async () => {
      if (j._handoffSeq !== seq) return;
      try { await c.setExtensionPrompt(KEY, "", 1, 0); } catch {}
    });
    if (j._handoffSeq === seq) j.preview = null;
    console.error("[Story Journal handoff]", e);
  }
}
