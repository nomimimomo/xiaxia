import * as M from "./model.js";
export { exportJournalMarkdown, buildJournalMarkdownBlob } from "./journal-markdown.js";
export { sanitizeExportPayload, previewSecretsMergeV2, applySecretsMergeAndRevalidate } from "./sanitize-export.js";
import { stalePeriods, pendingBuckets } from "./organize.js";
import { runSummaryTask } from "./tasks.js";
import { archiveInput } from "./archive.js";
export { validateBook, mergeBook, importConflicts } from "./book-codec.js";

function detectIsGroup(j) {
  const ctx = j?.context?.() ?? {};
  return !!(ctx.isGroup || j?.db?.isGroup || (ctx.groupId != null && ctx.groupId !== ""));
}

export function exportPrecheck(j) {
  const isGroup = detectIsGroup(j);
  const pending = M.pendingTurns(j.db, j.src);
  const periods = stalePeriods(j.db, j.src, isGroup);
  const bucketCount = isGroup
    ? periods.reduce((n, p) => n + pendingBuckets(j.db, p).length, 0)
    : periods.length;
  return {
    pendingTurns: pending.map((t) => ({ id: t.id, sourceId: t.sourceId, sourceIds: [...t.sourceIds], contentVersion: t.contentVersion, compositeKey: t.compositeKey, startIndex: t.startIndex, endIndex: t.endIndex })),
    stalePeriods: periods,
    estimatedCalls: pending.length + bucketCount,
    snapshotRevision: j.db.revision,
    totalValidRecords: j.db.records.filter((r) => r.valid && !r.retired).length,
    summaryText: pending.length + " 回合待摘要，" + periods.length + " 个阶段待更新；预计至少 " + (pending.length + bucketCount) + " 次 API 调用（补摘要后可能识别出新阶段），直接导出不调用 API。",
  };
}

// Explicitly invoked by the export confirmation UI; exportBook itself never calls a model.
export async function completeExport(j, { snapshotId, precheck } = {}) {
  j.assertEnabled();
  j.assertWritable();
  j.assertNotBusy();
  if (j._exportCompleting) throw Error("导出补全正在运行");
  j._exportCompleting = true;
  const epoch = j.epoch, owner = j.owner, branchId = M.activeBranchId(j.db);
  let snapshot;
  const current = () => {
    if (epoch !== j.epoch || owner !== j.owner || branchId !== M.activeBranchId(j.db)) throw Error("存档或分支已切换，停止导出补全");
  };
  try {
    await j.refresh();
    current();
    j.db.exportSnapshots ??= [];
    snapshot = snapshotId ? j.db.exportSnapshots.find((s) => s.id === snapshotId) : null;
    if (snapshotId && !snapshot) throw Error("导出快照不存在");
    if (!snapshot) {
      const check = exportPrecheck(j);
      if (precheck && (precheck.snapshotRevision !== check.snapshotRevision ||
        JSON.stringify(precheck.pendingTurns) !== JSON.stringify(check.pendingTurns))) throw Error("导出预检查后来源已变化，请重新确认 API 范围");
      snapshot = { id: M.uid(), bookId: j.db.bookId, owner, branchId, revision: check.snapshotRevision,
        targets: check.pendingTurns, recordVersions: j.db.records.filter((r) => r.valid).map((r) => ({ id: r.id, revision: r.revision })),
        sourceVersions: j.src.map((s) => ({ id: s.id, hash: s.hash })), donePeriods: [], status: "pending", at: Date.now() };
      j.db.exportSnapshots.push(snapshot);
    }
    if (snapshot.bookId !== j.db.bookId || snapshot.owner !== owner || snapshot.branchId !== branchId) throw Error("快照不属于当前存档或分支");
    if (snapshot.status === "done") return { snapshotId: snapshot.id, status: "done", taskId: snapshot.taskId ?? null, pack: M.clone(snapshot.pack) };
    j.stopped = false;
    snapshot.status = "running";
    await j.save();
    current();
    const targets = snapshot.targets;
    const remainingTargets = targets.filter((t) => !j.db.records.some((r) => !r.imported && r.valid && r.sourceId === t.id && r.contentVersion === t.contentVersion && (r.branchId ?? M.DEFAULT_BRANCH_ID) === branchId));
    if (j.stopped) {
      snapshot.status = "paused";
      await j.save();
      return { snapshotId: snapshot.id, status: "paused", pack: null };
    }
    if (remainingTargets.length) {
      await runSummaryTask(j, { start: Math.min(...targets.map((t) => t.startIndex)), end: Math.max(...targets.map((t) => t.endIndex)),
        single: true, resumeId: snapshot.taskId ?? null, targetSnapshot: targets, exportSnapshotId: snapshot.id, promptKind: "floor" });
      current();
      const task = j.db.tasks.find((t) => t.id === snapshot.taskId);
      if (j.stopped || !task || task.status !== "done") {
        snapshot.status = "paused";
        await j.save();
        return { snapshotId: snapshot.id, status: snapshot.status, taskId: snapshot.taskId, pack: null };
      }
    }
    const allowed = new Set(snapshot.recordVersions.map((r) => r.id));
    for (const t of targets) {
      const r = j.db.records.find((r) => !r.imported && r.valid && r.sourceId === t.id && r.contentVersion === t.contentVersion && (r.branchId ?? M.DEFAULT_BRANCH_ID) === branchId);
      if (!r) throw Error("快照来源已变化或摘要缺失，请重新预检查");
      allowed.add(r.id);
    }
    for (const version of snapshot.recordVersions) {
      if (!j.db.records.some((r) => r.id === version.id && r.valid && r.revision === version.revision)) throw Error("快照摘要版本已变化，请重新预检查");
    }
    const view = { ...j.db, records: j.db.records.filter((r) => allowed.has(r.id)) };
    const frozenSrc = j.src.filter((s) => snapshot.sourceVersions.some((v) => v.id === s.id && v.hash === s.hash));
    const isGroup = detectIsGroup(j);
    snapshot.periods ??= stalePeriods(view, frozenSrc, isGroup);
    if (isGroup) snapshot.doneBuckets ??= [];
    for (const period of snapshot.periods) {
      if (snapshot.donePeriods.includes(period)) continue;
      current();
      if (j.stopped) break;
      if (isGroup) {
        const buckets = pendingBuckets(view, period);
        for (const bucket of buckets) {
          if (snapshot.doneBuckets.includes(bucket.scopeKey)) continue;
          current();
          if (j.stopped) break;
          const draft = await j._archiveDraft(() => bucket, {
            period,
            scopeKey: bucket.scopeKey,
            scopeKind: bucket.scopeKind,
            knownBy: bucket.knownBy,
            dirty: false,
            dirtyReason: null,
            dirtyFloors: [],
            dirtyRecordIds: [],
            needsUpdate: false,
            errata: [],
          });
          current();
          j.db.archiveDrafts ??= [];
          j.db.archiveDrafts = j.db.archiveDrafts.filter((d) => d.id !== draft.id);
          j.db.archiveDrafts.push(draft);
          snapshot.doneBuckets.push(bucket.scopeKey);
          await j.save();
        }
        if (j.stopped) break;
        snapshot.donePeriods.push(period);
        await j.save();
      } else {
        const draft = await j._archiveDraft(() => archiveInput(view, period), { period });
        current();
        j.db.archiveDrafts ??= [];
        j.db.archiveDrafts = j.db.archiveDrafts.filter((d) => d.id !== draft.id);
        j.db.archiveDrafts.push(draft);
        snapshot.donePeriods.push(period);
        await j.save();
      }
    }
    snapshot.status = j.stopped ? "paused" : "done";
    if (snapshot.status === "done") {
      const pack = M.exportBook({ ...j.db, records: view.records }), recordIds = new Set([...pack.records, ...pack.provenance].map((r) => r.id));
      const sourcesFit = (entry) => entry.sources?.length && entry.sources.every((s) => recordIds.has(typeof s === "string" ? s : s.id));
      pack.archives = pack.archives.filter(sourcesFit);
      pack.archiveDrafts = pack.archiveDrafts.filter(sourcesFit);
      pack.events = pack.events.filter(sourcesFit);
      const eventIds = new Set(pack.events.map((e) => e.id));
      pack.anniversaries = pack.anniversaries.filter((a) => (!a.eventId || eventIds.has(a.eventId)) && (!a.sources?.length || sourcesFit(a)));
      snapshot.pack = pack;
    }
    await j.save();
    current();
    return { snapshotId: snapshot.id, status: snapshot.status, taskId: snapshot.taskId ?? null,
      pack: snapshot.status === "done" ? M.clone(snapshot.pack) : null, draftIds: (j.db.archiveDrafts ?? []).filter((d) => snapshot.donePeriods.includes(d.period)).map((d) => d.id) };
  } catch (e) {
    if (snapshot && epoch === j.epoch && owner === j.owner) {
      snapshot.status = e.isCancelled || j.stopped ? "paused" : "failed";
      snapshot.error = e.message;
      try { await j.save(); } catch { /* Keep the original failure; unverified progress is never reported as saved. */ }
    }
    throw e;
  } finally {
    j._exportCompleting = false;
  }
}
