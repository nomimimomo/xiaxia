import { freezePrequelRecord, mergeWithPrequelBudget, validatePrequelRefs, claimKind, visiblePrequels } from "./prequel.js";
import { prequelStore } from "./prequel-store.js";
import { scopedAccessAllowed } from "./prequel-bundle.js";
import { cleanPlaceholder } from "./epistemic.js";
import { journalPresence } from "./group-presence.js";
import { planPrequelRecovery } from "./prequel-recovery.js";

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
  const { activeSpeaker, groupId, isGroupChat: group } = journalPresence(j, ctx);
  const speaker = validSpeaker(activeSpeaker);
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

export function createPrequelWarmupController(store = prequelStore, options = {}) {
  const states = new WeakMap(), inline = new WeakMap();
  async function load(ref, lookup) {
    if (store.recover) return store.recover(ref, lookup);
    const read = Promise.resolve().then(() => store.get(ref.sourceKey));
    if (lookup) return planPrequelRecovery({ ref, idbBundle: read, worldbookEntries: lookup });
    // Legacy stores expose a verified get() only.
    const bundle = await read;
    if (bundle && bundle.contentHash === ref.contentHash) return { status: "idb_hit", bundle };
    return { status: bundle ? "hash_mismatch" : "missing_unverified" };
  }
  // A stalled mobile provider must not hold delivery indefinitely.
  async function boundedLoad(ref, lookup) {
    let timer;
    try {
      return await Promise.race([load(ref, lookup), new Promise(resolve => {
        timer = setTimeout(() => resolve({ status: "missing_unverified" }), options.timeoutMs ?? 1000);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }
  return {
    recoveryStatus(j) {
      const state = states.get(j);
      return state?.key === scope(j).key ? state.status : undefined;
    },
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
      const state = { key, status: Object.freeze({}) };
      states.set(j, state);
      j.prequelRecords = Object.freeze([]);
      state.promise = (async () => {
        if (!validatePrequelRefs(refs) || (group && !speaker)) return [];
        const status = Object.create(null);
        const hostCtx = j.context?.();
        const worldName = j.db?.settings?.worldName?.trim();
        const loadWI = hostCtx?.loadWorldInfo;
        const lookup = options.backupLookup ?? options.worldbookLoader ?? j.backupLookup ?? j.worldbookLoader ??
          (worldName && typeof loadWI === "function" ? () => loadWI(worldName) : undefined);
        const groups = await Promise.all(refs.filter(r => r.enabled).map(async ref => {
          status[ref.refId] = "missing_unverified";
          try {
            const { status: code, bundle: b } = await boundedLoad(ref, lookup);
            status[ref.refId] = code;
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
        state.status = Object.freeze(status);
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
