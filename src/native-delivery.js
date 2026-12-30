import { clearPrompts, enqueuePromptWrite, writePrompts } from "./handoff.js";
import { journalPresence } from "./group-presence.js";
import { beginNative, readWorld, removeNote, mirrorNote, defaultWorldEditorHooks } from "./mirrors.js";
import { resolveChatId } from "./host-bridge.js";
import { clone, fingerprint, KEY, exportBook } from "./model.js";
// The complete graph stays in chat metadata; native locations contain a saved,
// budgeted projection and (for world books) a non-prompt recovery snapshot.
export async function deliver(
  j,
  plan,
  tx = beginNative(j),
  hostHooks = defaultWorldEditorHooks(j),
  worldSync = hostHooks?.worldSync ?? j.tabCoord?.worldSync,
) {
  tx.check();
  if (tx.disabled || j.isPluginDisabled?.() || j.db.settings.pluginDisabled || j.db.settings.summaryMode === "disabled") {
    plan.registered = false;
    return enqueuePromptWrite(j, () => clearPrompts(j.context()));
  }
  j.assertWritable?.();
  if (plan.scope && ["epoch","owner","bookId","branchId","revision"].some(key =>
    plan.scope[key] !== undefined && plan.scope[key] !== (key === "branchId" ? tx.branch : tx[key])))
    throw Error("原生投递计划已过期");
  const matchesSpeaker = () => {
    if (plan.scope?.activeSpeaker === undefined) return true;
    const presence = journalPresence(j);
    return ["activeSpeaker", "isGroupChat", "groupId"].every(k =>
      plan.scope[k] === undefined || plan.scope[k] === presence[k]);
  };
  if (!matchesSpeaker()) {
    if (plan.cacheSplit?.enabled) await enqueuePromptWrite(j, () => clearPrompts(j.context()));
    throw Error("原生投递计划已过期");
  }
  const s = j.db.settings,
    c = j.context(),
    mode = s.deliveryMode ?? "independent";
  if (mode !== "note" && j.db.noteMirrorHash) await removeNote(j,tx);
  tx.check();
  if (plan.scope && plan.scope.epoch !== j.epoch) return;
  const enabled = s.inject && mode === "independent" && s.injectMode !== "macro";
  const split = s.cacheSplitMode === true, injectMode = s.injectMode;
  const current = () => {
    tx.check();
    if (split !== (s.cacheSplitMode === true) || s.injectMode !== injectMode ||
        j.isPluginDisabled?.() || s.pluginDisabled || s.summaryMode === "disabled" ||
        !matchesSpeaker())
      throw Error("原生投递计划已过期");
    return true;
  };
  plan.registered = false;
  const registered = await enqueuePromptWrite(j, () => writePrompts(j, c, plan, s, enabled, split, current));
  current();
  plan.registered = registered && !!plan.text && !!enabled;
  if (plan.scope && plan.scope.epoch !== j.epoch) return;
  if (mode === "note" && s.inject) await mirrorNote(j, plan, tx);
  tx.check();
  if (mode === "note" && !s.inject && j.db.noteMirrorHash) await removeNote(j,tx);
  tx.check();
  j.worldProjection = null;
  j.projectionScope = null;
  if (mode !== "world" || !s.inject) return;
  const defaultHooks = defaultWorldEditorHooks(j);
  if (hostHooks === defaultHooks) hostHooks?.cancelDeferred?.(s.worldName);
  const read = () => readWorld(j, s.worldName, tx);
  const book = worldSync
    ? (await tx.wait(worldSync.loadFreshBaselineForWrite(s.worldName, read, read))).book
    : await read();
  tx.check();
  const focused = () => Boolean(hostHooks?.isEditorFocusedOnWorld?.(s.worldName));
  const deferDeliver = (entryRef) => {
    if (hostHooks?.deferDelta) {
      if (hostHooks === defaultHooks) {
        const retry = () => deliver(j, plan, tx, hostHooks, worldSync);
        hostHooks.deferDelta(s.worldName, new Map([["deliver", retry]]));
      } else {
        hostHooks.deferDelta(
          s.worldName,
          new Map([["deliver", { worldName: s.worldName, uid: entryRef?.uid, content: plan.text }]]),
        );
      }
    }
    const queue = hostHooks?.deferQueue;
    if (typeof queue === "function") queue(s.worldName);
    else if (queue?.add) queue.add(s.worldName);
    else queue?.push?.(s.worldName);
    return { changed: false, status: "deferred_editor_focused", world: s.worldName };
  };
  const baseline = await tx.wait(fingerprint(JSON.stringify(book))),
    data = clone(book),
    epoch = j.epoch;
  tx.check();
  const matches = Object.values(data.entries).filter(
    (e) => e.storyJournalBook === j.db.bookId && e.storyJournalMemory === true,
  );
  let [entry] = matches;
  if (matches.length > 1 || (entry && data.entries[entry.uid] !== entry)) throw Error("世界书专属条目归属冲突");
  if (
    entry &&
    (!j.db.deliveryWorldHash ||
      (await tx.wait(fingerprint(entry.content))) !== j.db.deliveryWorldHash)
  )
    throw Error("世界书专属记忆被人工修改或版本未知，未覆盖；请先核对并导出");
  tx.check();
  if (!entry) {
    const uid =
      Math.max(
        -1,
        ...Object.keys(data.entries).map(Number).filter(Number.isFinite),
      ) + 1;
    entry = {
      uid,
      key: [],
      keysecondary: [],
      comment: "今日说法 · " + (resolveChatId(c) ?? ""),
      content: "",
      constant: true,
      selective: false,
      order: 100,
      position: 4,
      depth: 1,
      role: 0,
      disable: true,
      excludeRecursion: true,
      preventRecursion: true,
      useProbability: false,
      probability: 100,
      storyJournalMemory: true,
      storyJournalBook: j.db.bookId,
    };
    if (!Number.isSafeInteger(uid) || Object.hasOwn(data.entries,uid)) throw Error("世界书编号冲突");
    data.entries[uid] = entry;
  }
  const snapshot = exportBook(j.db);
  const changed =
    entry.content !== plan.text ||
    JSON.stringify(entry.storyJournalData) !== JSON.stringify(snapshot);
  entry.content = plan.text;
  entry.storyJournalData = snapshot;
  if (changed) {
    if (focused()) return deferDeliver(entry);
    const latest = await readWorld(j,s.worldName,tx);
    tx.check();
    if (await tx.wait(fingerprint(JSON.stringify(latest))) !== baseline)
      throw Error("世界书读取期间发生修改，取消本次同步");
    tx.check();
    if (focused()) return deferDeliver(entry);
    if (worldSync?.isWorldStale?.(s.worldName))
      throw Error("其他页签已更新世界书，取消本次同步");
    if (j.nativeWorldWrite) throw Error("世界书保存尚未完成，请稍后重试");
    const pending = {bookId:tx.bookId, owner:tx.owner, epoch, status:"待核验"};
    j.nativeWorldWrite = pending;
    const oldWorldHash = tx.worldHash;
    let mutatedWorldHash = false;
    try {
      await j.context().saveWorldInfo(s.worldName, data, true);
      tx.check();
      const stored = await readWorld(j,s.worldName,tx);
      tx.check();
      if (JSON.stringify(stored.entries?.[entry.uid]) !== JSON.stringify(entry))
        throw Error("世界书保存读回不一致");
      const host = j.context();
      const cacheViews = [];
      const cached = host.worldInfoCache?.get?.(s.worldName) ?? host.worldInfoCache?.[s.worldName];
      if (cached !== undefined) cacheViews.push(cached);
      if (typeof host.loadWorldInfo === "function") {
        cacheViews.push(await tx.wait(host.loadWorldInfo(s.worldName)));
        tx.check();
      }
      for (const view of cacheViews) {
        const vEntry = view?.entries?.[entry.uid];
        if (!vEntry || JSON.stringify(vEntry) !== JSON.stringify(entry))
          throw Error("世界书缓存读回不一致");
      }
      try { worldSync?.broadcastDelta?.(s.worldName); } catch { /* Channel unavailable after save. */ }
      const hash = await tx.wait(fingerprint(plan.text));
      tx.check();
      tx.db.deliveryWorldHash = tx.worldHash = hash;
      mutatedWorldHash = true;
      await j.save(tx);
      tx.check();
    } catch (error) {
      if (mutatedWorldHash)
        tx.rollback?.({ worldHash: oldWorldHash, hasWorldHash: true, journal: true });
      j.pendingWorldChecks ??= new Map();
      j.pendingWorldChecks.set(tx.bookId,pending);
      throw Object.assign(Error("世界书保存已发出，结果待核验：" + error.message),{nativeStale:!tx.current(),cause:error});
    } finally {
      if (j.nativeWorldWrite === pending) j.nativeWorldWrite = null;
    }
    if (hostHooks?.isEditorShowingWorld?.(s.worldName) && !focused() && hostHooks.reloadEditor) {
      await tx.wait(Promise.resolve(hostHooks.reloadEditor(s.worldName)));
      tx.check();
    }
  }
  tx.check();
  const projection = { ...clone(entry), disable: false, world: s.worldName };
  j.worldProjection = projection;
  j.projectionScope = Object.freeze({
    tx,
    entry: projection,
    revision: tx.db.revision,
    content: projection.content,
    world: s.worldName,
    uid: projection.uid,
    bookId: tx.bookId,
  });
}
export function filterWorldEntries(j, collections) {
  if (!collections || typeof collections !== "object") return;
  const disabled =
    j.isPluginDisabled?.() ||
    j.db?.settings?.pluginDisabled ||
    j.db?.settings?.summaryMode === "disabled";
  const selected =
    !disabled &&
    j.db?.settings.deliveryMode === "world" &&
    j.db.settings.inject &&
    !j.busy &&
    !j.suppressNative;
  for (const lore of Object.values(collections))
    if (Array.isArray(lore)) {
      for (let i = lore.length - 1; i >= 0; i--)
        if (lore[i]?.storyJournalMemory === true) lore.splice(i, 1);
    }
  // Runtime entries use the native scanner and its configured depth/budget.
  // Other chats' saved entries are filtered from request copies only.
  const scope = j.projectionScope, entry = j.worldProjection;
  const valid = entry?.storyJournalMemory === true && entry.storyJournalBook === j.db?.bookId &&
    (scope
      ? entry.disable === false &&
        scope.entry === entry &&
        scope.content === entry.content &&
        scope.world === entry.world &&
        scope.world === j.db?.settings?.worldName &&
        scope.uid === entry.uid &&
        scope.bookId === j.db?.bookId &&
        scope.tx?.current?.() &&
        scope.revision === j.db.revision &&
        scope.tx.worldHash === j.db.deliveryWorldHash
      : !j.context && j.epoch == null && !j.owner);
  if (selected && valid && Array.isArray(collections.chatLore))
    collections.chatLore.push(clone(j.worldProjection));
}
