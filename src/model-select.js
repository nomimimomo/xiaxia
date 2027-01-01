import { groupSpeaker } from "./cache-guard.js";
import { auditSummaryQuality } from "./summary-quality.js";
import { DEFAULT_BRANCH_ID, activeBranchId, buildRpTurns, stripThinkAndReasoning,
  isManualSummaryFloor, makeCompositeKey } from "./model-core.js";
import { isUserInputSource } from "./new-date.js";
import { getOrBuildDerived, invalidateDerivedCache, computeLightweightStamp, estimateFastTokenBounds, lruValue } from "./derived-cache.js";
import { buildTailWindowTurns } from "./tail-turns.js";
import { blockedArchive, filterConsolidatedForSpeaker, visibleFloor } from "./epistemic-partition.js";
import { formatClaimPrefix, canSpeakerKnow, canSpeakerKnowWithSources } from "./epistemic.js";

export function sameSources(r, turn) {
  return (!r.sourceRefs || r.sourceRefs.length === turn.sources.length) &&
    r.sourceIds?.length === turn.sourceIds.length &&
    r.sourceIds.every((id, i) => id === turn.sourceIds[i] &&
      (!r.sourceRefs || (r.sourceRefs[i]?.id === id && r.sourceRefs[i]?.hash === turn.sources[i].hash)));
}

export function slidingWindowState(db, src = []) {
  const branchId = activeBranchId(db);
  const n = Number(db?.settings?.window ?? 5);
  const windowSize = Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 5;
  const turns = buildRpTurns(db, src);
  const cutoffTurn = Math.max(0, turns.length - windowSize);
  const windowTurns = turns.slice(cutoffTurn);
  const outsideTurns = turns.slice(0, cutoffTurn);

  // O(R + T) indexed lookup instead of O(T * R) repeated linear scans
  const recordsBySource = new Map();
  for (const r of db?.records ?? []) {
    if (!r || r.imported || !r.valid || (r.branchId ?? DEFAULT_BRANCH_ID) !== branchId) continue;
    let bucket = recordsBySource.get(r.sourceId);
    if (!bucket) recordsBySource.set(r.sourceId, (bucket = []));
    bucket.push(r);
  }
  const tombstonesBySource = new Map();
  for (const t of db?.tombstones ?? []) {
    if (!t || (t.branchId && t.branchId !== branchId)) continue;
    let bucket = tombstonesBySource.get(t.sourceId);
    if (!bucket) tombstonesBySource.set(t.sourceId, (bucket = []));
    bucket.push(t);
  }
  const isTurnHandled = (turn) => {
    const tBucket = tombstonesBySource.get(turn.primary.id);
    if (tBucket) {
      const version = turn.contentVersion ?? turn.hash;
      if (tBucket.some((t) => t.hash === version || t.hash === turn.primary.hash)) return true;
    }
    if (turn.bookId && turn.bookId !== db.bookId) return false;
    if (turn.branchId !== branchId) return false;
    const rBucket = recordsBySource.get(turn.sourceId);
    if (!rBucket) return false;
    const version = turn.contentVersion ?? turn.hash;
    return rBucket.some((r) => {
      if (r.contentVersion === turn.primaryHash || r.contentVersion === turn.contentVersion) return true;
      return (r.contentVersion ?? r.hash) === version &&
        r.sourceState === "complete" && r.bookId === db.bookId && sameSources(r, turn);
    });
  };

  const slidOutPendingTurns = [];
  const allPendingTurns = [];
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    if (isTurnHandled(turn)) continue;
    allPendingTurns.push(turn);
    if (i < cutoffTurn) slidOutPendingTurns.push(turn);
  }

  const cutoff =
    windowTurns.length > 0 ? windowTurns[0].startIndex : turns.trailingUsers[0]?.index ?? src.length;
  const windowFloors = src.slice(cutoff);
  const outsideFloors = src.slice(0, cutoff);
  const slidOutPending = slidOutPendingTurns.map((t) => t.primary);
  const defaultRange = {
    start: allPendingTurns[0]?.startIndex ?? Math.max(0, src.length - 1),
    end: allPendingTurns.at(-1)?.endIndex ?? Math.max(0, src.length - 1),
    hasPending: allPendingTurns.length > 0,
    pendingCount: allPendingTurns.length,
    pendingTurns: allPendingTurns.length,
  };
  return {
    trailingUsers: turns.trailingUsers,
    windowSize,
    cutoff,
    cutoffTurn,
    turns,
    windowTurns,
    outsideTurns,
    windowFloors,
    outsideFloors,
    slidOutPending,
    slidOutPendingTurns,
    pendingTurns: allPendingTurns,
    defaultRange,
  };
}

export function contextEligible(db, r, { allowRetired = false } = {}) {
  return Boolean(r?.valid && !r.imported && !r.displayOnly && (!r.retired || allowRetired) &&
    r.branchId === activeBranchId(db) && r.bookId === db.bookId &&
    r.sourceState === "complete" && !r.date?.anchorInvalid && (r.text?.trim() || (allowRetired && r.retired)));
}
export function metabolism(db, now) {
  const current = Number(now.slice(0, 4)) * 12 + Number(now.slice(5, 7) || 1);
  return db.records
    .filter((r) => r.valid && !r.retired)
    .map((r) => {
      const related = db.events.filter(
        (e) => e.valid && e.sources.includes(r.id),
      );
      const meaningful =
        r.protected ||
        r.manual ||
        related.some((e) => e.protected || e.manual || e.importance >= 3) ||
        db.anniversaries.some(
          (a) => a.valid && (a.sources ?? []).includes(r.id),
        );
      const known = /^\d{4}/.test(r.date.value) && !r.date.conflict;
      const age = known
        ? current -
          (Number(r.date.value.slice(0, 4)) * 12 +
            Number(r.date.value.slice(5, 7) || 1))
        : 0;
      const archive = db.archives.find(
        (a) =>
          a.valid &&
          a.sources.some((s) => s.id === r.id && s.revision === r.revision),
      );
      const action =
        !meaningful && known && age > db.settings.yearAge && archive
          ? "retire"
          : !meaningful && known && age >= db.settings.monthAge && archive
            ? "compress"
            : "keep";
      return {
        id: r.id,
        revision: r.revision,
        hash: r.hash,
        action,
        archiveId: archive?.id,
        reason: meaningful
          ? "人工保护、重要事件或纪念日关联"
          : !known
            ? "日期未确定，保留"
            : !archive
              ? "缺少有效归档，保留原记忆"
              : action === "retire"
                ? "久远普通细节已有归档承接"
                : action === "compress"
                  ? "以有效年月叙事承接，折叠楼层细节"
                  : "仍在保留范围",
      };
    });
}
export function anniversaryNear(item, now, days = 7) {
  if (now.length !== 10 || item.date?.length !== 10) return false;
  const current = Date.parse(now + "T00:00:00Z");
  if (item.repeat === "once")
    return (
      Math.abs(Date.parse(item.date + "T00:00:00Z") - current) <=
      days * 86400000
    );
  const year = Number(now.slice(0, 4)),
    tail = item.date.slice(4);
  return [-1, 0, 1].some((delta) => {
    const text = String(year + delta) + tail,
      dt = new Date(text + "T00:00:00Z");
    return (
      dt.toISOString().slice(0, 10) === text &&
      Math.abs(dt.getTime() - current) <= days * 86400000
    );
  });
}

// Retain ordering only while every record and its sort key still match.
// Live availability, exclusions and archive permissions are checked on every call.
function orderedFloors(index, records) {
  const old = index.order;
  if (old && old.refs.length === records.length &&
      records.every((r,i) => old.refs[i] === r && old.keys[i] === r.index)) return old.sorted;
  const sorted = records.slice().sort((a,b) => b.index - a.index);
  index.order = { refs: records.slice(), keys: records.map(r => r.index), sorted };
  return sorted;
}

function floorVisibility(index, db, speaker, opts) {
  const group = opts.failClosedOnMissingSpeaker;
  if (!group && !speaker) return () => true;
  const scope = JSON.stringify([group, typeof speaker, String(speaker),
    db.archives.map(a => [a.id, !!blockedArchive(a)])]);
  const visible = lruValue(index.scopes, scope, () => new WeakMap());
  return r => {
    const ep = r.epistemic;
    if (group && !ep && r.knownBy === undefined && !r.restricted && !r.scopeKind) return true;
    const sig = JSON.stringify([r.valid, r.displayOnly, r.restricted, r.scopeKind,
      r.knownBy === undefined, r.knownBy, r.participants, !!ep, ep?.restricted,
      ep && Object.hasOwn(ep, "knownBy"), ep?.knownBy === undefined, ep?.knownBy, ep?.participants]);
    const cached = visible.get(r);
    if (cached?.sig === sig) return cached.ok;
    const ok = group
      ? visibleFloor(r, speaker)
      : canSpeakerKnow(r, speaker, opts);
    visible.set(r, { sig, ok });
    return ok;
  };
}

// The plain replay cache contains exactly one source and one revision per
// segment. Keep nested arrays private, including for non-scalar legacy data.
function copyFloorSegment(row) {
  const object = x => x !== null && typeof x === "object";
  if (object(row.id) || object(row.date) || object(row.index) || object(row.orderKey) ||
      object(row.structured.time) || object(row.sourceIds[0]) || object(row.revisions[0][1]))
    return structuredClone(row);
  return { ...row, structured: { ...row.structured }, sourceIds: row.sourceIds.slice(),
    ranges: [row.ranges[0].slice()], revisions: [row.revisions[0].slice()] };
}

// Select representations as one coverage chain. Coverage is committed only after a
// representation fits the budget, so a rejected year falls back to month/floor.
// Inject the journal mutation hooks once, keeping the dependency graph one-way.
export function createSelection({ reconcileSources, reconcile, pending }) {
  // A complete prefix cannot depend on later turns. Keep the full reconciliation
  // path for edits, multi-source history, anchors and missing/duplicate evidence.
  // Only selection can use this projection. Explicit reconcile/active must
  // still register every unarchived turn for subsequent upserts.
  function project(db, src, old) {
    const n = db.records.length;
    if (!n || src.length < n * 2 || db.settings.excludedSourceIds?.length ||
        db.settings.excluded?.length || db.archives.length || db.archiveDrafts?.length ||
        db.events.length || db.anniversaries.length || db.tasks?.length || !db.bookId)
      return reconcileSources(db, src);
    if (old?.extend?.(src)) return old;
    const branchId = activeBranchId(db), by = new Map(), recordIds = new Set();
    const hashes = new Array(n), raw = new Array(n), keys = new Array(n), ids = new Array(n);
    const rows = db.records.slice();
    for (let i = 0; i < n; i++) {
      const r = db.records[i], s = src[i];
      if (!s?.id || !s.hash || s.ambiguous || s.index !== i || s.isTrueSystem ||
          isManualSummaryFloor(s) || s.user || isUserInputSource(s) ||
          r.imported || r.date?.anchor || r.branchUnverified || r.pendingEvidence ||
          r.primaryHash !== s.hash || r.bookId !== db.bookId || r.displayOnly == null ||
          r.branchId !== branchId || r.sourceId !== s.id || by.has(s.id) || recordIds.has(r.id) ||
          (r.structured && (r.structured.time !== "" || r.structured.location !== "" ||
            !Array.isArray(r.structured.people) || r.structured.people.length)) ||
          r.sourceIds?.length !== 1 || r.sourceIds[0] !== s.id ||
          r.sourceRefs?.length !== 1 || r.sourceRefs[0]?.id !== s.id ||
          r.sourceRefs[0]?.hash !== s.hash || r.contentVersion !== s.hash)
        return reconcileSources(db, src);
      by.set(s.id, s);
      recordIds.add(r.id);
      hashes[i] = s.hash;
      ids[i] = s.id;
      raw[i] = s.raw;
      keys[i] = r.id;
    }
    const prefix = src.slice(0, n);
    let end = n, tail = new Array(Math.ceil((src.length - n) * 1.25));
    function append() {
      if (src.length - n > tail.length) tail.length = Math.ceil((src.length - n) * 1.25);
      for (let i = end; i < src.length; i++) {
        const id = src[i].id;
        if (by.has(id)) return false;
        tail[i - n] = id;
      }
      end = src.length;
      return true;
    }
    if (!append()) return reconcileSources(db, src);
    // Commit only after every row and the disjoint suffix have been verified.
    const branch = db.branches?.find(b => b.id === branchId);
    const signature = branch && n >= (branch.archivedSignature?.length ?? 0) ? new Array(n) : null;
    for (let i = 0; i < n; i++) {
      const r = rows[i];
      if (typeof r.text === "string") r.text = stripThinkAndReasoning(r.text);
      if (typeof r.rawOutput === "string") r.rawOutput = stripThinkAndReasoning(r.rawOutput);
      r.index = i;
      if (r.floorRange?.length !== 2 || r.floorRange[0] !== i || r.floorRange[1] !== i)
        r.floorRange = [i,i];
      r.valid = true;
      r.sourceState = "complete";
      r.compositeKey = makeCompositeKey(r.sourceId, hashes[i], branchId);
      if (signature) signature[i] = { sourceId:r.sourceId, hash:r.hash, index:i };
    }
    db.branchAlert = null;
    if (signature) {
      branch.archivedSignature = signature;
      branch.archivedHeadIndex = n - 1;
    }
    const index = { by, lines:new WeakMap(), scopes:new Map(), counters:new WeakMap(), fills:new WeakMap() };
    const stamp = computeLightweightStamp(db, prefix);
    function unchanged() {
      if (db.records.length !== n) return false;
      for (let i = 0; i < n; i++) {
        const s = src[i], r = db.records[i];
        if (s !== prefix[i] || ids[i] !== s.id || hashes[i] !== s.hash || raw[i] !== s.raw ||
            s.index !== i || s.isTrueSystem || s.manualSummary || s.user || s.is_user || s.ambiguous ||
            r !== rows[i] || keys[i] !== r.id || r.branchId !== branchId || r.bookId !== db.bookId ||
            r.sourceId !== s.id || r.contentVersion !== s.hash || r.primaryHash !== s.hash ||
            r.imported || r.pendingEvidence || r.branchUnverified || r.date?.anchor ||
            r.sourceIds?.length !== 1 || r.sourceIds[0] !== s.id ||
            r.sourceRefs?.length !== 1 || r.sourceRefs[0]?.id !== s.id || r.sourceRefs[0]?.hash !== s.hash)
          return false;
      }
      for (let i = n; i < end; i++) if (src[i].id !== tail[i - n]) return false;
      return true;
    }
    index.current = () => end === src.length && unchanged();
    index.extend = next => next === src && src.length > end && stamp === computeLightweightStamp(db, prefix) &&
      unchanged() && append();
    return index;
  }

  function selectionIndex(db, src, layersOnly = false) {
    let fresh = false;
    const read = () => getOrBuildDerived(db, src, old => {
      fresh = true;
      return layersOnly ? project(db, src, old) : reconcileSources(db, src);
    }, "selection");
    const index = read();
    if (fresh || ((layersOnly || !index.extend) && index.current())) return index;
    invalidateDerivedCache(db);
    return read();
  }

  function active(db, src) {
    selectionIndex(db, src);
    return db.records.filter((r) => r.valid && !r.retired);
  }
  function health(db, src) {
    reconcile(db, src);
    const win = slidingWindowState(db, src);
    const { total, score, flaggedCount, countsByCode } = auditSummaryQuality(db, src);
    return {
      存档: db.owner,
      当前分支: activeBranchId(db),
      分支数量: (db.branches ?? []).length,
      窗口长度N: win.windowSize,
      大总结阈值M: Number(db.settings?.consolidateThreshold ?? 20),
      滑出待摘要: win.slidOutPendingTurns.length,
      有效摘要: db.records.filter((x) => x.valid && !x.retired).length,
      摘要质量: {
        检查数: total, 得分: score, 待核对: flaggedCount,
        摘要过长: countsByCode.ratio_bloat, 相邻重复: countsByCode.repeat_drift,
        信息过少: countsByCode.info_collapse, 低置信标记: countsByCode.low_trust_flag,
        未提及发言人: countsByCode.missing_actor,
      },
      失效摘要: db.records.filter((x) => !x.valid).length,
      待摘要回合: win.pendingTurns.length,
      待摘要: pending(db, src).length,
      待核对日期: db.records.filter((x) => x.date?.conflict).length,
      失效归档: db.archives.filter((x) => !x.valid).length,
      断开事件: db.events.filter((x) => !x.valid).length,
      字节数: new TextEncoder().encode(JSON.stringify(db)).length,
    };
  }

  async function chooseLayers(db, src, count, available = null, owner = db) {
    if (db.settings.pluginDisabled || db.settings.summaryMode === "disabled") {
      return { text: "", tokens: 0, chosen: [], omitted: [], sourceIds: [], emptyReason: "插件或上下文注入已停用" };
    }
    return fillLayers(db, src, count, available, owner, true);
  }

  async function fillLayers(db, src, count, available, owner, speculate) {
    const index = selectionIndex(owner, src, db === owner);
    const { by: indices, lines } = index;
    const rawWindow = Number(db?.settings?.window ?? 5);
    const windowSize = Number.isFinite(rawWindow) ? Math.max(0, Math.trunc(rawWindow)) : 5;
    const recent = new Set();
    if (windowSize > 0) {
      const tail = buildTailWindowTurns(db, src, windowSize);
      for (const t of tail) {
        for (const s of t.sources) recent.add(s.id);
      }
      for (const s of tail.trailingUsers ?? []) recent.add(s.id);
    }

    const epOpts = { failClosedOnMissingSpeaker: Boolean(db.failClosedOnMissingSpeaker || db.isGroupChat || db.isGroup || (db.groupId != null && db.groupId !== "")) };
    const activeSpeaker = epOpts.failClosedOnMissingSpeaker
      ? groupSpeaker(db, null, db.activeSpeaker) : db.activeSpeaker ?? null;
    if (db.groupId != null && db.groupId !== "" && !activeSpeaker) {
      return { text: "", tokens: 0, segments: [], chosen: [], sourceIds: [],
        omitted: db.records.filter(r => r.valid).map(r => ({ id:r.id, reason:"当前角色不知情" })),
        emptyReason: "没有可用的群聊发言人", position: db.settings.position,
        depth: db.settings.depth, role: db.settings.role };
    }
    const checkSpeaker = Boolean(activeSpeaker || epOpts.failClosedOnMissingSpeaker);
    const excludedSet = new Set(db.settings.excludedSourceIds ?? []);

    const allowed = floorVisibility(index, db, activeSpeaker, epOpts);
    const budgetLimit = Number(db.settings.budget ?? 0);
    // Only replay when every record was selected as a candidate. Re-authorize
    // each one in DB order before reusing the sorted result, including omissions.
    const plain = db.records.length > 32 && !db.archives.length && !db.events.length &&
      (!db.settings.anniversaryInject || !db.anniversaries.length) && db.settings.injectFloors !== false;
    const saved = plain && index.fills.get(count);
    if (saved && saved.budget === budgetLimit && saved.rows.length === db.records.length &&
        db.records.every((r,i) => {
          const x = saved.rows[i];
          return x.record === r && x.id === r.id && x.index === r.index && x.revision === r.revision &&
            !r.sources && !r.reminder && contextEligible(db, r) && allowed(r) &&
            r.sourceIds?.length === 1 && x.source === r.sourceIds[0] &&
            !recent.has(x.source) && !excludedSet.has(x.source) &&
            (available === null || available.has(x.source)) &&
            x.text === r.text && x.order === r.orderKey &&
            x.date === (r.date?.value ?? r.period) && x.conflict === r.date?.conflict &&
            x.historical === !!r.date?.historicalCandidates?.length &&
            x.time === r.structured?.time && x.kind === (r.epistemic?.factKind ?? r.epistemic?.epistemic?.factKind);
        })) {
      const measured = await count(saved.text);
      if (measured === saved.tokens && measured <= budgetLimit) {
        const rows = saved.segments.map(copyFloorSegment);
        return {
          text: saved.text, tokens: measured, segments: rows, chosen: rows.map(x => x.id),
          sourceIds: [...new Set(rows.map(x => x.sourceIds[0]))],
          omitted: saved.omitted.map(x => ({ id: x.id, reason: x.reason })), emptyReason: "",
          label: "预计层级承接；以生成时请求副本的覆盖核验为准",
          position: db.settings.position, depth: db.settings.depth, role: db.settings.role,
        };
      }
      index.counters.delete(count);
      index.fills.delete(count);
    }
    // Fully authorized singletons are already in strict source order. For
    // undated rows this is also the final timeline order, including ties
    // (there are none). Fall through on any partial coverage or live edit.
    const projected = plain && !!index.extend && db.records.every((r,i) =>
      r.index === i && !r.sources && !r.reminder && !r.date?.value && !r.period &&
      contextEligible(db, r) && allowed(r) && !recent.has(r.sourceId) &&
      !excludedSet.has(r.sourceId) && (available === null || available.has(r.sourceId)));
    const sortTimeline = projected ? null : (await import("./reading.js")).sortTimeline;
    const rs = projected ? db.records : [], rsById = db.events.length ? new Map() : null;
    // Store the single-source lookup alongside membership. Multi-source rows
    // and duplicate ids always use the full coverage path below.
    const eligibleIds = projected ? null : new Map();
    const records = projected ? null : new Map();
    const epistemicBlocked = [];
    if (!projected) for (const r of db.records) {
      records.set(r.id, r);
      if (r.valid && !r.retired) {
        rs.push(r);
        rsById?.set(r.id, r);
      }
      // Unmarked legacy floors retain their original public delivery contract.
      const speakerOk = allowed(r);
      if (checkSpeaker && r.valid && !speakerOk) {
        epistemicBlocked.push({ id: r.id, reason: "当前角色不知情" });
      }
      if (
        speakerOk &&
        contextEligible(db, r, { allowRetired: true }) &&
        r.sourceIds?.length &&
        r.sourceIds.every(id => indices.has(id) && !recent.has(id) &&
          (available === null || available.has(id)) && !excludedSet.has(id))
      ) {
        eligibleIds.set(r.id, r.sourceIds.length === 1 ? indices.get(r.sourceIds[0])?.index : null);
      }
    }
    // Reuse the descending stable order for the date anchor and candidate priority.
    const eligible = projected ? rs.slice().reverse() : [];
    let now = "";
    if (!projected) for (const r of orderedFloors(index, rs)) {
      if (!now && !r.imported && r.date.value) now = r.date.value;
      if (eligibleIds.has(r.id) ||
          (r.imported && !r.displayOnly && (!checkSpeaker || canSpeakerKnow(r, activeSpeaker, epOpts))))
        eligible.push(r);
    }
    const monthNumber = (v) =>
      Number(v.slice(0, 4)) * 12 + Number(v.slice(5, 7) || 1);
    // Legacy standalone month projections have no replacement authority.
    const standalone = a => !db.requireCompleteSources && !a.kind && !a.bookId && a.period && available === null && a.sources.every(x=>{
      const r = records.get(x.id);
      return r?.valid && r.bookId === db.bookId && r.branchId === activeBranchId(db) && !excludedSet.has(r.sourceId) && !r.displayOnly && !r.retired && !recent.has(r.sourceId) &&
        r.revision === x.revision && r.sourceIds?.length === 1 && indices.has(r.sourceId);
    });
    const archives = db.archives
      .filter(
        (a) =>
          a.valid && !a.displayOnly &&
          !((a.dirtyFloors?.length || a.dirtyRecordIds?.length) && !a.manual && !a.protected && !a.manualLock) &&
          (a.period?.length === 4
            ? db.settings.injectYears !== false
            : db.settings.injectMonths !== false) &&
          a.sources.length &&
          !blockedArchive(a) &&
          (!checkSpeaker || filterConsolidatedForSpeaker([a], {
            speaker: activeSpeaker, isGroup: epOpts.failClosedOnMissingSpeaker, recordsById: records,
          }).length) &&
          (a.sources.every(x => eligibleIds.has(x.id) && records.get(x.id).revision === x.revision) || standalone(a)) &&
          (a.kind === "range" || !now ||
            monthNumber(now) - monthNumber(a.period) >=
              (a.period?.length === 4
                ? db.settings.yearAge
                : db.settings.monthAge)),
      )
      .sort(
        (a, b) =>
          (a.period?.length ?? 0) - (b.period?.length ?? 0) || String(b.period ?? "").localeCompare(String(a.period ?? "")),
      );
    const events = db.events.filter(
      (e) =>
        e.valid &&
        db.settings.injectEvents !== false &&
        e.importance >= 3 &&
        e.sources.every((id) => eligibleIds.has(id)) &&
        (!checkSpeaker || canSpeakerKnowWithSources(e, activeSpeaker, records, epOpts)) &&
        !e.sources.some((id) =>
          recent.has(rsById.get(id)?.sourceId),
        ),
    );
    const archivesSet = new Set(archives);
    const eventsSet = new Set(events);
    const floors = db.settings.injectFloors === false ? [] : eligible;
    const candidates = !archives.length && !events.length && !db.settings.anniversaryInject
      ? floors : [...archives, ...floors, ...events];

    const covered = new Set(), omitted = [...epistemicBlocked];
    let segments = [], text = "", tokens = 0;
    if (db.settings.anniversaryInject)
      for (const a of db.anniversaries.filter(a => a.valid && anniversaryNear(a, now, db.settings.anniversaryDays)))
        candidates.push({id:a.id,date:{value:a.date},text:"重要日期："+a.name, reminder:true});

    function render(rows) {
      let previous = "";
      return rows.map(row => {
        const prefix = row.date && previous !== row.date ? row.date+" " : "";
        previous = row.date;
        return prefix + row.line + "\n";
      }).join("");
    }
    const simple = projected || plain && candidates.length === db.records.length && records.size === db.records.length &&
      candidates.every(r => !r.imported && !r.sources && !r.reminder && r.sourceIds?.length === 1);
    const floorIndex = r => projected ? r.index : eligibleIds.get(r.id);
    const snapshot = simple && db.records.map(r => ({
      record: r, id: r.id, revision: r.revision, source: r.sourceIds[0], text: r.text,
      index: r.index, order: r.orderKey, date: r.date?.value ?? r.period, conflict: r.date?.conflict,
      historical: !!r.date?.historicalCandidates?.length, time: r.structured?.time,
      kind: r.epistemic?.factKind ?? r.epistemic?.epistemic?.factKind,
    }));
    // Store the common prefix once, not thousands of full prompts. Only reuse
    // exact measurements for the same tokenizer, prefix and suffix.
    const previous = index.counters.get(count);
    let probes, probeSize = -1;
    function probe(suffix, prepend = false) {
      if (probeSize !== segments.length || probes?.prepend !== prepend) {
        probeSize = segments.length;
        probes = previous?.prefix === text && previous.prepend === prepend ? previous : { prefix: text, prepend, values: new Map() };
        index.counters.set(count, probes);
      }
      if (probes.values.has(suffix)) return probes.values.get(suffix);
      return Promise.resolve(count(prepend ? suffix + text : text + suffix)).then(n => {
        if (Number.isFinite(n) && probes.values.size < 8192) probes.values.set(suffix, n);
        return n;
      });
    }
    function floorBody(r, date) {
      let body = stripThinkAndReasoning(r.text).trim();
      if (date && body.startsWith(date)) body = body.slice(date.length).trimStart();
      if (r.epistemic && r.epistemic.factKind !== "fact") {
        const claimPrefix = formatClaimPrefix(r.epistemic);
        if (claimPrefix && !body.startsWith(claimPrefix)) body = claimPrefix + body;
      }
      return body;
    }
    const segDates = new Set();
    const timedByDate = new Map();
    const untimedDates = new Set();
    const segOrder = (a, b) => {
      const ad = a.date || "\uffff", bd = b.date || "\uffff";
      if (ad !== bd) return ad < bd ? -1 : 1;
      if (!untimedDates.has(a.date)) {
        const as = timedByDate.get(a) ?? null, bs = timedByDate.get(b) ?? null;
        if (as !== null && bs !== null && as !== bs) return as - bs;
      }
      if (a.index !== b.index) return a.index - b.index;
      const ak = String(a.orderKey ?? a.id ?? ""), bk = String(b.orderKey ?? b.id ?? "");
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    };
    const segStartOf = (seg) => {
      if (seg.date.length !== 10) return null;
      const t = String(seg.structured?.time ?? "").trim();
      const m = t.match(/^(?:(\d{4}-\d{2}-\d{2})[ T])?([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?=$|\s|[-~至–—])/);
      return m && (!m[1] || m[1] === seg.date) ? Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0) : null;
    };
    const insertPos = (list, seg) => {
      let lo = 0, hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (segOrder(list[mid], seg) <= 0) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };
    // Batch the first ordinary floors only. A failed speculative batch is
    // replayed in original priority order, so a large row cannot starve a fallback.
    let batching = speculate && !archives.length && !events.length && (!db.settings.anniversaryInject || !db.anniversaries.length) &&
      budgetLimit > 128 && candidates.length > 32;
    let estimated = 0;
    const replay = () => fillLayers(db, src, count, available, owner, false);
    for (const r of candidates) {
      if (!budgetLimit || tokens >= budgetLimit) {
        omitted.push({id:r.id,reason:"预算不足，下级记录仍可候选"});
        continue;
      }
      const isArchive = !projected && archivesSet.has(r);
      const isEvent = !projected && eventsSet.has(r);
      const supplemental = (isArchive && standalone(r) && r.sources.some(x=>!eligibleIds.has(x.id))) || isEvent || r.reminder || r.imported;
      // Replay only the cheap budget probe. Recheck permissions above and
      // always ask the current tokenizer before skipping a candidate.
      const probing = tokens > 0 && budgetLimit - tokens <= 64;
      const cached = probing && !projected && lines.get(r);
      const date = r.date?.conflict || r.date?.anchorInvalid ? "" : r.date?.value ?? r.period ?? "";
      let probed = false;
      // In a descending single-floor run the next undated floor is
      // prepended. Probe the exact chronological block before allocating
      // ranges, revision arrays and segments for thousands of rejected rows.
      const floor = simple && probing && !date ? floorIndex(r) : null;
      if (Number.isInteger(floor) && floor < segments[0]?.index && !segments[0].date) {
        const body = floorBody(r, date);
        if (!body) continue;
        const line = "【" + floor + "楼】" + body + "\n";
        // The complete plain fill is cached below. Avoid a second cache of
        // rejected strings and an extra promise chain on the first pass.
        const n = projected && !previous ? await count(line + text) : await probe(line, true);
        if (!Number.isFinite(n) || n < 0 || n > budgetLimit) {
          omitted.push({id:r.id,reason:"预算不足，下级记录仍可候选"});
          continue;
        }
        probed = true;
      }
      if (!probed && cached && !supplemental && !isArchive && !r.sources && !covered.has(r.id) &&
          cached.text === r.text && cached.date === date && cached.kind === (r.epistemic?.factKind ?? r.epistemic?.epistemic?.factKind) &&
          cached.ep === !!r.epistemic && cached.source === r.sourceIds?.[0] && r.sourceIds.length === 1 &&
          cached.floor === indices.get(cached.source)?.index) {
        const est = await probe((date && !segDates.has(date) ? date + " " : "") + cached.line);
        if (!Number.isFinite(est) || est > budgetLimit) {
          omitted.push({id:r.id,reason:"预算不足，下级记录仍可候选"});
          continue;
        }
        probed = true;
      }
      const ids = r.sources?.map(x => typeof x === "string" ? x : x.id) ?? [r.id];
      if (!supplemental && ids.some(id => covered.has(id))) {
        omitted.push({id:r.id,reason:"已由上级归档覆盖"});
        continue;
      }
      const refs = simple ? [r] : ids.map(id => records.get(id)).filter(Boolean);
      const sourceIds = simple ? [r.sourceIds[0]] : supplemental ? [] : [...new Set(refs.flatMap(x => x.sourceIds))];
      const floors = simple ? [floorIndex(r)] : sourceIds.map(id => indices.get(id)?.index).sort((a,b)=>a-b);
      const ranges = [];
      for (const floor of floors) {
        if (ranges.at(-1)?.[1]+1 === floor) ranges.at(-1)[1] = floor;
        else ranges.push([floor,floor]);
      }
      const label = ranges.map(([a,b])=>a===b?a:a+"–"+b).join("、");
      let body = floorBody(r, date);
      if (isArchive && (r.dirtyFloors?.length || r.dirtyRecordIds?.length) && db.errata) {
        const dFloors = new Set(r.dirtyFloors ?? []);
        const dIds = new Set(r.dirtyRecordIds ?? []);
        const errLines = Object.values(db.errata)
          .filter((e) => e && ((e.recordId && dIds.has(e.recordId)) || (Number.isInteger(e.floor) && dFloors.has(e.floor))))
          .map((e) => `[勘误·覆盖前文关于#${e.floor ?? e.recordId}的说法] ${e.correctedSummary}`.trim());
        if (errLines.length) body = [body, ...errLines].filter(Boolean).join("\n");
      }
      if (!body || (isEvent && text.includes(body))) continue;
      const segment = {id:r.id,date,index:floors[0] ?? r.index ?? -1,sourceIds,ranges,
        revisions:refs.map(x=>[x.id,x.revision]), structured:{time:r.structured?.time},
        orderKey:r.orderKey, line:(label?"【"+label+"楼】":"")+body};
      if (r.date?.historicalCandidates?.length) segment.structured.time = "";
      const segStart = segStartOf(segment);
      // Cheap additive token pre-check before rebuilding full rendered output when nearly full
      const minExtra = (date && !segDates.has(date) ? date + " " : "") + segment.line + "\n";
      if (probing && !probed) {
        if (!isArchive && !supplemental && !r.sources && sourceIds.length === 1) {
          lines.set(r, { text:r.text, date, kind:r.epistemic?.factKind ?? r.epistemic?.epistemic?.factKind, ep:!!r.epistemic,
            source:sourceIds[0], floor:floors[0], line:segment.line + "\n" });
        }
        const est = await probe(minExtra);
        if (!Number.isFinite(est) || est > budgetLimit) {
          omitted.push({id:r.id,reason:"预算不足，下级记录仍可候选"});
          continue;
        }
      }
      const prevUntimed = untimedDates.has(date);
      if (segStart === null) untimedDates.add(date);
      else timedByDate.set(segment, segStart);
      const needFullResort = segStart === null && !prevUntimed && segDates.has(date);
      const next = needFullResort
        ? sortTimeline([...segments, segment])
        : (() => {
            const copy = segments.slice();
            copy.splice(insertPos(copy, segment), 0, segment);
            return copy;
          })();
      const output = !needFullResort && next[0] === segment && !date
        ? segment.line + "\n" + text : render(next);
      if (batching) {
        const bounds = estimateFastTokenBounds(minExtra);
        const remaining = budgetLimit - estimated - 64;
        // No estimate is a proof for a custom tokenizer. A predicted miss
        // ends batching and falls through to the exact admission check.
        if (bounds.minTok > remaining) batching = false;
        else if (bounds.maxTok <= remaining) {
          estimated += bounds.estTok;
          segments = next;
          if (date) segDates.add(date);
          text = output;
          if (!supplemental) ids.forEach(id => covered.add(id));
          continue;
        }
        batching = false;
        if (segments.length) {
          tokens = await count(text);
          if (!Number.isFinite(tokens) || tokens < 0 || tokens >= budgetLimit - 64) return replay();
        }
      }
      const n = await count(output);
      if (!Number.isFinite(n) || n < 0 || n > budgetLimit) {
        if (!prevUntimed && segStart === null) untimedDates.delete(date);
        timedByDate.delete(segment);
        omitted.push({id:r.id,reason:"预算不足，下级记录仍可候选"});
        continue;
      }
      segments = next;
      if (date) segDates.add(date);
      text = output;
      tokens = n;
      if (!supplemental || isArchive) ids.forEach(id=>covered.add(id));
    }
    // The final timeline sort can change tokenization. Verify the actual block
    // including labels, date prefixes and newlines, even on a warm cache hit.
    const priority = segments.slice();
    while (segments.length) {
      if (!projected) segments = sortTimeline(segments);
      text = render(segments);
      tokens = await count(text);
      if (Number.isFinite(tokens) && tokens >= 0 && tokens <= budgetLimit) break;
      if (batching) return replay();
      const last = priority.pop();
      omitted.push({ id: last.id, reason: "预算不足，下级记录仍可候选" });
      segments = segments.filter(x => x !== last);
      text = "";
      tokens = 0;
    }
    if (snapshot && text) index.fills.set(count, {
      budget: budgetLimit, rows: snapshot, text, tokens, segments: structuredClone(segments),
      omitted: omitted.slice(epistemicBlocked.length).map(x => ({ ...x })),
    });
    const sourceIds = new Set(segments.flatMap(x=>x.sourceIds));
    return {
      text,segments,chosen:segments.map(x=>x.id),
      emptyReason: text ? "" : !rs.length ? "没有有效摘要" : !eligible.length
        ? (rs.every((r) => recent.has(r.sourceId)) ? `所有已归档摘要均在最近 ${db.settings.window} 回合窗口内` : "本次请求没有可承接的摘要来源")
        : omitted.some((x) => /预算/.test(x.reason)) ? "记忆预算不足" : "没有可用的记忆文本",
      tokens,
      omitted,
      sourceIds: [...sourceIds],
      label: "预计层级承接；以生成时请求副本的覆盖核验为准",
      position: db.settings.position,
      depth: db.settings.depth,
      role: db.settings.role,
    };
  }

  return { active, selectionIndex, health, chooseLayers };
}
