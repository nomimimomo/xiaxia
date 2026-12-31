import { cleanPlaceholder } from "./epistemic.js";
import { activeBranchId } from "./model-core.js";
import { readSecrets } from "./secrets.js";

const INVALID_ENTITY_RE = /^(0|nan|匿名|无|未指定|未设置|[-?]+|\{\{.*\}\})$|\bunknown\b/i;
const UNKNOWN_WORD_RE = /\bunknown\b/gi;
const SENTENCE_SPLIT_RE = /[。！？；;\n]+/;
const NEG_OR_FUTURE_WINDOW_RE =
  /(?:未|没|并未|没有|隐瞒|瞒着|差点|几乎|打算|计划|准备|承诺|答应|明天|如果|将要|想要|不曾|别告诉|不要告诉)/;

// Match longer phrases first so `告诉了`/`透露给` bind cleanly instead of leaving particles behind.
const VERB_RULES = [
  { verb: "亲眼看见", kind: "known", relay: false },
  { verb: "亲眼见到", kind: "known", relay: false },
  { verb: "告诉了", kind: "heard", relay: true },
  { verb: "告知了", kind: "heard", relay: true },
  { verb: "透露给", kind: "heard", relay: true },
  { verb: "告诉", kind: "heard", relay: true },
  { verb: "告知", kind: "heard", relay: true },
  { verb: "透露", kind: "heard", relay: true },
  { verb: "转述", kind: "heard", relay: true },
  { verb: "目击", kind: "known", relay: false },
  { verb: "偷听", kind: "known", relay: false },
  { verb: "听到", kind: "known", relay: false },
];

const VERB_PATTERN = new RegExp(
  VERB_RULES.map((r) => r.verb).join("|"),
  "g",
);
const VERB_BY_TEXT = new Map(VERB_RULES.map((r) => [r.verb, r]));

function cleanText(value) {
  const c = cleanPlaceholder(value);
  if (!c) return "";
  return c.replace(UNKNOWN_WORD_RE, "").replace(/[ \t]{2,}/g, " ").trim();
}

function isValidEntityId(value) {
  if (value === null || value === undefined || typeof value === "boolean") return false;
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value !== "string") return false;
  const c = cleanPlaceholder(value);
  if (!c) return false;
  return !INVALID_ENTITY_RE.test(c.normalize("NFKC"));
}

function buildRoster(db, rosterList) {
  const byId = new Map();
  const sources = [];
  if (Array.isArray(rosterList)) sources.push(...rosterList);
  const reg = db?.entityRegistry?.items ?? db?.entityRegistry;
  if (Array.isArray(reg)) sources.push(...reg);

  for (const item of sources) {
    if (!item || typeof item !== "object") continue;
    if (item.kind && item.kind !== "person") continue;
    if (!isValidEntityId(item.id)) continue;
    const id = cleanText(item.id);
    if (!id) continue;
    const name = cleanText(item.name) || id;
    const aliases = new Set([name]);
    if (Array.isArray(item.aliases)) {
      for (const a of item.aliases) {
        const ca = cleanText(a);
        if (ca) aliases.add(ca);
      }
    }
    const existing = byId.get(id);
    if (existing) {
      for (const a of aliases) existing.aliases.add(a);
    } else {
      byId.set(id, { id, name, aliases });
    }
  }

  // Sort longest match tokens first when scanning text.
  const entries = [];
  for (const entity of byId.values()) {
    for (const token of entity.aliases) {
      if (token.length >= 1) entries.push({ token, entity });
    }
  }
  entries.sort((a, b) => b.token.length - a.token.length);
  return { byId, entries };
}

function findLastEntityBefore(text, entries) {
  let best = null;
  for (const { token, entity } of entries) {
    const idx = text.lastIndexOf(token);
    if (idx === -1) continue;
    const end = idx + token.length;
    if (
      !best ||
      end > best.end ||
      (end === best.end && token.length > best.token.length)
    ) {
      best = { entity, start: idx, end, token };
    }
  }
  return best?.entity ?? null;
}

function findFirstEntityAfter(text, entries, excludeId) {
  let best = null;
  for (const { token, entity } of entries) {
    if (excludeId && entity.id === excludeId) continue;
    const idx = text.indexOf(token);
    if (idx === -1) continue;
    // Require target recipient to appear closely after the verb.
    if (idx > 6) continue;
    if (
      !best ||
      idx < best.start ||
      (idx === best.start && token.length > best.token.length)
    ) {
      best = { entity, start: idx, token };
    }
  }
  return best?.entity ?? null;
}

function normalizeForOverlap(str) {
  return cleanText(str)
    .toLowerCase()
    .replace(/[\s，,、。！？；;：:""''「」『』（）()【】\[\]—·\-_]/g, "");
}

function hasOverlapAtLeast(a, b, minLen = 4) {
  if (!a || !b || a.length < minLen || b.length < minLen) return false;
  for (let i = 0; i <= a.length - minLen; i++) {
    const gram = a.slice(i, i + minLen);
    if (b.includes(gram)) return true;
  }
  return false;
}

function matchSecretsInText(targetText, activeSecrets) {
  const normTarget = normalizeForOverlap(targetText);
  if (!normTarget) return [];
  const matches = [];
  for (const secret of activeSecrets) {
    const normTitle = normalizeForOverlap(secret.title);
    const titleHit = normTitle.length >= 2 && normTarget.includes(normTitle);
    const matchedFactIds = [];
    for (const f of secret.facts ?? []) {
      const normFact = normalizeForOverlap(f?.text ?? "");
      if (normFact.length >= 4 && (normTarget.includes(normFact) || hasOverlapAtLeast(normFact, normTarget, 4))) {
        matchedFactIds.push(f.factId);
      }
    }
    if (!titleHit && !matchedFactIds.length) continue;
    matches.push({
      secret,
      factIds: matchedFactIds.length
        ? matchedFactIds
        : (secret.facts ?? []).map((f) => f.factId).filter(Boolean),
    });
  }
  return matches;
}

/**
 * 0-API、0 网络、0 写入的秘密知情候选提取器。
 * 严格基于显式告知/转述/目击句式，拦截否定/未遂/未来/计划/承诺及已有人工裁定的条目。
 */
export function extractSecretCandidatesZeroApi(records = [], db = {}, rosterList = []) {
  if (!Array.isArray(records) || !records.length) return [];
  const secretsView = readSecrets(db);
  const branch = activeBranchId(db);
  const bookId = db?.bookId;

  const activeSecrets = Object.values(secretsView.items ?? {}).filter((s) => {
    if (!s || typeof s !== "object" || !s.secretId) return false;
    if (s.branchId && s.branchId !== branch) return false;
    if (bookId !== undefined && s.bookId && s.bookId !== bookId) return false;
    return true;
  });
  if (!activeSecrets.length) return [];

  const manualKeys = new Set();
  for (const ev of Object.values(secretsView.evidences ?? {})) {
    if (!ev || ev.invalidated || ev.manual !== true) continue;
    if (ev.secretId && ev.entityId) {
      manualKeys.add(`${ev.secretId}\0${ev.entityId}`);
    }
  }

  const { entries } = buildRoster(db, rosterList);
  if (!entries.length) return [];

  const results = [];
  const seen = new Set();

  for (const r of records) {
    if (!r || typeof r !== "object") continue;
    if (r.valid === false || r.retired || r.imported) continue;
    if (typeof r.text !== "string" || !r.text.trim()) continue;

    const sourceId = cleanText(r.sourceId ?? r.sourceIds?.[0]) || null;
    const contentFingerprint = cleanText(r.primaryHash ?? r.hash) || null;
    const effectiveFloor = Number.isInteger(r.index) && r.index >= 0 ? r.index : null;
    const sentences = r.text.split(SENTENCE_SPLIT_RE);

    for (const rawSentence of sentences) {
      const sentence = cleanText(rawSentence);
      if (!sentence) continue;
      VERB_PATTERN.lastIndex = 0;
      let m;
      while ((m = VERB_PATTERN.exec(sentence)) !== null) {
        const verbText = m[0];
        const rule = VERB_BY_TEXT.get(verbText);
        if (!rule) continue;

        const verbStart = m.index;
        const verbEnd = verbStart + verbText.length;

        // Guardrail 2: 10-character pre-verb negation/attempted/future/plan/promise window.
        const preWindow = sentence.slice(Math.max(0, verbStart - 10), verbStart);
        if (NEG_OR_FUTURE_WINDOW_RE.test(preWindow)) continue;

        const before = sentence.slice(0, verbStart);
        const after = sentence.slice(verbEnd);

        const speaker = findLastEntityBefore(before, entries);
        if (!speaker) continue;

        let targetEntity;
        let relayedBy = null;
        if (rule.relay) {
          targetEntity = findFirstEntityAfter(after, entries, speaker.id);
          if (!targetEntity) continue;
          relayedBy = speaker.id;
        } else {
          targetEntity = speaker;
          relayedBy = null;
        }

        const secretMatches = matchSecretsInText(after, activeSecrets);
        if (!secretMatches.length) continue;

        for (const { secret, factIds } of secretMatches) {
          // Guardrail 3: Skip 100% if (secretId, entityId) already has non-invalidated manual evidence.
          if (manualKeys.has(`${secret.secretId}\0${targetEntity.id}`)) continue;

          const dedupeKey = `${secret.secretId}\0${targetEntity.id}\0${rule.kind}\0${sourceId ?? r.id ?? ""}\0${effectiveFloor ?? "n"}`;
          if (seen.has(dedupeKey)) continue;
          seen.add(dedupeKey);

          results.push({
            candidateId: `cand_${sourceId || r.id || "rec"}_${secret.secretId}_${targetEntity.id}_${rule.kind}`,
            secretId: secret.secretId,
            secretTitle: cleanText(secret.title),
            factIds,
            entityId: targetEntity.id,
            entityName: targetEntity.name,
            kind: rule.kind,
            relayedBy,
            effectiveFloor,
            sourceId,
            contentFingerprint,
            verb: verbText,
            excerpt: sentence.slice(0, 120),
          });
        }
      }
    }
  }

  return results;
}
