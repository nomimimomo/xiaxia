import { alignCutBeyondOrphanTools, computeSafeChunkCut } from "./cache-guard.js";

// Readers only. The host owns the freeze watermark and the original chat.
export function createChunkCutHandler({ getSettings, getWatermark, probeCachingDepth }) {
  return async function onBeforeCombinePrompts(payload) {
    if (!payload || payload.type === "quiet" || payload.type === "impersonate") return;
    const settings = getSettings?.();
    if (settings?.chunkCutEnabled !== true || settings.pluginDisabled) return;
    const descriptor = Object.getOwnPropertyDescriptor(payload, "chat");
    const chat = descriptor?.value;
    if (!Array.isArray(chat)) return;
    const dry = payload.dryRun === true || payload.dry_run === true;
    if (!dry) {
      const host = globalThis.SillyTavern?.getContext?.();
      const context = payload.context ?? host;
      if (!descriptor.writable || !Array.isArray(context?.chat) || payload === context ||
          payload === host || chat === context.chat || chat === host?.chat) return;
    }
    const watermark = getWatermark?.();
    const frozen = watermark?.frozenUpToFloor ?? watermark;
    if (!Number.isSafeInteger(frozen) || frozen < 0) return;
    const depth = probeCachingDepth?.() ?? -1;
    if (!Number.isSafeInteger(depth)) return;
    const keep = settings.chunkMinKeep ?? settings.minKeep;
    const minKeep = Number.isSafeInteger(keep) && keep >= 0 ? keep : 4;
    const chunkStep = settings.chunkStep ?? settings.cacheFreezeStep ?? 10;
    const { cutIdx } = computeSafeChunkCut(chat, { minKeep, chunkStep });
    const ceiling = Math.min(chat.length, frozen + 1);
    const cut = alignCutBeyondOrphanTools(chat, Math.min(cutIdx, ceiling), depth,
      Math.max(minKeep, chat.length - ceiling));
    const slice = chat.slice(cut);
    if (!dry && cut) payload.chat = slice;
    return slice;
  };
}

export function resolveOutletPanelState(settings, probeResult) {
  const enabledPersisted = settings?.namedOutlets === true;
  const supported = probeResult?.supported === true;
  const warnings = [...new Set((probeResult?.misplacements ?? []).map(({ zone }) =>
    zone.startsWith("character.") ? "角色卡" : zone === "authorsNote" ? "Author's Note" : "World Info"))];
  const degradedReason = !supported ? "宿主未支持" : probeResult.nameValid === false ? "宏名称不匹配" :
    warnings.length ? "宏位置有误" : settings?.cacheSplitMode !== true ? "双区缓存未开启" : "";
  return { enabledPersisted, supported, effectiveActive: enabledPersisted && !degradedReason,
    degradedReason, macroText: "{{outlet::SJ_Stable}}", warnings };
}
