import { planKey } from "./auto-context.js";
import { setMessageHiddenDom } from "./host-bridge.js";
import * as M from "./model.js";
import { bumpDerivedCacheEpoch } from "./derived-cache.js";

// The legacy source reader promotes an inactive swipe's flag to message.extra.
// Bind the source to the message and active Swipe before asynchronous hashing.
const visibilityVersions = new WeakMap();
const externalIds = new WeakMap();
export async function visibilitySources(c) {
  const chat = Array.isArray(c.chat) ? c.chat : [];
  const versions = [];
  const rows = await M.sources(chat.map(m=>{
    versions.push({message:m, swipe:m.swipe_id ?? 0});
    // sources() assigns ids to the message and its swipes. Keep those writes
    // off externally hidden floors, even when they have no prior journal id.
    if (m.is_system && !ownedNow(m)) {
      const extra = {...m.extra};
      if (!extra.storyJournalId && externalIds.has(m)) extra.storyJournalId = externalIds.get(m);
      const swipe_info = m.swipe_info?.map(info => {
        if (!info) return info;
        const copy = {...info.extra};
        delete copy.storyJournalHidden;
        return {...info, extra:copy};
      });
      return {...m, extra, swipe_info};
    }
    // Mask inactive ownership without editing the original swipe.
    if (!M.hiddenOwner(m) || ownedNow(m)) return m;
    const swipe_info = m.swipe_info.map(info=>{
      if (!info?.extra?.storyJournalHidden) return info;
      const extra = {...info.extra};
      delete extra.storyJournalHidden;
      return {...info,extra};
    });
    if (!c.readOnly) m.extra ??= {};
    return {...m,swipe_info};
  }),{readOnly:!!c.readOnly});
  for (const row of rows) {
    const version = versions[row.index];
    visibilityVersions.set(row, version);
    if (row.system && !row.owned) externalIds.set(version.message, row.id);
  }
  return rows;
}

function matchesVisibility(row, message) {
  const version = visibilityVersions.get(row);
  return !!message && version?.message === message &&
    version.swipe === (message.swipe_id ?? 0) &&
    row.id === message.extra?.storyJournalId &&
    row.raw === String(message.mes ?? "");
}

function currentExtras(m) {
  return [...new Set([m?.extra,m?.swipe_info?.[m.swipe_id ?? 0]?.extra].filter(Boolean))];
}
export function ownedNow(m) {
  return currentExtras(m).some(x=>x.storyJournalHidden === true);
}
export function markCurrent(m, hidden) {
  m.extra ??= {};
  for (const extra of currentExtras(m)) {
    if (hidden) extra.storyJournalHidden = true;
    else delete extra.storyJournalHidden;
  }
}

export async function applyVisibility({ canRestoreMeta }, sources, hidden, forceSave = false) {
  this.assertWritable();
  const c = this.context(), epoch = this.epoch, undo = [], changes = [];
  const db = this.db, owner = this.owner;
  const active = () => epoch === this.epoch && db === this.db &&
    owner === this.owner && this.identity() === owner;
  const sync = () => {
    const chat = this.context().chat;
    for (const {source,m} of changes) {
      const row = this.src[source.index];
      if (chat[source.index] !== m || !matchesVisibility(source,m) ||
          !matchesVisibility(row,m) || row.hash !== source.hash) continue;
      row.system = row.hidden = !!m.is_system;
      row.owned = row.system && ownedNow(m);
    }
  };
  const metaRef = c?.chatMetadata, metadata = metaRef?.[M.KEY], revision = this.db.revision;
  try {
    const chatBefore = Array.isArray(c.chat) ? c.chat : [];
    const floorSnapshots = await Promise.all(
      chatBefore.map(async (m, index) => Object.freeze({
        index,
        id: m?.extra?.storyJournalId ?? null,
        swipe: m?.swipe_id ?? 0,
        hash: await M.fingerprint(String(m?.mes ?? "")),
      })),
    );
    if (!active() || this.context().chat !== chatBefore || chatBefore.length !== floorSnapshots.length) {
      throw Object.assign(Error("可见性保存期间聊天已切换"), { verifyReason: "scope_changed" });
    }
    for (const source of sources) {
      const m = c.chat[source.index];
      if (m?.is_system && !ownedNow(m) && source.system && !source.owned) continue;
      if (this.src[source.index] !== source || !matchesVisibility(source,m))
        throw Error("可见性来源已变化");
      if (hidden ? m.is_system : !m.is_system || !ownedNow(m)) continue;
      changes.push({source,m});
      const extras = currentExtras(m).map(x=>[x,x.storyJournalHidden]);
      const original = m.is_system, hadExtra = !!m.extra;
      undo.push(()=>{
        const sameSwipe = visibilityVersions.get(source).swipe === (m.swipe_id ?? 0);
        // A replacement external hide must survive a failed save.
        if (sameSwipe && m.is_system && !ownedNow(m)) return;
        const restore = sameSwipe && m.is_system === hidden && ownedNow(m) === hidden;
        // Write visibility only inside the ownership interval, including rollback.
        if (restore && !original) m.is_system = original;
        for (const [x,value] of extras) {
          if (value === undefined) delete x.storyJournalHidden;
          else x.storyJournalHidden = value;
        }
        if (restore && original && ownedNow(m)) m.is_system = original;
        if (!hadExtra) delete m.extra;
        if (active() && this.context().chat[source.index] === m && sameSwipe)
          setMessageHiddenDom(source.index,!!m.is_system);
      });
      if (hidden) markCurrent(m,true);
      m.is_system = hidden;
      if (!hidden) markCurrent(m,false);
      setMessageHiddenDom(source.index,hidden);
    }
    if (undo.length || forceSave) {
      const targetMap = new Map(changes.map((entry) => [entry.source.index, entry]));
      const extractRemoteMessages = (data) => {
        if (!Array.isArray(data))
          throw Object.assign(Error("服务端读回楼层结构无效，可见性未核验"), { verifyReason: "floor_mismatch" });
        const first = data[0];
        const hasHeader = !!first && typeof first === "object" && (
          Object.hasOwn(first, "chat_metadata") ||
          (Object.hasOwn(first, "user_name") && Object.hasOwn(first, "character_name") && !Object.hasOwn(first, "mes"))
        );
        return hasHeader ? data.slice(1) : data;
      };
      const verifyFloors = async (data, phase) => {
        if (!active()) throw Object.assign(Error("可见性核验期间聊天已切换"), { verifyReason: "scope_changed" });
        const messages = extractRemoteMessages(data);
        const chat = this.context().chat;
        if (!Array.isArray(chat) || chat.length !== floorSnapshots.length || messages.length !== floorSnapshots.length)
          throw Object.assign(Error("服务端读回楼层数量与当前聊天不一致，可见性未核验"), { verifyReason: "floor_mismatch" });
        for (const snap of floorSnapshots) {
          const remote = messages[snap.index];
          if (!remote || typeof remote !== "object")
            throw Object.assign(Error("服务端读回缺少楼层数据，可见性未核验"), { verifyReason: "floor_mismatch" });
          const remoteSwipe = remote.swipe_id ?? 0;
          if (remoteSwipe !== snap.swipe)
            throw Object.assign(Error("服务端读回楼层 Swipe 与本地不一致，可见性未核验"), { verifyReason: "floor_mismatch" });
          const remoteHash = await M.fingerprint(String(remote.mes ?? ""));
          if (!active()) throw Object.assign(Error("可见性核验期间聊天已切换"), { verifyReason: "scope_changed" });
          if (remoteHash !== snap.hash)
            throw Object.assign(Error("服务端读回楼层正文与本地不一致，可见性未核验"), { verifyReason: "floor_mismatch" });
          const target = targetMap.get(snap.index);
          if (target) {
            const { source, m } = target;
            if (chat[source.index] !== m || !matchesVisibility(source, m))
              throw Object.assign(Error("可见性来源已变化"), { verifyReason: "scope_changed" });
            const expectedSwipe = visibilityVersions.get(source)?.swipe ?? (m.swipe_id ?? 0);
            if (remoteSwipe !== expectedSwipe)
              throw Object.assign(Error("服务端读回目标楼层归属或版本不匹配，可见性未核验"), { verifyReason: "floor_mismatch" });
            if (phase === "preflight") {
              if (remote.extra?.storyJournalId !== undefined && remote.extra.storyJournalId !== source.id)
                throw Object.assign(Error("服务端读回目标楼层归属不匹配，已中止保存"), { verifyReason: "floor_mismatch" });
            } else {
              if (remote.extra?.storyJournalId !== source.id)
                throw Object.assign(Error("服务端读回目标楼层归属或版本不匹配，可见性未核验"), { verifyReason: "floor_mismatch" });
              const remoteExtras = currentExtras(remote);
              const remoteOwned = hidden
                ? remote.extra?.storyJournalHidden === true && remoteExtras.every((x) => x.storyJournalHidden === true)
                : !ownedNow(remote);
              if (!!remote.is_system !== hidden || !remoteOwned) {
                throw Object.assign(Error("服务端读回楼层隐藏状态未落盘，可见性已回滚"), { verifyReason: "floor_mismatch" });
              }
            }
          } else if (remote.extra?.storyJournalId !== undefined && snap.id !== null && remote.extra.storyJournalId !== snap.id) {
            throw Object.assign(Error("服务端读回非目标楼层归属不一致，可见性未核验"), { verifyReason: "floor_mismatch" });
          }
        }
      };
      const inspect = changes.length
        ? {
            preflight: (data) => verifyFloors(data, "preflight"),
            postflight: (data) => verifyFloors(data, "postflight"),
          }
        : undefined;
      await this.save(null, inspect ? { inspect } : {});
      if (!this.saved || !active()) throw Error("可见性保存未核验");
      const chat = this.context().chat;
      if (changes.some(({source,m})=>chat[source.index] !== m ||
          !matchesVisibility(source,m) || !!m.is_system !== hidden || ownedNow(m) !== hidden))
        throw Error("可见性来源已变化");
      sync();
      bumpDerivedCacheEpoch(this.db, hidden ? "hide" : "restore");
    }
    return undo.length;
  } catch (e) {
    for (const revert of undo.reverse()) revert();
    if (active()) {
      sync();
      this.db.revision = revision;
      if (canRestoreMeta(this.context(), metaRef, metadata, e, this.pendingCommit)) {
        if (metadata === undefined) delete metaRef[M.KEY];
        else metaRef[M.KEY] = metadata;
      }
      this.saved = false;
    }
    throw e;
  }
}

export async function restoreAllHidden() {
  return this.restoreOwned(null);
}

export async function restoreGaps(ids) {
  return this.restoreOwned(new Set(ids),true);
}

export async function restoreSource(id) {
  return this.restoreOwned(new Set([id]));
}

export async function restoreOwned(ids, gapsOnly = false) {
  this.assertWritable();
  if (this.busy) throw Error("任务正在运行");
  const { epoch } = this;
  await this.refresh();
  if (epoch !== this.epoch) throw Error("可见性操作期间聊天已切换");
  const db = this.db, before = M.clone(db.settings);
  if (gapsOnly && this.registration?.key !== planKey(this)) await this.inject();
  if (epoch !== this.epoch || db !== this.db) throw Error("恢复期间聊天已切换");
  const covered = gapsOnly && this.registration?.key === planKey(this) &&
    this.registration.plan.registered ? this.registration.plan.coveredSourceIds : [];
  const targets = this.src.filter(x=>x.system && x.owned &&
    (!ids || ids.has(x.id)) && !covered.includes(x.id));
  if (ids && !targets.length) return 0;
  if (!ids) db.settings.autoHide = false;
  else db.settings.hideExempt = [...new Set([...(before.hideExempt ?? []),...targets.map(x=>x.id)])];
  try {
    return await this.applyVisibility(targets,false,true);
  } catch (e) {
    db.settings = before;
    throw e;
  }
}

export async function hide() {
  this.assertWritable();
  if (this.isPluginDisabled() || !this.saved || !this.db.settings.autoHide) return;
  const { epoch } = this;
  await this.refresh();
  if (epoch !== this.epoch) throw Error("可见性操作期间聊天已切换");
  if (this.verifiedKey !== planKey(this)) return;
  if (this.registration?.key !== this.verifiedKey) await this.inject();
  if (epoch !== this.epoch) throw Error("隐藏期间聊天已切换");
  const registration = this.registration;
  const chat = this.context().chat;
  if (chat.length !== this.src.length || this.src.some(x=>String(chat[x.index]?.mes ?? "") !== x.raw)) return;
  if (!registration?.plan.registered || registration.key !== planKey(this) ||
      this.verifiedKey !== registration.key || !this.saved) return;
  const ids = new Set(registration.plan.coveredSourceIds);
  const exempt = new Set(this.db.settings.hideExempt);
  const targets = this.src.filter(x=>ids.has(x.id) && !x.isTrueSystem &&
    !x.manualSummary && !exempt.has(x.id));
  const changed = await this.applyVisibility(targets,true);
  if (changed && this.registration === registration) {
    registration.key = this.verifiedKey;
    registration.plan.scope.revision = this.db.revision;
  }
  return changed;
}
