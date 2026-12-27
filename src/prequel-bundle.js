import { digest } from "./crypto.js";
import { claimKind } from "./prequel.js";
import { cleanPlaceholder, normalizeText } from "./epistemic.js";
import { blockedArchive, floorScope, buildScopeKey } from "./epistemic-partition.js";

export function stableStringify(value) {
  if (Array.isArray(value)) return "[" + value.map(v => stableStringify(v) ?? "null").join(",") + "]";
  if (!value || typeof value !== "object") return JSON.stringify(value);
  return "{" + Object.keys(value).sort().filter(k => value[k] !== undefined)
    .map(k => JSON.stringify(k) + ":" + stableStringify(value[k])).join(",") + "}";
}

function freeze(v) {
  if (v && typeof v === "object") {
    Object.values(v).forEach(freeze);
    Object.freeze(v);
  }
  return v;
}

const str = v => typeof v === "string" ? cleanPlaceholder(v) : null;
const list = v => Array.isArray(v) ? v : [];
const names = v => list(v).map(str).filter(Boolean);
const eligible = r => r && r.valid !== false && !r.retired && !r.displayOnly && !r.needsUpdate && !blockedArchive(r);

function acl(r) {
  const ep = r.epistemic;
  const nested = ep && Object.hasOwn(ep, "knownBy") ? ep.knownBy : undefined;
  const direct = Object.hasOwn(r, "knownBy") ? r.knownBy : undefined;
  // An explicit denial at either level must survive flattening.
  for (const value of [nested, direct])
    if (value !== undefined && (!Array.isArray(value) || !value.length)) return [];
  const raw = nested ?? direct;
  if (raw === undefined) return undefined;
  // floorScope treats zero as a missing name. Here it can be a member index.
  const members = values => values.map(v => typeof v === "number" ? str(String(v)) : str(v)).filter(Boolean);
  const known = members(raw);
  if (nested === undefined || direct === undefined) return known;
  const outer = new Set(members(direct).map(normalizeText));
  return known.filter(n => outer.has(normalizeText(n)));
}

export function scopedAccessAllowed(r, speaker) {
  if (!r || blockedArchive(r)) return false;
  const known = acl(r);
  const key = String(r.scopeKey ?? "").replace(/^(month|year):[^:]+:/, "");
  if (known === undefined)
    return !r.restricted && !r.epistemic?.restricted && r.scopeKind !== "restricted" && (!key || key === "public");
  const who = normalizeText(cleanPlaceholder(speaker));
  if (!who || !known.some(n => normalizeText(n) === who)) return false;
  if (key.startsWith("restricted:"))
    return key === buildScopeKey("restricted", [...new Set(known.map(normalizeText))].sort());
  return !key || key === "public" || normalizeText(key) === who;
}

function access(r) {
  const ep = r.epistemic;
  const knownBy = acl(r);
  const scope = floorScope(r);
  const restricted = knownBy !== undefined || scope.scopeKind === "restricted";
  return {
    id: str(r.id), revision: Number.isInteger(r.revision) ? r.revision : null,
    restricted, ...(restricted ? { knownBy: knownBy ?? [] } : {}),
    participants: names(ep ? ep.participants : r.participants),
    prequelFloor: [r.index, r.floor, r.floorEnd].find(Number.isInteger) ?? null,
    sources: [...list(r.sources), ...list(r.sourceRevisions)].map(s => ({
      id: str(s?.id ?? s), ...(Number.isInteger(s?.revision) ? { revision: s.revision } : {}),
    })),
    sourceFloors: list(r.sourceFloors).filter(Number.isInteger),
  };
}

export async function buildPrequelBundle(db, meta = {}, sha256Async = digest) {
  const records = [], guards = [];
  const entries = list(db.records ?? db.entries).filter(eligible);
  function add(r, layer, period = null) {
    const text = str(r.text) ?? str(r.summary) ?? str(r.content) ?? str(r.title);
    if (!text) return;
    const factKind = claimKind(r);
    const occurredDate = factKind === "fact" && !r.date?.conflict && !r.date?.anchorInvalid
      ? str(r.occurredDate ?? r.epistemic?.occurredDate ?? r.date?.value ?? r.date) : null;
    const row = access(r);
    if (period) {
      row.scopeKind = str(r.scopeKind) ?? (row.restricted ? "restricted" : "public");
      row.scopeKey = cleanPlaceholder(r.scopeKey) ?? buildScopeKey(row.scopeKind,
        [...new Set((row.knownBy ?? []).map(normalizeText))].sort());
    }
    records.push({ ...row, text, layer, period, factKind, occurredDate, factHash: str(r.factHash) });
  }
  for (const r of [...entries, ...list(db.events).filter(eligible)]) {
    if (claimKind(r) === "fact") {
      if (r.importance >= 3 || r.milestone === true) add(r, "milestone");
    } else if (!r.resolution?.status) add(r, "followup");
  }
  for (const a of [...list(db.archives), ...list(db.years), ...list(db.months)]) {
    if (!eligible(a) || a.kind === "range") continue;
    const period = str(a.period ?? a.month ?? (Number.isInteger(a.year) ? String(a.year) : a.year));
    if (/^\d{4}(-(?:0[1-9]|1[0-2]))?$/.test(period)) add(a, period.length === 4 ? "year" : "month", period);
  }
  // Only retain access metadata for referenced sources, never their unselected summaries.
  const ids = new Set(records.flatMap(r => r.sources.map(s => s.id)));
  const floors = new Set(records.flatMap(r => r.sourceFloors));
  const selected = new Set(records.map(r => r.id).filter(Boolean));
  for (const r of entries) {
    if (!ids.has(r.id) && !floors.size) continue;
    const guard = access(r);
    if (!selected.has(guard.id) && (ids.has(guard.id) || floors.has(guard.prequelFloor)))
      guards.push({ ...guard, displayOnly: true });
  }
  const payload = { title: str(meta.title) ?? "前传卷", records, guards };
  const json = stableStringify(payload);
  const contentHash = await sha256Async(json);
  return freeze({ bundleId: "pq-" + contentHash, contentHash,
    byteSize: new TextEncoder().encode(json).length, payload });
}
