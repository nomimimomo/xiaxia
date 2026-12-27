import { freezePrequelRecord, mergeWithPrequelBudget, validatePrequelRefs, claimKind, visiblePrequels } from "./prequel.js";
import { prequelStore } from "./prequel-store.js";
import { scopedAccessAllowed } from "./prequel-bundle.js";
import { cleanPlaceholder } from "./epistemic.js";

export function escapeTagBoundary(text, tagName = "prequel_memories") {
  const safe = tagName.replace(/[^a-z0-9_-]/gi, "");
  return String(text).replace(new RegExp("<(?=\\s*/?\\s*" + safe + "\\b)", "gi"), "&lt;");
}

const validSpeaker = (v) => {
  const s = cleanPlaceholder(v);
  return !s || s === "0" ? null : s;
};

function scope(j) {
  const ctx = j.context?.(), settings = j.db?.settings;
  const speaker = validSpeaker(settings?.activeSpeaker ?? ctx?.name2 ?? j.activeSpeaker);
  const groupId = ctx?.groupId ?? settings?.groupId ?? j.groupId;
  const group = j.isGroupChat || [ctx?.groupId, settings?.groupId, j.groupId].some(id => id === 0 || Boolean(id));
  const chat = JSON.stringify([ctx?.chatId ?? j.chatId, j.owner, j.epoch]);
  const key = JSON.stringify([chat, settings?.prequelRefs, speaker, group, String(groupId ?? "")]);
  return { key, chat, speaker, group };
}

function permitted(records, speaker, group) {
  if (group && !speaker) return [];
  // Keep denied floor aliases in the source graph until all dependents are checked.
  const guarded = records.map(r => scopedAccessAllowed(r, speaker) ? r : {
    id: r.id, refId: r.refId, prequelFloor: r.prequelFloor ?? r.index ?? r.floor ?? r.floorEnd,
    restricted: true, knownBy: [],
  });
  return visiblePrequels(guarded, speaker, undefined, group);
}

export function createPrequelWarmupController(store = prequelStore) {
  const states = new WeakMap(), inline = new WeakMap();
  return {
    warmup(j) {
      const { key, chat, speaker, group } = scope(j), old = states.get(j);
      if (old?.key === key) return old.promise;
      const refs = j.db?.settings?.prequelRefs;
      if (!old && refs == null) {
        const prior = inline.get(j);
        const raw = prior && prior.view === j.prequelRecords
          ? (prior.chat === chat ? prior.raw : []) : j.prequelRecords ?? [];
        const view = Object.freeze(permitted(raw, speaker, group));
        inline.set(j, { raw, view, chat });
        return Promise.resolve(j.prequelRecords = view);
      }
      inline.delete(j);
      const state = { key };
      states.set(j, state);
      j.prequelRecords = Object.freeze([]);
      state.promise = (async () => {
        if (!validatePrequelRefs(refs)) return [];
        const groups = await Promise.all(refs.filter(r => r.enabled).map(async ref => {
          try {
            const b = await store.get(ref.sourceKey);
            if (!b || b.contentHash !== ref.contentHash) return [];
            return permitted([...b.payload.records, ...(b.payload.guards ?? [])], speaker, group)
              .map(r => freezePrequelRecord(r, ref));
          } catch { return []; }
        }));
        if (states.get(j) !== state) return [];
        if (key !== scope(j).key) {
          states.delete(j);
          return [];
        }
        return j.prequelRecords = Object.freeze(groups.flat());
      })();
      return state.promise;
    },
    isCurrent(j, records) {
      const state = states.get(j);
      return records === j.prequelRecords && (!state || state.key === scope(j).key);
    },
    invalidate(j) { states.delete(j); inline.delete(j); j.prequelRecords = Object.freeze([]); },
  };
}

export const prequelWarmup = createPrequelWarmupController();

export async function buildPrequelPromptSection({
  prequelRecords, activeSpeaker, isGroupChat, allowance, currentText = "", currentTokens = 0,
  currentLayers = [], getTokenCountAsync,
}) {
  if (!prequelRecords?.length || !(allowance > 0)) return "";
  activeSpeaker = validSpeaker(activeSpeaker);
  const rows = mergeWithPrequelBudget({
    prequelRecords: permitted(prequelRecords, activeSpeaker, isGroupChat),
    activeSpeaker, failClosedOnMissingSpeaker: isGroupChat,
    totalTokenBudget: allowance, currentLayers: [{ tokens: currentTokens },
      ...currentLayers.map(r => ({ factHash: r.factHash, tokens: 0 }))],
  });
  const lines = rows.flatMap(r => {
    const text = cleanPlaceholder(r.text ?? r.summary ?? r.content);
    if (!text) return [];
    const label = claimKind(r) === "fact" ? "事实" : "非事实";
    return escapeTagBoundary("【" + label + "】" + (cleanPlaceholder(r.period ?? r.occurredDate) ?? "") +
      " " + text);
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
