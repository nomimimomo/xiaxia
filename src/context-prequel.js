import { freezePrequelRecord, mergeWithPrequelBudget, validatePrequelRefs, claimKind } from "./prequel.js";
import { prequelStore } from "./prequel-store.js";

export function escapeTagBoundary(text, tagName = "prequel_memories") {
  const safe = tagName.replace(/[^a-z0-9_-]/gi, "");
  return String(text).replace(new RegExp("<(?=\\s*/?\\s*" + safe + "\\b)", "gi"), "&lt;");
}

function scope(j) {
  return JSON.stringify([j.context?.()?.chatId ?? j.chatId, j.owner, j.epoch, j.db?.settings?.prequelRefs]);
}

export function createPrequelWarmupController(store = prequelStore) {
  const states = new WeakMap();
  return {
    warmup(j) {
      const key = scope(j), old = states.get(j);
      if (old?.key === key) return old.promise;
      const refs = j.db?.settings?.prequelRefs;
      if (!old && refs == null) return Promise.resolve(j.prequelRecords ?? []);
      const state = { key };
      states.set(j, state);
      j.prequelRecords = Object.freeze([]);
      state.promise = (async () => {
        if (!validatePrequelRefs(refs)) return [];
        const groups = await Promise.all(refs.filter(r => r.enabled).map(async ref => {
          try {
            const b = await store.get(ref.sourceKey);
            if (!b || b.contentHash !== ref.contentHash) return [];
            return [...b.payload.records, ...(b.payload.guards ?? [])].map(r => freezePrequelRecord(r, ref));
          } catch { return []; }
        }));
        if (states.get(j) !== state || key !== scope(j)) return [];
        return j.prequelRecords = Object.freeze(groups.flat());
      })();
      return state.promise;
    },
    isCurrent(j, records) {
      const state = states.get(j);
      return records === j.prequelRecords && (!state || state.key === scope(j));
    },
    invalidate(j) { states.delete(j); j.prequelRecords = Object.freeze([]); },
  };
}

export const prequelWarmup = createPrequelWarmupController();

export async function buildPrequelPromptSection({
  prequelRecords, activeSpeaker, isGroupChat, allowance, currentText = "", currentTokens = 0,
  currentLayers = [], getTokenCountAsync,
}) {
  if (!prequelRecords?.length || !(allowance > 0)) return "";
  const rows = mergeWithPrequelBudget({
    prequelRecords, activeSpeaker, failClosedOnMissingSpeaker: isGroupChat,
    totalTokenBudget: allowance, currentLayers: [{ tokens: currentTokens },
      ...currentLayers.map(r => ({ factHash: r.factHash, tokens: 0 }))],
  });
  const lines = rows.map(r => {
    const label = claimKind(r) === "fact" ? "事实" : "非事实";
    return escapeTagBoundary("【" + label + "】" + (r.period ?? r.occurredDate ?? "") +
      " " + (r.text ?? r.summary ?? r.content));
  });
  // Trim lowest-priority rows first. Count both the wrapper and the final joined prompt.
  while (lines.length) {
    const section = '<prequel_memories readonly="true">\n' + lines.join("\n") + "\n</prequel_memories>";
    const cost = await getTokenCountAsync(section);
    if (Number.isFinite(cost) && cost >= 0 && cost <= allowance / 4) {
      const total = await getTokenCountAsync(currentText ? currentText + "\n" + section : section);
      if (Number.isFinite(total) && total >= 0 && total <= allowance) return section;
    }
    lines.pop();
  }
  return "";
}
