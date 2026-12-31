import { sha256Fallback } from "./crypto.js";

const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const credential = /secret|api[\s_-]*key|password|cookie|token|authorization|private[_-]?key/i;
const object = x => x !== null && typeof x === "object" && !Array.isArray(x);
const revision = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
const own = (obj, key) => Object.getOwnPropertyDescriptor(obj ?? {}, key)?.value;

export function redactExportText(text) {
  return text
    .replace(/(?:\bsk-|AIza)[\w-]+|\bBearer\s+[\w.+/=~-]+/gi, "〔凭据已省略〕")
    .replace(/(?:https?:\/\/)?\[(?:::1|(?:f[cd][a-f\d]{2}|fe[89ab][a-f\d]):[a-f\d:]+)\](?::\d+)?/gi, "〔地址已省略〕")
    .replace(/(?:api[_-]?key|password|client[_-]?secret|cookie|token)\s*[:=]\s*[^\s,;，；]+/gi, "〔凭据已省略〕")
    .replace(/(?:https?:\/\/)?\b(?:(?:10|127)\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}\.\d{1,3}\b(?::\d+)?(?:\/[^\s，。]*)?/gi, "〔地址已省略〕")
    .replace(/(?:file:\/\/|(?<![a-z])[a-z]:[\\/]|\\\\[^\\\s]+\\)[^\r\n，。；]*/gi, "〔路径已省略〕")
    .replace(/(?<![\w/:<])\/(?![\/\d\s])[^/\s，。；]+(?:\/[^\s，。；]*)?/g, "〔路径已省略〕");
}

function pick(row, fields) {
  const out = {};
  for (const key of fields) {
    const value = own(row, key);
    if (typeof value === "string") out[key] = redactExportText(value);
    else if (value === null || typeof value === "boolean" || Number.isFinite(value)) out[key] = value;
  }
  return out;
}

const common = ["secretId", "sourceId", "contentFingerprint", "manual", "revision", "updatedAt"];
const itemFields = [...common, "bookId", "branchId", "title", "factKind", "truthStatus", "createdAtFloor"];
const evidenceFields = [...common, "evidenceId", "entityId", "kind", "effectiveFloor", "relayedBy"];
const collections = { items: "secretId", evidences: "evidenceId" };

function cleanSecrets(raw) {
  const out = { version: revision(own(raw, "version")) || 1, revision: revision(own(raw, "revision")),
    items: {}, evidences: {} };
  for (const [group, field] of Object.entries(collections)) {
    const rows = own(raw, group);
    for (const key of Object.keys(rows ?? {})) {
      const row = own(rows, key);
      if (!object(row) || forbidden.has(key) || (credential.test(key) && own(row, field) !== key)) continue;
      const id = own(row, field) ?? (Array.isArray(rows) ? null : key);
      if (typeof id !== "string" || !id || forbidden.has(id) || redactExportText(id) !== id ||
          Object.hasOwn(out[group], id)) continue;
      const clean = pick(row, group === "items" ? itemFields : evidenceFields);
      clean[field] = id;
      if (group === "items") {
        const facts = own(row, "facts");
        if (Array.isArray(facts)) clean.facts = facts.filter(object).map(f =>
          pick(f, ["factId", "text", "restricted", "revision"]));
        if (["plan", "promise", "wish", "prediction"].includes(clean.factKind)) clean.truthStatus = "unverified";
      } else {
        const ids = own(row, "factIds");
        if (Array.isArray(ids)) clean.factIds = ids.filter(x => typeof x === "string").map(redactExportText);
        const invalid = own(row, "invalidated");
        if (object(invalid)) clean.invalidated = pick(invalid, ["reason", "at"]);
        else if (invalid === null) clean.invalidated = null;
      }
      out[group][id] = clean;
    }
  }
  return out;
}

function counts(raw) {
  const items = Object.values(raw.items ?? {});
  const evidences = Object.values(raw.evidences ?? {});
  return { schemaVersion: revision(raw.version) || 1, revision: revision(raw.revision),
    itemCount: items.length, evidenceCount: evidences.length,
    unverifiedCount: items.filter(x => x?.truthStatus === "unverified").length +
      evidences.filter(x => x?.invalidated).length };
}

export function sanitizeExportPayload(rawPayload, mode = "backup") {
  if (mode === "diagnostic") {
    const out = {};
    for (const key of ["db", "journal"]) {
      const secrets = own(own(rawPayload, key), "secrets");
      if (object(secrets)) out[key] = { secrets: counts(secrets) };
    }
    const root = own(rawPayload, "secrets");
    if (object(root)) out.secrets = counts(root);
    return out;
  }
  if (mode !== "backup") throw new TypeError("无效的导出模式");
  function visit(value, path) {
    if (typeof value === "string") return redactExportText(value);
    if (Array.isArray(value)) return value.map(x => visit(x, null));
    if (!object(value)) return value === null || Number.isFinite(value) || typeof value === "boolean" ? value : null;
    const out = {};
    for (const key of Object.keys(value)) {
      if (forbidden.has(key) || redactExportText(key) !== key) continue;
      const child = own(value, key);
      if (path !== null && key === "secrets" && object(child)) out.secrets = cleanSecrets(child);
      else if (!credential.test(key)) out[key] = visit(child, path === "root" && key === "db" ? "db" : null);
    }
    return out;
  }
  return visit(rawPayload, "root");
}

// The schema projection fixes field order. Revision and clocks are not content.
function fingerprint(row) {
  if (row.contentFingerprint) return row.contentFingerprint;
  return sha256Fallback(JSON.stringify(row, (key, value) => {
    if (["updatedAt", "revision", "manual", "at", "contentFingerprint"].includes(key)) return undefined;
    return typeof value === "string" ? value.normalize("NFC").trim().replace(/\s+/g, " ") : value;
  }));
}

export function previewSecretsMergeV2(localSecrets, incomingSecrets) {
  const result = { status: "ABSENT", items: [], evidences: [] };
  if (incomingSecrets == null) return result;
  result.status = "PRESENT";
  const local = cleanSecrets(localSecrets);
  const incoming = cleanSecrets(incomingSecrets);
  for (const [group, field] of Object.entries(collections)) {
    const ids = new Set([...Object.keys(local[group]), ...Object.keys(incoming[group])]);
    for (const id of ids) {
      const a = own(local[group], id), b = own(incoming[group], id);
      let status, suggested = "keep_local";
      if (!a) {
        status = "ONLY_INCOMING";
        suggested = "take_import";
      } else if (!b) status = "ONLY_LOCAL";
      else if (fingerprint(a) === fingerprint(b)) status = "MATCH";
      else if (a.manual === true || b.manual === true) status = "CONFLICT_MANUAL_PROTECTED";
      else {
        status = "CONFLICT_AUTO_DIVERGED";
        if (revision(b.revision ?? incoming.revision) > revision(a.revision ?? local.revision)) suggested = "take_import";
      }
      result[group].push({ key: group + ":" + id, [field]: id, status, suggested,
        defaultDecision: status === "ONLY_INCOMING" ? suggested : "keep_local", local: a, incoming: b });
    }
  }
  return result;
}

function sourceIssue(ev, index) {
  const id = ev.sourceId;
  const hashes = index instanceof Map ? index : index.liveHashes;
  const ids = index.liveSourceIds ?? hashes;
  const exists = ids instanceof Map || ids instanceof Set ? ids.has(id) :
    Array.isArray(ids) ? ids.includes(id) : Object.hasOwn(ids ?? {}, id);
  if (!id || !exists) return "SOURCE_MISSING";
  const live = hashes instanceof Map ? hashes.get(id) : own(hashes, id);
  const hash = object(live) ? live.hash ?? live.contentFingerprint : live;
  if (hashes && (!ev.contentFingerprint || hash !== ev.contentFingerprint)) return "FINGERPRINT_DRIFT";
  return null;
}

export function applySecretsMergeAndRevalidate(localSecrets, incomingSecrets, resolutions = {}, sourceIndex = null) {
  const stats = { mergedItems: 0, mergedEvidences: 0, downgradedUnverified: 0, reasons: {} };
  const secrets = structuredClone(localSecrets ?? { version: 1, revision: 0, items: {}, evidences: {} });
  const preview = previewSecretsMergeV2(localSecrets, incomingSecrets);
  const decision = (map, key) => map instanceof Map ? map.get(key) : own(map, key);
  for (const [group, field] of Object.entries(collections)) {
    for (const row of preview[group]) {
      if (!row.incoming || row.status === "MATCH") continue;
      const id = row[field];
      const choice = decision(resolutions, row.key) ?? decision(own(resolutions, group), id) ??
        decision(resolutions, id) ?? row.defaultDecision;
      if (choice !== "take_import" && choice !== "incoming") continue;
      (secrets[group] ??= {})[id] = row.incoming;
      if (group === "items") stats.mergedItems++;
      else stats.mergedEvidences++;
    }
  }
  if (sourceIndex) {
    for (const ev of Object.values(secrets.evidences ?? {})) {
      if (!ev || ev.manual === true) continue;
      const reason = sourceIssue(ev, sourceIndex);
      if (!reason || ev.invalidated) continue;
      ev.invalidated = { reason, at: Date.now() };
      stats.downgradedUnverified++;
      stats.reasons[reason] = (stats.reasons[reason] ?? 0) + 1;
    }
  }
  if (stats.mergedItems || stats.mergedEvidences || stats.downgradedUnverified) {
    secrets.version ??= 1;
    secrets.items ??= {};
    secrets.evidences ??= {};
    secrets.revision = Math.max(revision(secrets.revision) + 1, revision(incomingSecrets?.revision));
  }
  return { secrets, stats };
}
