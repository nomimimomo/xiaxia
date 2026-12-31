import { cleanPlaceholder } from "./epistemic.js";
import { activeBranchId } from "./model-core.js";
import {
  MAX_SECRET_UNDO_BYTES,
  applySecretUndoFrame,
  checkUndoFrameBudget,
  deleteSecretEvidence,
  upsertSecret,
  upsertSecretEvidence,
} from "./secrets.js";
import { BoundedUndoStack } from "./undo-stack.js";

const txLocks = new WeakMap();
const secretUndoStacks = new WeakMap();

let cachedSegmenter = null;
let segmenterChecked = false;
let localSeq = 0;

const FALLBACK_SPLIT_RE = /[。！？；;\n]+/;
const UNKNOWN_WORD_RE = /\bunknown\b/gi;
const INVALID_SPEAKER_RE = /^(0|无|未指定|未设置|匿名|nan|[-?]+|\{\{.*\}\})$/i;

function getSentenceSegmenter() {
  if (segmenterChecked) return cachedSegmenter;
  segmenterChecked = true;
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    try {
      cachedSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
    } catch {
      cachedSegmenter = null;
    }
  }
  return cachedSegmenter;
}

function sanitizeDraftText(raw) {
  const cleaned = cleanPlaceholder(raw);
  if (!cleaned) return "";
  const stripped = cleaned.replace(UNKNOWN_WORD_RE, "").replace(/[ \t]{2,}/g, " ").trim();
  return stripped.replace(/^[。！？；;、，,\s]+|[。！？；;、，,\s]+$/g, "").trim();
}

function isValidEntityId(value) {
  if (value === null || value === undefined || typeof value === "boolean") return false;
  if (typeof value === "number") return Number.isFinite(value) && value !== 0;
  if (typeof value !== "string") return false;
  const cleaned = cleanPlaceholder(value);
  if (!cleaned) return false;
  return !INVALID_SPEAKER_RE.test(cleaned.normalize("NFKC"));
}

function nextId(prefix) {
  localSeq += 1;
  return `${prefix}_${Date.now().toString(36)}_${localSeq.toString(36)}`;
}

function getUndoState(j) {
  let state = secretUndoStacks.get(j);
  if (!state) {
    state = { stack: new BoundedUndoStack(Number.MAX_SAFE_INTEGER), bytes: 0 };
    secretUndoStacks.set(j, state);
  }
  return state;
}

function pushSecretUndoFrame(state, frame) {
  const budget = checkUndoFrameBudget(frame);
  if (!budget.ok) {
    return budget;
  }
  const entryBytes = budget.bytes;
  while (state.stack.frames.length > 0 && state.bytes + entryBytes > MAX_SECRET_UNDO_BYTES) {
    const evicted = state.stack.frames.shift();
    state.bytes = Math.max(0, state.bytes - (evicted?.approxBytes ?? 0));
  }
  const pushed = state.stack.push({ ...frame, approxBytes: entryBytes });
  if (!pushed.pushed) {
    return {
      ok: false,
      code: "UNDO_FRAME_TOO_LARGE",
      reason: "UNDO_FRAME_TOO_LARGE",
      bytes: entryBytes,
    };
  }
  state.bytes += entryBytes;
  return { ok: true, bytes: entryBytes };
}

function buildTxCtx(j, { expectedRevision, reason } = {}) {
  const srcList = Array.isArray(j?.src) ? j.src : [];
  const liveSourceIds = new Set();
  const liveHashes = new Map();
  for (const s of srcList) {
    if (!s?.id) continue;
    liveSourceIds.add(s.id);
    if (s.hash !== undefined && s.hash !== null) {
      liveHashes.set(s.id, s.hash);
    }
  }
  return {
    liveSourceIds,
    liveHashes,
    branchId: activeBranchId(j?.db),
    bookId: j?.db?.bookId,
    readOnly: false,
    expectedRevision,
    reason,
  };
}

function assertJournalWritable(j) {
  if (!j || typeof j !== "object") {
    throw Object.assign(new Error("INVALID_JOURNAL"), { code: "INVALID_JOURNAL" });
  }
  if (typeof j.assertWritable === "function") {
    j.assertWritable();
  } else if (typeof j.isReadOnly === "function" && j.isReadOnly()) {
    throw Object.assign(new Error("只读模式下禁止写入"), { code: "READ_ONLY" });
  }
  if (!j.db || typeof j.db !== "object") {
    throw Object.assign(new Error("INVALID_DB"), { code: "INVALID_DB" });
  }
}

function currentSecretsRevision(db) {
  return Number.isInteger(db?.secrets?.revision) ? db.secrets.revision : 0;
}

/**
 * 将一段摘要文本拆分为独立的事实草稿字符串（无 `unknown` 占位词）。
 */
export function splitSummaryFactDrafts(text) {
  if (typeof text !== "string") return [];
  const input = text.trim();
  if (!input) return [];

  const rawParts = [];
  const seg = getSentenceSegmenter();
  if (seg) {
    for (const part of seg.segment(input)) {
      if (part?.segment) {
        for (const sub of part.segment.split(/[\n；;]+/)) {
          rawParts.push(sub);
        }
      }
    }
  } else {
    for (const sub of input.split(FALLBACK_SPLIT_RE)) {
      rawParts.push(sub);
    }
  }

  const out = [];
  const seen = new Set();
  for (const part of rawParts) {
    const clean = sanitizeDraftText(part);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/**
 * 在单个 Journal 串行 Promise 锁内执行 `db.secrets` 事务，并经由 `j.save()` 持久化。
 * 失败（包括 mutator 返回 `{ ok: false }`、抛错或 `j.save()` 失败）时完整回滚 `db.secrets` 与撤销栈。
 */
export async function runSecretTransaction(j, mutator, opts = {}) {
  assertJournalWritable(j);

  const prev = txLocks.get(j) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const chained = prev.catch(() => {}).then(() => gate);
  txLocks.set(j, chained);

  await prev.catch(() => {});

  try {
    assertJournalWritable(j);
    const db = j.db;
    const revBefore = currentSecretsRevision(db);
    if (
      opts.expectedRevision !== undefined &&
      opts.expectedRevision !== null &&
      opts.expectedRevision !== revBefore
    ) {
      return {
        ok: false,
        code: "VERSION_DRIFT",
        reason: "VERSION_DRIFT",
        message: "修订版本不一致",
        expected: opts.expectedRevision,
        actual: revBefore,
      };
    }

    const hadSecretsProp = Object.hasOwn(db, "secrets");
    const secretsSnapshot =
      db.secrets === undefined ? undefined : structuredClone(db.secrets);
    const undoState = getUndoState(j);
    const framesSnapshot = undoState.stack.frames.slice();
    const bytesSnapshot = undoState.bytes;

    const rollback = () => {
      if (hadSecretsProp) {
        db.secrets = secretsSnapshot;
      } else {
        delete db.secrets;
      }
      undoState.stack.frames = framesSnapshot;
      undoState.bytes = bytesSnapshot;
    };

    const txCtx = buildTxCtx(j, opts);
    let result;
    try {
      result = await mutator(db, txCtx, undoState);
    } catch (err) {
      rollback();
      throw err;
    }

    if (result && typeof result === "object" && result.ok === false) {
      rollback();
      return result;
    }

    const undoFrame = result?.undoFrame ?? null;
    if (undoFrame && !opts.skipUndoPush) {
      const pushed = pushSecretUndoFrame(undoState, undoFrame);
      if (!pushed.ok) {
        rollback();
        return {
          ok: false,
          code: pushed.code,
          reason: pushed.reason,
          bytes: pushed.bytes,
          message: "撤销帧超过 64 KiB 上限",
        };
      }
    }

    try {
      if (typeof j.save === "function") {
        await j.save();
      }
    } catch (err) {
      rollback();
      throw err;
    }

    return {
      ok: true,
      revision: currentSecretsRevision(db),
      result,
      undoFrame,
    };
  } finally {
    release();
    if (txLocks.get(j) === chained) {
      txLocks.delete(j);
    }
  }
}

function normalizeFactDraftInputs(record, factDrafts) {
  const sourceList =
    typeof factDrafts === "string"
      ? splitSummaryFactDrafts(factDrafts)
      : Array.isArray(factDrafts)
        ? factDrafts
        : splitSummaryFactDrafts(record?.text ?? "");

  const drafts = [];
  for (let i = 0; i < sourceList.length; i++) {
    const item = sourceList[i];
    if (typeof item === "string") {
      const text = sanitizeDraftText(item);
      if (!text) continue;
      drafts.push({
        factId: `f${i + 1}`,
        text,
        restricted: true,
        knownBy: [],
      });
    } else if (item && typeof item === "object") {
      const text = sanitizeDraftText(item.text);
      if (!text) continue;
      const fid = cleanPlaceholder(item.factId) ?? `f${i + 1}`;
      const knownBy = Array.isArray(item.knownBy)
        ? item.knownBy.filter(isValidEntityId).map((id) => cleanPlaceholder(id))
        : [];
      drafts.push({
        factId: fid,
        text,
        restricted: item.restricted !== false,
        knownBy: [...new Set(knownBy)],
      });
    }
  }
  return drafts;
}

/**
 * 从记忆卡片创建秘密及其独立 `facts[]`（每条事实拥有独立 `factId` 以支持按事实授权）。
 */
export async function createSecretsFromMemoryCard(j, record, factDrafts, opts = {}) {
  if (!record || typeof record !== "object") {
    return { ok: false, code: "INVALID_RECORD", reason: "INVALID_RECORD", message: "无效的记忆卡片" };
  }

  const drafts = normalizeFactDraftInputs(record, factDrafts);
  if (!drafts.length) {
    return { ok: false, code: "INVALID_FACT_TEXT", reason: "INVALID_FACT_TEXT", message: "至少需要一条有效事实" };
  }

  const sourceId = cleanPlaceholder(opts.sourceId ?? record.sourceId ?? record.sourceIds?.[0]) ?? null;
  const contentFingerprint =
    cleanPlaceholder(opts.contentFingerprint ?? record.primaryHash ?? record.hash) ?? null;
  const createdAtFloor =
    Number.isInteger(record.index) && record.index >= 0 ? record.index : null;
  const secretId = cleanPlaceholder(opts.secretId) ?? nextId("sec");
  const titleSeed = cleanPlaceholder(opts.title) ?? drafts[0].text.slice(0, 24);
  const title = sanitizeDraftText(titleSeed) || drafts[0].text.slice(0, 24);
  const globalKnownBy = Array.isArray(opts.initialKnownBy)
    ? [...new Set(opts.initialKnownBy.filter(isValidEntityId).map((id) => cleanPlaceholder(id)))]
    : [];

  return runSecretTransaction(
    j,
    (db, txCtx) => {
      const hasBoundSource = Boolean(sourceId && contentFingerprint);
      const useManualSecret = opts.manual === true || !hasBoundSource;
      const secretRes = upsertSecret(
        db,
        {
          secretId,
          title,
          factKind: opts.factKind ?? "fact",
          truthStatus: opts.truthStatus,
          manual: useManualSecret,
          sourceId: sourceId ?? undefined,
          contentFingerprint: contentFingerprint ?? undefined,
          createdAtFloor: createdAtFloor ?? undefined,
          facts: drafts.map((d) => ({
            factId: d.factId,
            text: d.text,
            restricted: d.restricted,
          })),
        },
        txCtx,
      );
      if (!secretRes.ok) return secretRes;

      if (createdAtFloor === null) {
        db.secrets.items[secretId].createdAtFloor = null;
        secretRes.secret.createdAtFloor = null;
        secretRes.undoFrame.after.createdAtFloor = null;
      }

      // Collect per-entity authorized factIds so each fact can be granted independently.
      const factIdsByEntity = new Map();
      for (const eid of globalKnownBy) {
        factIdsByEntity.set(eid, new Set(drafts.map((d) => d.factId)));
      }
      for (const d of drafts) {
        for (const eid of d.knownBy) {
          if (!factIdsByEntity.has(eid)) factIdsByEntity.set(eid, new Set());
          factIdsByEntity.get(eid).add(d.factId);
        }
      }

      const evidences = [];
      let lastUndoFrame = secretRes.undoFrame;
      for (const [entityId, fidSet] of factIdsByEntity.entries()) {
        const factIds = [...fidSet];
        const useManualEv = !hasBoundSource;
        const evRes = upsertSecretEvidence(
          db,
          {
            evidenceId: nextId("ev"),
            secretId,
            entityId,
            kind: "known",
            factIds,
            effectiveFloor: createdAtFloor ?? undefined,
            sourceId: sourceId ?? undefined,
            contentFingerprint: contentFingerprint ?? undefined,
            manual: useManualEv,
          },
          txCtx,
        );
        if (!evRes.ok) return evRes;
        if (createdAtFloor === null) {
          db.secrets.evidences[evRes.evidence.evidenceId].effectiveFloor = null;
          evRes.evidence.effectiveFloor = null;
          evRes.undoFrame.after.effectiveFloor = null;
        }
        evidences.push(evRes.evidence);
        lastUndoFrame = evRes.undoFrame;
      }

      const budget = checkUndoFrameBudget(lastUndoFrame);
      if (!budget.ok) {
        return { ok: false, code: budget.code, reason: budget.reason, bytes: budget.bytes };
      }

      return {
        ok: true,
        secret: secretRes.secret,
        evidences,
        undoFrame: lastUndoFrame,
      };
    },
    { expectedRevision: opts.expectedRevision, reason: opts.reason ?? "create_secret_from_card" },
  );
}

/**
 * 写入人工裁定依据：强制 `manual: true`，不伪造 `effectiveFloor`（允许 `null`）或 `relayedBy`。
 */
export async function recordManualJudgment(
  j,
  {
    secretId,
    entityId,
    kind,
    factIds = [],
    effectiveFloor = null,
    relayedBy = null,
    evidenceId,
    note,
    expectedRevision,
  } = {},
) {
  let normalizedFloor = null;
  if (effectiveFloor !== null && effectiveFloor !== undefined && effectiveFloor !== "") {
    if (!Number.isInteger(effectiveFloor) || effectiveFloor < 0) {
      return {
        ok: false,
        code: "INVALID_FLOOR",
        reason: "INVALID_FLOOR",
        message: "生效楼层必须为非负整数或留空",
      };
    }
    normalizedFloor = effectiveFloor;
  }

  const normalizedKind = typeof kind === "string" ? kind.trim().toLowerCase() : "";
  const normalizedRelayedBy =
    normalizedKind === "heard" && isValidEntityId(relayedBy)
      ? cleanPlaceholder(relayedBy)
      : null;
  const cleanedNote = note ? sanitizeDraftText(String(note)) : "";
  const eid = cleanPlaceholder(evidenceId) ?? nextId("ev");

  return runSecretTransaction(
    j,
    (db, txCtx) => {
      const res = upsertSecretEvidence(
        db,
        {
          evidenceId: eid,
          secretId,
          entityId,
          kind: normalizedKind,
          factIds: Array.isArray(factIds) ? factIds : [],
          effectiveFloor: normalizedFloor === null ? undefined : normalizedFloor,
          relayedBy: normalizedRelayedBy,
          manual: true,
        },
        txCtx,
      );
      if (!res.ok) return res;

      const saved = db.secrets.evidences[eid];
      if (normalizedFloor === null) {
        saved.effectiveFloor = null;
        res.evidence.effectiveFloor = null;
        res.undoFrame.after.effectiveFloor = null;
      }
      if (cleanedNote) {
        saved.note = cleanedNote;
        res.evidence.note = cleanedNote;
        res.undoFrame.after.note = cleanedNote;
      }

      const budget = checkUndoFrameBudget(res.undoFrame);
      if (!budget.ok) {
        return { ok: false, code: budget.code, reason: budget.reason, bytes: budget.bytes };
      }

      return {
        ok: true,
        evidence: res.evidence,
        undoFrame: res.undoFrame,
      };
    },
    { expectedRevision, reason: "manual_judgment" },
  );
}

/**
 * 删除指定依据记录并经由 `j.save()` 持久化。
 */
export async function removeSecretEvidenceTx(j, evidenceId, { expectedRevision } = {}) {
  return runSecretTransaction(
    j,
    (db, txCtx) => deleteSecretEvidence(db, evidenceId, txCtx),
    { expectedRevision, reason: "delete_evidence" },
  );
}

/**
 * 检查栈顶撤销帧是否与当前 `db.secrets.revision` 严格匹配（严禁仅检查栈长度）。
 */
export function canUndoSecretTx(j) {
  const state = secretUndoStacks.get(j);
  if (!state || !state.stack.frames.length) return false;
  const top = state.stack.frames.at(-1);
  const currentRev = currentSecretsRevision(j?.db);
  return Boolean(top && Number.isInteger(top.nextRev) && top.nextRev === currentRev);
}

/**
 * 撤销最近一次与当前修订版本严格匹配的秘密事务；版本漂移或栈空时拒绝执行。
 */
export async function undoLastSecretTx(j) {
  return runSecretTransaction(
    j,
    (db, _txCtx, undoState) => {
      const top = undoState.stack.frames.at(-1);
      if (!top) {
        return {
          ok: false,
          code: "EMPTY",
          reason: "EMPTY",
          message: "没有可撤销的秘密操作",
        };
      }
      const currentRev = currentSecretsRevision(db);
      if (top.nextRev !== currentRev) {
        return {
          ok: false,
          code: "VERSION_DRIFT",
          reason: "VERSION_DRIFT",
          expected: top.nextRev,
          actual: currentRev,
          message: "修订版本已变化，无法撤销",
        };
      }
      const applied = applySecretUndoFrame(db, top);
      if (!applied.ok) return applied;
      const popped = undoState.stack.frames.pop();
      undoState.bytes = Math.max(0, undoState.bytes - (popped?.approxBytes ?? 0));
      return {
        ok: true,
        op: applied.op,
        revision: applied.revision,
      };
    },
    { reason: "undo", skipUndoPush: true },
  );
}
