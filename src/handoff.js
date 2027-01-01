import { contextPlan, planKey, planScope, resolveInterceptorPolicy, interceptorView } from "./auto-context.js";
export { resolveInterceptorPolicy, filterRecordsForInterceptorChat } from "./auto-context.js";
import { hasActiveChat } from "./host-bridge.js";
import { KEY } from "./model.js";

import { RECALL_KEY, previewWatermark } from "./cache-split.js";

export function enqueuePromptWrite(j, fn) {
  const prev = j._promptWriteChain ?? Promise.resolve();
  j._promptWriteChain = prev.catch(() => {}).then(fn);
  return j._promptWriteChain;
}

export async function clearPrompts(c) {
  for (const key of [RECALL_KEY, KEY]) {
    try { await c.setExtensionPrompt(key, "", 1, 0); } catch {}
  }
}

// An untouched legacy journal must retain its one-call registration contract.
const recallOwners = new WeakSet();
function needsRecallClear(j, c) {
  return recallOwners.has(j) || j.db?.settings?.cacheSplitMode !== undefined ||
    j.preview?.cacheSplit || c.extensionPrompts?.[RECALL_KEY] || c.extensionPrompts?.has?.(RECALL_KEY);
}

// Run inside the shared queue so rollback cannot erase a successor's writes.
export async function writePrompts(j, c, plan, placement, enabled, split, current) {
  const { position, depth, role } = placement;
  let committed = false;
  try {
    if (!current()) return false;
    if (split && enabled) {
      recallOwners.add(j);
      const z = plan.cacheSplit;
      if (!z?.enabled) return false;
      if (await c.setExtensionPrompt(KEY, z.zoneAText, position, depth, false, role) === false ||
          !current()) return false;
      if (await c.setExtensionPrompt(RECALL_KEY, z.zoneBText, 1, z.zoneBDepth, false, role) === false)
        return false;
    } else if (enabled && !needsRecallClear(j, c)) {
      if (await c.setExtensionPrompt(KEY, plan.text, position, depth, false, role) === false) return false;
    } else {
      // Dispatch in order without yielding and drain both host promises before releasing the queue.
      const results = await Promise.allSettled([
        [RECALL_KEY, "", 1, 0],
        [KEY, enabled ? plan.text : "", position, depth, false, role],
      ].map(async args => c.setExtensionPrompt(...args)));
      for (const r of results) if (r.status === "rejected") throw r.reason;
      if (results.some(r => r.value === false)) return false;
    }
    committed = current();
    return committed;
  } finally {
    if (!committed) await clearPrompts(c);
  }
}

export async function handoff(j, chat, contextSize, type, options = {}) {
  const c = j.context(), s = j.db?.settings;
  const policy = resolveInterceptorPolicy(options?.dryRun || options?.dry_run === true || type?.dry_run === true ? "dry_run" : type, chat, c.chat);
  if (policy.dryRun) {
    if (type === "quiet" || type === "impersonate" || !s?.inject || !hasActiveChat(c))
      return { text: "", tokens: 0, chosen: [], registered: false, scope: planScope(j) };
    const key = planKey(j);
    const view = interceptorView(j, policy, chat);
    // Selection reconciles provenance in place, including nested dates and derived rows.
    if (s.cacheSplitMode === true) view.db = structuredClone(view.db);
    const plan = await contextPlan(view, null, options?.explainPrequels);
    return key === planKey(j) && (!j.identity || j.identity() === j.owner) ? plan : null;
  }
  const seq = (j._handoffSeq = (j._handoffSeq ?? 0) + 1);
  const revoke = () => enqueuePromptWrite(j, async () => {
    if (j._handoffSeq !== seq) return;
    await clearPrompts(c);
    if (j._handoffSeq === seq) j.preview = null;
  });
  j.registration = null;
  const epoch = j.epoch;
  if (
    j.isPluginDisabled?.() || s?.pluginDisabled ||
    s?.summaryMode === "disabled" || !s?.inject || !hasActiveChat(c) ||
    j.busy || j._summarizing || policy.clear
  ) {
    return revoke();
  }
  const t0 = typeof performance?.now === "function" ? performance.now() : Date.now();
  try {
    if (policy.allowSideEffects) await j.refresh();
    if (j._handoffSeq !== seq) return;
    if (j.epoch !== epoch || j.identity() !== j.owner) {
      // A stale single-slot refresh has no authority to touch the new chat.
      if (needsRecallClear(j, c)) return revoke();
      return;
    }
    const key = planKey(j);
    const view = policy.allowSideEffects ? j : interceptorView(j, policy, chat);
    const plan = await contextPlan(view);
    const current = () => j._handoffSeq === seq && j.epoch === epoch &&
      j.identity() === j.owner && !j.isPluginDisabled?.() && hasActiveChat(j.context()) && key === planKey(j);
    await enqueuePromptWrite(j, async () => {
      if (j._handoffSeq !== seq) return;
      const enabled = plan.channel === "extensionPrompt";
      const ok = await writePrompts(j, c, plan, plan, enabled, s.cacheSplitMode === true, current);
      if (j._handoffSeq !== seq) return;
      if (!ok) { j.preview = null; return; }
      plan.registered = enabled && !!plan.text;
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
        cacheWatermark: previewWatermark(c, plan, contextSize, s),
        label: !plan.registered ? "未登记扩展槽，实发未核实" : "已登记记忆注入通道（仍不等同网络发送成功）",
        replacedSources: [], contextSize, mode: s.injectMode,
      };
    });
  } catch (e) {
    await revoke();
    console.error("[Story Journal handoff]", e);
  }
}
