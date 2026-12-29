import {canonicalJson} from "./host-bridge.js";
import {KEY, fingerprint, activeBranchId, confirmEvidence} from "./model.js";
import {compactJournalForSave} from "./perf-guard.js";
import {planKey} from "./auto-context.js";

export const wireCopy = value => JSON.parse(JSON.stringify(value));
const canonical = value => canonicalJson(wireCopy(value ?? null));

export function baselineOf(doc) {
  return Object.freeze({revision:doc?.revision ?? 0, canonical:canonical(doc)});
}

export async function createCommitSnapshot(db, base) {
  const revision = base.revision + 1;
  if (!Number.isSafeInteger(revision) || revision < 1) throw Error("无效的保存版本");
  const snapshot = wireCopy({...db, revision});
  const json = canonicalJson(snapshot);
  return Object.freeze({snapshot, revision, canonical:json, hash:await fingerprint(json), base});
}

function failure(reason, message, doc) {
  return Object.assign(Error(message), {verifyReason:reason, storedRevision:doc?.revision ?? null});
}

function classify(doc, tx, preflight) {
  const {snapshot, base, revision} = tx;
  if (doc == null) return preflight && base.canonical === "null" ? "ready" : "missing";
  // load() may migrate the legacy owner or add a missing bookId. Only the
  // exact, unmodified source document may serve as that migration's base.
  if (preflight && canonical(doc) === base.canonical) {
    const isProjectedFork = Boolean(
      snapshot.forkedFrom?.mainChat &&
      snapshot.forkedFrom.parentBookId === doc.bookId &&
      (!doc.owner || snapshot.forkedFrom.parentOwner === doc.owner),
    );
    if (doc.bookId && doc.bookId !== snapshot.bookId && !isProjectedFork)
      throw failure("owner_mismatch","保存读回存档归属不一致，禁止自动隐藏",doc);
    return "ready";
  }
  if (doc.owner !== snapshot.owner || doc.bookId !== snapshot.bookId)
    throw failure("owner_mismatch","保存读回存档归属不一致，禁止自动隐藏",doc);
  if (!Number.isSafeInteger(doc.revision) || doc.revision < 0)
    throw failure("invalid_revision","服务端版本无效，停止提交",doc);
  const expected = preflight ? base.revision : revision;
  if (doc.revision > expected)
    throw failure("ahead_revision","服务端版本领先，已停止旧事务，请重新加载",doc);
  if (doc.revision < expected) {
    if (doc.revision === base.revision && canonical(doc) !== base.canonical)
      throw failure("content_mismatch","保存读回内容不一致，基线冲突",doc);
    return "behind_revision";
  }
  if (canonical(doc) !== (preflight ? base.canonical : tx.canonical))
    throw failure("content_mismatch","保存读回内容不一致，同版本冲突，禁止自动隐藏",doc);
  return preflight ? "ready" : "verified";
}

// One deadline covers all reads and waits in a phase, including stalled fetches.
async function readPhase(j, tx, guard, stats, preflight, inspect) {
  const budget = 6000, delays = [0,150,450,1000];
  const end = performance.now() + budget;
  const timeout = () => failure("read_timeout","服务端读回超时，未核验");
  const signal = AbortSignal.timeout(budget);
  let abort;
  const deadline = new Promise((_,reject)=>{
    abort = () => reject(timeout());
    signal.addEventListener("abort",abort,{once:true});
  });
  const phaseInspect = typeof inspect === "function"
    ? (preflight ? undefined : inspect)
    : (preflight ? inspect?.preflight : inspect?.postflight);
  try {
    for (const [index,delay] of delays.entries()) {
      if (delay) await Promise.race([new Promise(resolve=>setTimeout(resolve,delay)),deadline]);
      guard();
      if (performance.now() >= end) throw timeout();
      stats.readAttempts++;
      let response;
      const doc = await Promise.race([j.readServer(j.context(), {
        signal, inspect:phaseInspect ? data=>{response=data} : undefined
      }),deadline]).catch(error=>{
        if (signal.aborted) throw timeout();
        throw error;
      });
      guard();
      if (performance.now() >= end) throw timeout();
      const state = classify(doc, tx, preflight);
      if (state === "ready" || state === "verified") {
        if (phaseInspect) {
          await Promise.race([Promise.resolve(phaseInspect(response)), deadline]).catch(error=>{
            if (signal.aborted) throw timeout();
            throw error;
          });
          guard();
          if (performance.now() >= end) throw timeout();
        }
        return doc;
      }
      if (index === delays.length-1) throw failure(state,state === "missing"
        ? "保存读回为空，禁止自动隐藏"
        : `保存读回版本未更新（期望 v${preflight ? tx.base.revision : tx.revision}，读回 v${doc.revision}），禁止自动隐藏`,doc);
    }
  } finally {
    signal.removeEventListener("abort",abort);
  }
}

export function saveGuard(j, native) {
  const {epoch, owner, db, runToken} = j;
  const branch = activeBranchId(db), book = db.bookId;
  const messages = j.context().chat.map(m=>[m,m.swipe_id,m.mes]);
  return () => {
    native?.check();
    const c = j.context();
    if (epoch !== j.epoch || owner !== j.owner || j.identity(c) !== owner ||
        db !== j.db || db.bookId !== book || branch !== activeBranchId(db) ||
        runToken !== j.runToken || c.chat.length !== messages.length ||
        messages.some(([m,id,text],i)=>m !== c.chat[i] || m.swipe_id !== id || m.mes !== text))
      throw failure("scope_changed","保存期间存档切换、任务取消或来源已变化");
    j.assertWritable();
  };
}

export async function commitJournal(j, native, guard, inspect) {
  guard();
  const {db,epoch} = j;
  const stats = {readAttempts:0,saveCalls:0};
  j.saved = false;
  let tx;
  try {
    const liveBase = canonical(j.context().chatMetadata?.[KEY]);
    const large = new TextEncoder().encode(JSON.stringify(db)).byteLength > 500 * 1024;
    const candidate = large ? compactJournalForSave(db, {runtimeOnly:true}) : db;
    const trimmed = ["logs", "tasks"].filter(key => candidate[key] !== db[key] &&
      canonical(candidate[key]) !== canonical(db[key])).map(key => [key, canonical(db[key])]);
    tx = await createCommitSnapshot(candidate,j.verifiedBaseline ?? j.loadedBaseline);
    guard();
    j.pendingCommit = tx;
    await readPhase(j,tx,guard,stats,true,inspect);
    guard();
    j.verifiedBaseline = tx.base;
    const c = j.context();
    if (canonical(c.chatMetadata?.[KEY]) !== liveBase)
      throw failure("content_mismatch","写前检查期间宿主手账内容不一致，停止提交");
    const payload = wireCopy(tx.snapshot);
    // 1.19.1 exposes a live object. Native transactions pin its identity.
    if (native) c.chatMetadata[KEY] = payload;
    else if (c.updateChatMetadata) c.updateChatMetadata({[KEY]:payload});
    else (c.chatMetadata ??= {})[KEY] = payload;
    guard();
    const current = j.context();
    if (canonical(current.chatMetadata?.[KEY]) !== tx.canonical)
      throw failure("content_mismatch","宿主更新后内容不一致，停止提交");
    const save = current.saveChat ?? current.saveMetadata;
    if (typeof save !== "function") throw Error("当前酒馆环境缺少保存接口");
    stats.saveCalls++;
    await save.call(current);
    guard();
    const stored = await readPhase(j,tx,guard,stats,false,inspect);
    guard();
    if (await fingerprint(canonical(stored)) !== tx.hash)
      throw failure("content_mismatch","保存读回内容不一致，禁止自动隐藏",stored);
    guard();
    j.verifiedBaseline = baselineOf(stored);
    // Keep edits made during I/O dirty, including changes to running tasks.
    for (const [key, original] of trimmed) {
      if (canonical(db[key]) !== original) continue;
      if (key === "logs") db.logs = candidate.logs;
      else db.tasks.forEach((task,i) => {
        if (task && !Object.hasOwn(candidate.tasks[i], "raw")) delete task.raw;
      });
    }
    db.revision = tx.revision;
    if (native) native.revision = tx.revision;
    const localDirty = canonical(db) !== tx.canonical;
    // Logs never authorize hiding. All other changes invalidate the active plan.
    j.saved = !localDirty || canonical({...db,logs:tx.snapshot.logs}) === tx.canonical;
    if (j.saved) {
      confirmEvidence(db,stored);
      j.verifiedKey = planKey(j);
    }
    j.pendingCommit = null;
    return j.lastSave = {at:Date.now(),revision:tx.revision,verified:true,
      storedRevision:stored.revision,localDirty,...stats};
  } catch (error) {
    if (tx && error instanceof Error && Object.isExtensible(error))
      Object.defineProperty(error,"commitSnapshot",{value:tx.snapshot,configurable:true});
    if (epoch === j.epoch && db === j.db && (!native || native.current())) {
      j.saved = false;
      j.lastSave = {at:Date.now(),revision:tx?.revision,verified:false,
        reason:error.verifyReason ?? "save_error",storedRevision:error.storedRevision ?? null,
        error:error.message,...stats};
    }
    throw error;
  }
}
