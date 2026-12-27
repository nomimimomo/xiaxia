import { digest } from "./crypto.js";
import { canSpeakerKnowWithSources, cleanPlaceholder, FACT_KINDS } from "./epistemic.js";

export function validatePrequelRefs(refs) {
  if (!Array.isArray(refs) || refs.length > 3) return false;
  const ids = new Set();
  for (const ref of refs) {
    if (!["refId", "title", "sourceKey", "entryPrefix", "contentHash", "charBindingKey"]
      .every(k => typeof ref?.[k] === "string" && cleanPlaceholder(ref[k]))) return false;
    if (!["worldbook_backup", "external_snapshot_ref"].includes(ref.sourceType) ||
        !Number.isSafeInteger(ref.order) || typeof ref.enabled !== "boolean" ||
        !Number.isFinite(ref.maxBudgetRatio) || ref.maxBudgetRatio < 0 ||
        ref.maxBudgetRatio > 0.25 || ids.has(ref.refId.trim())) return false;
    ids.add(ref.refId.trim());
  }
  return true;
}

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function claimKind(record) {
  const kinds = [record.factKind, record.epistemic?.factKind].filter(k => k != null);
  if (record.pending === true || record.status === "pending" || !kinds.length) return "pending";
  const kind = kinds.find(k => k !== "fact") ?? "fact";
  return FACT_KINDS.includes(kind) ? kind : "pending";
}

// 快照仅接受 JSON 数据，冻结独立副本，源楼层只在本卷内部解析。
export function freezePrequelRecord(raw, ref = {}) {
  const r = JSON.parse(JSON.stringify(raw));
  const floor = r.prequelFloor ?? r.floorEnd ?? r.floorStart ?? r.index ?? r.floor;
  const factKind = claimKind(r);
  for (const obj of [r, r.epistemic]) {
    if (!obj || typeof obj !== "object") continue;
    obj.factKind = factKind;
    if (factKind !== "fact") obj.occurredDate = null;
  }
  delete r.index;
  delete r.floor;
  return deepFreeze({
    ...r, origin: "prequel", readonly: true, floorStart: null, floorEnd: null,
    prequelFloor: Number.isInteger(floor) && floor >= 0 ? floor : null,
    refId: ref.refId ?? r.refId, prequelTitle: ref.title ?? r.prequelTitle,
    order: ref.order ?? r.order ?? 0, enabled: ref.enabled ?? r.enabled ?? true,
    maxBudgetRatio: ref.maxBudgetRatio ?? r.maxBudgetRatio ?? 0.25,
  });
}

const validSpeaker = (v) => {
  const s = cleanPlaceholder(v);
  return !s || s === "0" ? null : s;
};

// 不能借用当前聊或另一卷的同名来源。缺失的楼层也按不可见处理。
export function visiblePrequels(records, speaker, recordsById, failClosedOnMissingSpeaker) {
  const who = validSpeaker(speaker);
  if (failClosedOnMissingSpeaker && !who) return [];
  const volumes = new Map();
  function index(r) {
    if (!r || r.enabled === false || r.valid === false) return;
    let volume = volumes.get(r.refId);
    if (!volume) {
      volume = { ids: new Map(), floors: new Map() };
      volumes.set(r.refId, volume);
    }
    if (r.id) volume.ids.set(r.id, r);
    const floor = r.prequelFloor ?? r.index ?? r.floor ?? r.floorEnd;
    if (Number.isInteger(floor)) {
      if (!volume.floors.has(floor)) volume.floors.set(floor, []);
      volume.floors.get(floor).push(r);
    }
  }
  for (const r of recordsById?.values?.() ?? []) if (r?.origin === "prequel") index(r);
  records.forEach(index);
  const options = { failClosedOnMissingSpeaker };
  const allowed = new Map();
  function check(r) {
    if (!r || r.valid === false || r.enabled === false) return false;
    if (allowed.has(r)) return allowed.get(r);
    allowed.set(r, false);
    const volume = volumes.get(r.refId);
    if (!volume || !canSpeakerKnowWithSources(r, who, volume.ids, options)) return false;
    for (const source of r.sources ?? []) {
      if (!check(volume.ids.get(source?.id ?? source))) return false;
    }
    for (const floor of r.sourceFloors ?? []) {
      const sources = volume.floors.get(floor);
      if (!sources?.length || !sources.every(s => s === r || check(s))) return false;
    }
    allowed.set(r, true);
    return true;
  }
  return volumes.size > 3 ? [] : records.filter(check);
}

const tiers = ["followup", "year", "milestone", "month"];
function rank(r) {
  const i = tiers.indexOf(r.layer ?? r.tier ?? r.kind ?? r.type);
  return i < 0 ? tiers.length : i;
}

// 仅返回可追加的前传记录。估算器同步接收文本，已计费的当前层直接用 tokens。
export function mergeWithPrequelBudget({
  currentLayers = [], prequelRecords = [], totalTokenBudget, minPrequelTokens = 120,
  maxPrequelRatio = 0.25, estimateTokens = text => text.length,
  activeSpeaker, recordsById, failClosedOnMissingSpeaker = false,
}) {
  if (!Number.isFinite(totalTokenBudget) || !Number.isFinite(maxPrequelRatio)) return [];
  const seen = new Set();
  let remaining = totalTokenBudget;
  for (const layer of currentLayers) {
    const cost = layer.tokens ?? estimateTokens(layer.text ?? layer.summary ?? "");
    if (!Number.isFinite(cost) || cost < 0) return [];
    remaining -= Math.ceil(cost);
    if (layer.factHash) seen.add(layer.factHash);
  }
  if (remaining < minPrequelTokens) return [];
  remaining = Math.min(remaining, Math.floor(totalTokenBudget * Math.min(0.25, maxPrequelRatio)));
  const candidates = visiblePrequels(prequelRecords, activeSpeaker, recordsById, failClosedOnMissingSpeaker);
  candidates.sort((a, b) => rank(a) - rank(b) || (b.order ?? 0) - (a.order ?? 0));
  const result = [], spent = new Map();
  for (const r of candidates) {
    if (remaining <= 0) break;
    if (r.displayOnly || seen.has(r.factHash)) continue;
    const cost = Math.ceil(estimateTokens(r.text ?? r.summary ?? r.content ?? ""));
    const used = spent.get(r.refId) ?? 0;
    const limit = totalTokenBudget * (r.maxBudgetRatio ?? 0.25);
    if (!Number.isFinite(cost) || cost <= 0 || cost > remaining || !(used + cost <= limit)) continue;
    result.push(freezePrequelRecord(r));
    remaining -= cost;
    spent.set(r.refId, used + cost);
    if (r.factHash) seen.add(r.factHash);
  }
  return result;
}

// contentHash 为原始 records 数组 JSON 的 SHA-256，不能只信任加载器声明的哈希。
export async function loadPrequelRefSafe(ref, loader) {
  const missing = { ok: false, status: "not_found", records: [] };
  try {
    if (!validatePrequelRefs([ref]) || !ref.enabled) return missing;
    const data = await loader({ ...ref });
    const records = Array.isArray(data) ? data : data?.records;
    if (!Array.isArray(records)) return missing;
    const json = JSON.stringify(records);
    const hash = await digest(json);
    if (hash !== ref.contentHash.toLowerCase() ||
        (data.contentHash != null && data.contentHash.toLowerCase() !== hash))
      return { ok: false, status: "hash_mismatch", records: [] };
    return { ok: true, status: "ok", records: JSON.parse(json).map(r => freezePrequelRecord(r, ref)) };
  } catch {
    return missing;
  }
}
