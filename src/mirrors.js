import { createWorldEditorHostHooks } from "./st-worldbook-host.js";
import { fetchServerWorldInfo } from "./cross-tab-world-sync.js";
import { activeBranchId, fingerprint, clone, exportBook, KEY } from "./model.js";
import { validateBook } from "./book-codec.js";
import { setFloatingPromptDom, canonicalJson } from "./host-bridge.js";
import { blockedArchive, filterConsolidatedForSpeaker, visibleFloor } from "./epistemic-partition.js";
import { buildCompactHandoff } from "./handoff-format.js";
import { canSpeakerKnow } from "./epistemic.js";
import { hasSecrets, evaluateSecretAccess, isItemBlockedBySecrets } from "./secrets.js";
import { planWorldInfoDelta, hashProjContent } from "./world-delta.js";
export { planWorldInfoDelta, hashProjContent };

export function filterForMirror(db, opts = {}) {
  return evaluateSecretAccess(db, { ...opts, channel: "mirror" });
}

// One generation per journal. Never rebind a pending operation to the live chat.
export function invalidateNative(j) {
  j.nativeGeneration = (j.nativeGeneration ?? 0) + 1;
  j.worldProjection = null;
  j.projectionScope = null;
}

function queryNoteInput() {
  return globalThis.document?.querySelector?.("#extension_floating_prompt") ?? null;
}

export function nativeScope(j) {
  const {db, epoch, owner, runToken, nativeGeneration} = j;
  const c = j.context(), metadata = c?.chatMetadata, chat = c?.chat, identity = j.identity?.();
  const {bookId, settings} = db, branch = activeBranchId(db);
  const disabled = j.isPluginDisabled?.();
  const speaker = settings.activeSpeaker ?? c?.name2 ?? null;
  const compact = settings.compactHandoff === true;
  const group = c?.groupId, settingGroup = settings.groupId;
  const mode = settings.deliveryMode, inject = settings.inject, world = settings.worldName;
  const messages = (chat ?? []).map(m => [m, m.swipe_id, m.mes]);
  const noteInput = queryNoteInput();
  const hadJournalRef = !!(metadata && typeof metadata === "object" && Object.hasOwn(metadata, KEY));
  const tx = {
    db, c, metadata, owner, bookId, branch, epoch, disabled, nativeGeneration,
    note: metadata?.note_prompt, hash: db.noteMirrorHash, sources: db.noteMirrorSources,
    worldHash: db.deliveryWorldHash, worldMirrorHash: db.worldMirrorHash,
    worldMirrorName: db.worldMirrorName, revision: db.revision,
    journalRef: metadata?.[KEY], hadJournalRef, commitToken: null, commitRef: null,
    journalRefValid() {
      const live = metadata?.[KEY];
      if (tx.commitRef && tx.commitToken) {
        if (live === tx.commitRef) {
          if (tx.revision === tx.commitToken.revision) {
            tx.journalRef = tx.commitRef;
            tx.hadJournalRef = true;
            tx.commitRef = null;
            tx.commitToken = null;
          }
          return true;
        }
        return false;
      }
      if (live === tx.journalRef) return true;
      if (j.pendingCommit && j.pendingCommit !== tx.commitToken &&
          live && live !== tx.journalRef &&
          live.bookId === tx.bookId && live.owner === tx.owner &&
          live.revision === j.pendingCommit.revision &&
          canonicalJson(live) === j.pendingCommit.canonical) {
        tx.commitToken = j.pendingCommit;
        tx.commitRef = live;
        return true;
      }
      return false;
    },
    current() {
      const now = j.context();
      return !!now && db === j.db && epoch === j.epoch && owner === j.owner && db.owner === owner &&
        tx.revision === db.revision && !!now.readOnly === !!c?.readOnly &&
        identity === j.identity?.() && identity === owner && bookId === db.bookId &&
        branch === activeBranchId(db) && now.chatMetadata === metadata && now.chat === chat &&
        db.settings === settings && tx.journalRefValid() && queryNoteInput() === noteInput &&
        runToken === j.runToken && nativeGeneration === j.nativeGeneration &&
        disabled === j.isPluginDisabled?.() && mode === db.settings.deliveryMode &&
        speaker === (settings.activeSpeaker ?? now.name2 ?? null) &&
        compact === (settings.compactHandoff === true) &&
        group === now.groupId && settingGroup === settings.groupId &&
        inject === db.settings.inject && world === db.settings.worldName &&
        messages.length === (now.chat?.length ?? 0) &&
        messages.every(([m,id,text],i)=>now.chat[i] === m && id === m.swipe_id && text === m.mes);
    },
    check() {
      if (!tx.current()) throw Object.assign(Error("原生投递已过期，已发出的保存待核验"), {nativeStale:true});
      if (metadata?.note_prompt !== tx.note || db.noteMirrorHash !== tx.hash ||
          db.noteMirrorSources !== tx.sources || db.deliveryWorldHash !== tx.worldHash ||
          db.worldMirrorHash !== tx.worldMirrorHash || db.worldMirrorName !== tx.worldMirrorName)
        throw Error("原生注释或镜像已被人工修改，停止提交");
    },
    rollback({ note, worldHash, hasWorldHash = false, worldMirror, journal = false } = {}) {
      const now = j.context();
      const sameDb = db === j.db && epoch === j.epoch && owner === j.owner &&
        db.owner === owner && bookId === db.bookId && tx.revision === db.revision &&
        nativeGeneration === j.nativeGeneration;
      const sameMeta = sameDb && !!metadata && typeof metadata === "object" && now?.chatMetadata === metadata;
      if (note) {
        if (sameMeta && metadata.note_prompt === tx.note) {
          if (note.hadNote) metadata.note_prompt = note.note;
          else delete metadata.note_prompt;
          tx.note = note.note;
        }
        if (sameDb && db.noteMirrorHash === tx.hash && db.noteMirrorSources === tx.sources) {
          if (note.hash === undefined) delete db.noteMirrorHash;
          else db.noteMirrorHash = note.hash;
          if (note.sources === undefined) delete db.noteMirrorSources;
          else db.noteMirrorSources = note.sources;
          tx.hash = note.hash;
          tx.sources = note.sources;
        }
      }
      if (hasWorldHash && sameDb && db.deliveryWorldHash === tx.worldHash) {
        if (worldHash === undefined) delete db.deliveryWorldHash;
        else db.deliveryWorldHash = worldHash;
        tx.worldHash = worldHash;
      }
      if (worldMirror && sameDb &&
          db.worldMirrorHash === tx.worldMirrorHash &&
          db.worldMirrorName === tx.worldMirrorName) {
        if (worldMirror.hash === undefined) delete db.worldMirrorHash;
        else db.worldMirrorHash = worldMirror.hash;
        if (worldMirror.name === undefined) delete db.worldMirrorName;
        else db.worldMirrorName = worldMirror.name;
        tx.worldMirrorHash = worldMirror.hash;
        tx.worldMirrorName = worldMirror.name;
      }
      if (journal && sameMeta && tx.commitRef && metadata[KEY] === tx.commitRef) {
        if (tx.hadJournalRef) metadata[KEY] = tx.journalRef;
        else delete metadata[KEY];
        tx.commitRef = null;
        tx.commitToken = null;
      }
    },
    async wait(promise) {
      try { return await promise; } finally { tx.check(); }
    },
  };
  tx.check();
  return tx;
}

export function beginNative(j) {
  invalidateNative(j);
  return nativeScope(j);
}

// Host adapter: module refresh when available, with the native input event as
// the fallback. No DOM or native module is required in backend-only tests.
export async function refreshAuthorsNote(j, urls = [], load = null, tx = nativeScope(j)) {
  let moduleSynced = false;
  for (const url of urls) {
    try {
      const native = typeof url === "function"
        ? await url()
        : typeof load === "function"
          ? await load(url)
          : null;
      if (!native) continue;
      tx.check();
      if (typeof native.setFloatingPrompt !== "function") continue;
      await native.setFloatingPrompt();
      tx.check();
      moduleSynced = true;
      break;
    } catch { tx.check(); }
  }
  tx.check();
  const input = globalThis.document?.querySelector?.("#extension_floating_prompt");
  let inputSynced = false;
  if (input) {
    input.value = String(tx.metadata?.note_prompt ?? "");
    const NativeEvent = input.ownerDocument?.defaultView?.Event ?? globalThis.Event;
    if (typeof input.dispatchEvent === "function" && typeof NativeEvent === "function") {
      input.dispatchEvent(new NativeEvent("input", { bubbles: true }));
      inputSynced = true;
    }
  }
  tx.check();
  return { moduleSynced, inputSynced, synced: moduleSynced || inputSynced };
}
export async function readWorld(j, name, tx = nativeScope(j)) {
  tx.check();
  j.assert();
  if (!name.trim()) throw Error("请选择目标 User 世界书");
  const c = j.context(),
    epoch = j.epoch;
  const book = await fetchServerWorldInfo(name, c, () => tx.check());
  tx.check();
  j.assert();
  if (epoch !== j.epoch) throw Error("读取期间聊天切换");
  if (!book?.entries || typeof book.entries !== "object")
    throw Error("世界书格式无效");
  return book;
}
export async function mirrorWorld(j, name) {
  j.assertWritable?.();
  const tx = nativeScope(j);
  const book = await tx.wait(readWorld(j, name, tx)),
    baseline = await tx.wait(fingerprint(JSON.stringify(book))),
    data = clone(book),
    owner = j.owner,
    epoch = j.epoch;
  tx.check();
  const matches = Object.values(data.entries).filter(
    (e) => e.storyJournalOwner === owner,
  );
  let [entry] = matches;
  if (matches.length > 1 || (entry && (data.entries[entry.uid] !== entry || entry.storyJournalMemory)))
    throw Error("世界书备份归属冲突");
  if (
    entry &&
    (!j.db.worldMirrorHash ||
      (await tx.wait(fingerprint(entry.content))) !== j.db.worldMirrorHash)
  )
    throw Error("专属条目版本不明或已被手动修改，未覆盖");
  tx.check();
  const content = JSON.stringify(exportBook(j.db));
  if (!entry) {
    const id =
      Math.max(
        -1,
        ...Object.keys(data.entries).map(Number).filter(Number.isFinite),
      ) + 1;
    entry = {
      uid: id,
      key: [],
      keysecondary: [],
      comment: "今日说法 · 专属备份",
      content: "",
      constant: false,
      selective: false,
      order: 100,
      position: 0,
      disable: true,
      storyJournalOwner: owner,
    };
    if (!Number.isSafeInteger(id) || Object.hasOwn(data.entries,id)) throw Error("世界书编号冲突");
    data.entries[id] = entry;
  }
  entry.content = content;
  if (
    (await tx.wait(fingerprint(JSON.stringify(await readWorld(j, name, tx))))) !== baseline
  )
    throw Error("世界书在同步期间被修改，未覆盖");
  if (epoch !== j.epoch) throw Error("聊天已切换");
  tx.check();
  if (j.nativeWorldWrite) throw Error("世界书保存尚未完成，请稍后重试");
  const pending = {bookId:tx.bookId, owner:tx.owner, epoch, status:"待核验"};
  j.nativeWorldWrite = pending;
  try {
    await tx.wait(j.context().saveWorldInfo(name, data, true));
  } catch (error) {
    j.pendingWorldChecks ??= new Map();
    j.pendingWorldChecks.set(tx.bookId,pending);
    throw Object.assign(Error("世界书备份已发出，结果待核验：" + error.message), {nativeStale:!tx.current(), cause:error});
  } finally {
    if (j.nativeWorldWrite === pending) j.nativeWorldWrite = null;
  }
  tx.check();
  const stored = await readWorld(j, name, tx);
  tx.check();
  if (stored.entries?.[entry.uid]?.content !== content)
    throw Error("世界书落盘核验失败");
  const hash = await tx.wait(fingerprint(content));
  tx.check();
  const oldMirror = { hash: tx.worldMirrorHash, name: tx.worldMirrorName };
  tx.db.worldMirrorHash = tx.worldMirrorHash = hash;
  tx.db.worldMirrorName = tx.worldMirrorName = name;
  try {
    await j.save(tx);
    tx.check();
  } catch (error) {
    tx.rollback({ worldMirror: oldMirror, journal: true });
    throw error;
  }
  return "已保存到禁用的专属条目；不改变其他世界书条目或注入状态";
}
export async function worldBackup(j, name) {
  const book = await readWorld(j, name);
  const entries = Object.values(book.entries).filter(
    (e) => e.storyJournalOwner || e.storyJournalData,
  );
  return entries.map((e) => ({
    name: e.comment,
    pack: validateBook(
      e.storyJournalData
        ? e.storyJournalData.format
          ? e.storyJournalData
          : exportBook(e.storyJournalData)
        : JSON.parse(e.content),
    ),
  }));
}
const begin = "<!-- story-journal:start -->",
  end = "<!-- story-journal:end -->";
async function noteParts(tx, allowLegacyShell) {
  tx.check();
  const note = String(tx.note ?? "");
  const start = note.indexOf(begin), finish = note.indexOf(end);
  if (start < 0 && finish < 0) {
    if (tx.hash) throw Error("作者注释专属区域已被人工修改或移除，请核对");
    return {region:null, before:note, after:""};
  }
  if ((tx.sources?.bookId && tx.sources.bookId !== tx.bookId) ||
      (tx.sources?.owner && tx.sources.owner !== tx.owner))
    throw Error("作者注释镜像归属冲突，请核对");
  if (start < 0 || finish < start || start !== note.lastIndexOf(begin) ||
      finish !== note.lastIndexOf(end)) throw Error("作者注释专属区域不完整或重复，请核对");
  const region = note.slice(start, finish + end.length);
  const legacy = allowLegacyShell && !tx.hash && !region.slice(begin.length,-end.length).trim();
  if (!legacy && (!tx.hash || await tx.wait(fingerprint(region)) !== tx.hash))
    throw Error("作者注释专属区域已人工修改或归属不明，未覆盖");
  tx.check();
  return {region, before:note.slice(0,start), after:note.slice(finish + end.length)};
}

async function writeNote(j, tx, projection, cleanup) {
  j.assertWritable?.();
  const {db, metadata} = tx;
  if (!metadata || typeof metadata !== "object")
    throw Error("缺少宿主聊天元数据，无法写入作者注释");
  const preview = j.preview;
  const parts = await noteParts(tx, !cleanup);
  tx.check();
  let text = String(projection?.text ?? "").trim();
  if (text && hasSecrets(db)) {
    const groupId = tx.c?.groupId ?? db.settings?.groupId ?? null;
    const isGroup = groupId === 0 || (groupId != null && groupId !== "") || Boolean(db.isGroupChat || db.settings?.isGroupChat);
    const secMirror = filterForMirror(db, {
      viewerEntityId: db.settings?.activeSpeaker ?? tx.c?.name2 ?? null,
      branchId: tx.branch,
      isGroupChat: isGroup,
      groupId,
    });
    if (secMirror.filteredCount > 0) {
      const restrictedNeedles = [];
      for (const secret of Object.values(db.secrets?.items ?? {})) {
        if (!secret) continue;
        for (const fact of secret.facts ?? []) {
          if (fact?.restricted !== false && fact?.text) {
            const needle = String(fact.text).trim();
            if (needle) restrictedNeedles.push(needle);
          }
        }
      }
      if (restrictedNeedles.length > 0) {
        text = text
          .split(/\r?\n/)
          .filter((line) => !restrictedNeedles.some((needle) => line.includes(needle)))
          .join("\n")
          .trim();
      }
    }
  }
  if (!text && !parts.region) return;
  if (text && tx.disabled) throw Error("插件已停用");
  if (text.includes(begin) || text.includes(end)) throw Error("摘要包含作者注释区域标记");
  const region = text ? begin + "\n" + text + "\n" + end : "";
  const compact = db.settings.compactHandoff === true;
  if (parts.region !== region || (text && compact !== (tx.sources?.compactHandoff === true))) {
    const hash = text ? await tx.wait(fingerprint(region)) : undefined;
    tx.check();
    const old = {
      note: tx.note,
      hadNote: Object.hasOwn(metadata, "note_prompt"),
      hash: tx.hash,
      sources: tx.sources,
    };
    metadata.note_prompt = tx.note = parts.before + region + parts.after;
    if (text) {
      db.noteMirrorHash = tx.hash = hash;
      db.noteMirrorSources = tx.sources = {
        bookId:tx.bookId, owner:tx.owner, branch:tx.branch,
        records: db.records.filter(r=>r.valid).map(({id,revision,hash})=>({id,revision,hash})),
        compactHandoff: compact,
        chosen: clone(projection?.chosen ?? []),
      };
    } else {
      delete db.noteMirrorHash;
      delete db.noteMirrorSources;
      tx.hash = tx.sources = undefined;
    }
    try {
      await j.save(tx);
      tx.check();
    } catch (error) {
      tx.rollback({ note: old, journal: true });
      throw error;
    }
  }
  tx.check();
  setFloatingPromptDom(tx.note);
  tx.check();
  const sync = await j.refreshAuthorsNote?.(tx);
  tx.check();
  if (sync?.synced === false && globalThis.document && cleanup)
    throw Error("作者注释已保存，宿主刷新未确认，请核验");
  if (preview && preview === j.preview) preview.authorsNote = sync ?? {synced:false};
}

export async function mirrorNote(j, plan = null, tx = beginNative(j)) {
  j.assert();
  if (tx.db.settings.deliveryMode !== "note") {
    if (tx.db.settings.inject) throw Error("请先关闭默认和宏注入，再同步作者注释，避免重复发送");
    await j.inject(tx);
    tx.check();
  }
  return writeNote(j,tx,plan ?? j.preview,false);
}

export async function removeNote(j, tx = beginNative(j)) {
  j.assert();
  return writeNote(j,tx,null,true);
}
// The plan is the allow-list, including selected month/year archives. Never
// append an unselected archive or replace rendered errata with raw text.
export function buildWorldProjectionItems(db, plan) {
  const speaker = db.settings?.activeSpeaker ?? plan?.scope?.activeSpeaker ?? plan?.activeSpeaker;
  if (plan?.scope?.activeSpeaker && plan.scope.activeSpeaker !== speaker) return [];
  const records = new Map((db.records ?? []).map(r => [r.id, r]));
  const archives = new Set(db.archives ?? []);
  const groupId = plan?.scope?.groupId ?? db.groupId ?? db.settings?.groupId;
  const isGroup = !!(db.isGroupChat || db.isGroup || db.failClosedOnMissingSpeaker || plan?.scope?.isGroupChat || plan?.scope?.isGroup || (groupId != null && groupId !== ""));
  const entries = new Map(records);
  for (const list of [db.archives, db.events, db.anniversaries])
    for (const entry of list ?? []) entries.set(entry.id, entry);
  const secMirror = hasSecrets(db)
    ? filterForMirror(db, {
        viewerEntityId: speaker,
        atFloor: Infinity,
        branchId: activeBranchId(db),
        isGroupChat: isGroup,
        groupId: groupId ?? null,
      })
    : null;
  const items = new Map();
  for (const seg of plan?.segments ?? []) {
    const entry = entries.get(seg.id) ?? seg;
    if (blockedArchive(entry)) continue;
    if (secMirror && (isItemBlockedBySecrets(entry, db, secMirror) || isItemBlockedBySecrets(seg, db, secMirror))) continue;
    if (archives.has(entry) && (isGroup || entry.scopeKind || speaker) &&
        !filterConsolidatedForSpeaker([entry], { speaker, isGroup: isGroup || !!entry.scopeKind, recordsById: records }).length) continue;
    if (isGroup && records.has(seg.id) && !visibleFloor(entry, speaker)) continue;
    if (!seg.id || entry.valid === false || entry.retired || entry.displayOnly ||
        (entry.branchId && entry.branchId !== activeBranchId(db)) ||
        !canSpeakerKnow(entry, speaker) || !canSpeakerKnow(seg, speaker)) continue;
    if (speaker && entry.sources?.some(source =>
      !canSpeakerKnow(records.get(source?.id ?? source), speaker))) continue;
    const body = String(seg.line ?? seg.text ?? seg.content ?? "").trim();
    if (!body) continue;
    const projKey = "item:" + Array.from(String(seg.id), c => c.codePointAt(0).toString(16)).join("-");
    // Preserve the authorized rendered line (including errata), never raw summary text.
    const content = db.settings?.compactHandoff === true
      ? buildCompactHandoff({
          journal: [{ ...entry, summary: body, date: seg.date }],
          isGroupChat: isGroup,
          ...(speaker != null ? { activeSpeakerId: speaker } : {}),
        })
      : [seg.date, body].filter(Boolean).join(" ");
    if (!content) continue;
    const item = { projKey, content, keys: [...(seg.keys ?? [])], constant: true, label: entry.period ?? "" };
    items.set(projKey, { ...item, tag: "[SJ:PROJ:" + projKey + "#" + hashProjContent(item) + "]" });
  }
  return [...items.values()];
}

// A projection is a complete desired snapshot. Only the latest one may retry.
const editorHooks = new WeakMap();
function defaultEditor(j) {
  if (editorHooks.has(j)) return editorHooks.get(j);
  const doc = globalThis.document;
  const hooks = createWorldEditorHostHooks({
    doc, getContext: () => j.context(),
    loadWorldModule: () => import(new URL("../../../../world-info.js", import.meta.url).href),
    onFlushDeferred(name, queue) {
      const retry = queue.get("deliver") ?? queue.get("projection");
      retry?.().catch(error => {
        if (!error.nativeStale) console.warn("今日说法：世界书延迟同步未完成，请重新核验");
      });
    },
  });
  editorHooks.set(j, hooks);
  return hooks;
}
export function defaultWorldEditorHooks(j) {
  return defaultEditor(j);
}

export async function syncWorldProjectionDelta(
  j,
  worldName,
  desiredProjItems,
  tx = nativeScope(j),
  hostHooks = defaultEditor(j),
  worldSync = hostHooks.worldSync ?? j.tabCoord?.worldSync,
) {
  const focused = () => hostHooks.isEditorFocusedOnWorld?.(worldName);
  function defer() {
    if (hostHooks.deferDelta) {
      if (hostHooks === editorHooks.get(j)) {
        const snapshot = structuredClone(desiredProjItems);
        const retry = () => syncWorldProjectionDelta(j, worldName, snapshot, tx, hostHooks, worldSync);
        hostHooks.deferDelta(worldName, new Map([["projection", retry]]));
      } else {
        hostHooks.deferDelta(worldName, new Map(desiredProjItems.map(item => [item.projKey, item])));
      }
    }
    const queue = hostHooks.deferQueue;
    if (typeof queue === "function") queue(worldName);
    else if (queue?.add) queue.add(worldName);
    else queue?.push?.(worldName);
    return { changed: false, status: "deferred_editor_focused" };
  }
  tx.check();
  if (tx.disabled) return { changed: false, stats: null };
  j.assertWritable?.();
  if (hostHooks === editorHooks.get(j)) hostHooks.cancelDeferred(worldName);
  const read = () => readWorld(j, worldName, tx);
  const baselineResult = worldSync
    ? await tx.wait(worldSync.loadFreshBaselineForWrite(worldName, read, read))
    : { book: await tx.wait(read()) };
  const { book } = baselineResult;
  tx.check();
  const delta = planWorldInfoDelta(book.entries, desiredProjItems);
  if (!delta.hasChanges) {
    return { changed: false, stats: delta.stats };
  }
  if (focused()) return defer();
  const baseline = await tx.wait(fingerprint(JSON.stringify(book)));
  const latest = await tx.wait(readWorld(j, worldName, tx));
  tx.check();
  if ((await tx.wait(fingerprint(JSON.stringify(latest)))) !== baseline) {
    throw Error("世界书读取期间发生修改，取消本次同步");
  }
  tx.check();
  if (focused()) return defer();
  if (worldSync?.isWorldStale(worldName)) throw Error("其他页签已更新世界书，取消本次同步");
  // Preserve host references for untouched entries, isolate all changed payloads.
  const nextBook = structuredClone({ ...book, entries: {} });
  nextBook.entries = { ...delta.nextEntries };
  const hashes = new Map();
  const digest = entry => hashProjContent({ keys: entry.key, content: entry.content });
  for (const uid of new Set([...Object.keys(book.entries), ...Object.keys(delta.nextEntries)])) {
    const next = delta.nextEntries[uid];
    if (next === book.entries[uid]) continue;
    if (next) nextBook.entries[uid] = structuredClone(next);
    hashes.set(uid, next ? digest(next) : null);
  }
  await tx.wait(j.context().saveWorldInfo(worldName, nextBook, true));
  tx.check();
  const saved = await tx.wait(readWorld(j, worldName, tx));
  tx.check();
  try { worldSync?.broadcastDelta(worldName); } catch { /* Channel unavailable after save. */ }
  const host = j.context();
  const views = [saved];
  const cached = host.worldInfoCache?.get?.(worldName) ?? host.worldInfoCache?.[worldName];
  if (cached !== undefined) views.push(cached);
  if (typeof host.loadWorldInfo === "function") {
    views.push(await tx.wait(host.loadWorldInfo(worldName)));
    tx.check();
  }
  for (const view of views) {
    for (const [key, expected] of hashes) {
      const entry = view?.entries?.[key];
      if (!view?.entries || (expected === null ? entry !== undefined :
          !entry || String(entry.uid) !== key || digest(entry) !== expected))
        return { changed: false, status: "cache_verify_mismatch", uid: Number(key) };
    }
  }
  if (hostHooks.isEditorShowingWorld?.(worldName) && !focused() && hostHooks.reloadEditor) {
    await tx.wait(Promise.resolve(hostHooks.reloadEditor(worldName)));
    tx.check();
  }
  return { changed: true, stats: delta.stats,
    ...(worldSync ? { source: baselineResult.source } : {}) };
}

export async function guardNote(j, tx) {
  if (!j.db) return;
  const s = j.db.settings;
  // A missing/old selection snapshot is not permission to delete a valid note
  // before generation. The normal inject/deliver pass updates its projection.
  if (j.isPluginDisabled?.() || s.pluginDisabled || s.summaryMode === "disabled" ||
      !s.inject || s.deliveryMode !== "note")
    await removeNote(j,tx);
}
