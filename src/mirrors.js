import { activeBranchId, fingerprint, clone, exportBook } from "./model.js";
import { validateBook } from "./transfer.js";
import { setFloatingPromptDom } from "./host-bridge.js";

// One generation per journal. Never rebind a pending operation to the live chat.
export function invalidateNative(j) {
  j.nativeGeneration = (j.nativeGeneration ?? 0) + 1;
  j.worldProjection = null;
  j.projectionScope = null;
}

export function nativeScope(j) {
  const {db, epoch, owner, runToken, nativeGeneration} = j;
  const c = j.context(), metadata = c.chatMetadata, identity = j.identity?.();
  const {bookId, settings} = db, branch = activeBranchId(db);
  const disabled = j.isPluginDisabled?.();
  const mode = settings.deliveryMode, inject = settings.inject, world = settings.worldName;
  const messages = (c.chat ?? []).map(m => [m,m.swipe_id,m.mes]);
  const tx = {
    db, c, metadata, owner, bookId, branch, epoch, disabled,
    note: metadata?.note_prompt, hash: db.noteMirrorHash, sources: db.noteMirrorSources,
    worldHash: db.deliveryWorldHash, revision: db.revision,
    current() {
      const now = j.context();
      return db === j.db && epoch === j.epoch && owner === j.owner && db.owner === owner &&
        tx.revision === db.revision && !!now.readOnly === !!c.readOnly &&
        identity === j.identity?.() && identity === owner && bookId === db.bookId &&
        branch === activeBranchId(db) && now.chatMetadata === metadata &&
        runToken === j.runToken && nativeGeneration === j.nativeGeneration &&
        disabled === j.isPluginDisabled?.() && mode === db.settings.deliveryMode &&
        inject === db.settings.inject && world === db.settings.worldName &&
        messages.length === (now.chat?.length ?? 0) &&
        messages.every(([m,id,text],i)=>now.chat[i] === m && id === m.swipe_id && text === m.mes);
    },
    check() {
      if (!tx.current()) throw Object.assign(Error("原生投递已过期，已发出的保存待核验"), {nativeStale:true});
      if (metadata?.note_prompt !== tx.note || db.noteMirrorHash !== tx.hash ||
          db.noteMirrorSources !== tx.sources || db.deliveryWorldHash !== tx.worldHash)
        throw Error("原生注释或镜像已被人工修改，停止提交");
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
export async function refreshAuthorsNote(j, urls = [], load = (url) => import(url), tx = nativeScope(j)) {
  let moduleSynced = false;
  for (const url of urls) {
    try {
      const native = await load(url);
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
    input.value = String(j.context().chatMetadata.note_prompt ?? "");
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
  const response = await fetch("/api/worldinfo/get", {
    method: "POST",
    cache: "no-store",
    headers: c.getRequestHeaders(),
    body: JSON.stringify({ name }),
  });
  tx.check();
  if (!response.ok) throw Error("世界书不可读取：" + response.status);
  const book = await response.json();
  tx.check();
  j.assert();
  if (epoch !== j.epoch) throw Error("读取期间聊天切换");
  if (!book?.entries || typeof book.entries !== "object")
    throw Error("世界书格式无效");
  return book;
}
export async function mirrorWorld(j, name) {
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
    await tx.wait(tx.c.saveWorldInfo(name, data, true));
  } catch (error) {
    j.pendingWorldChecks ??= new Map();
    j.pendingWorldChecks.set(tx.bookId,pending);
    throw Error("世界书备份已发出，结果待核验：" + error.message);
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
  tx.db.worldMirrorHash = hash;
  j.db.worldMirrorName = name;
  await j.save(tx);
  tx.check();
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
  const preview = j.preview;
  const parts = await noteParts(tx, !cleanup);
  tx.check();
  const text = String(projection?.text ?? "").trim();
  if (!text && !parts.region) return;
  if (text && tx.disabled) throw Error("插件已停用");
  if (text.includes(begin) || text.includes(end)) throw Error("摘要包含作者注释区域标记");
  const region = text ? begin + "\n" + text + "\n" + end : "";
  if (parts.region !== region) {
    const hash = text ? await tx.wait(fingerprint(region)) : undefined;
    tx.check();
    const old = {note:tx.note, hash:tx.hash, sources:tx.sources};
    metadata.note_prompt = tx.note = parts.before + region + parts.after;
    if (text) {
      db.noteMirrorHash = tx.hash = hash;
      db.noteMirrorSources = tx.sources = {
        bookId:tx.bookId, owner:tx.owner, branch:tx.branch,
        records: db.records.filter(r=>r.valid).map(({id,revision,hash})=>({id,revision,hash})),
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
      if (tx.current() && db.noteMirrorHash === tx.hash && db.noteMirrorSources === tx.sources) {
        if (metadata.note_prompt === tx.note) metadata.note_prompt = old.note;
        const snapshot = metadata.storyJournal;
        if (snapshot?.bookId === tx.bookId && snapshot.revision === tx.revision &&
            snapshot.noteMirrorHash === tx.hash && snapshot.owner === tx.owner) {
          snapshot.noteMirrorHash = old.hash;
          snapshot.noteMirrorSources = old.sources;
        }
        db.noteMirrorHash = old.hash;
        db.noteMirrorSources = old.sources;
      }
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
export async function guardNote(j, tx) {
  if (!j.db) return;
  const s = j.db.settings;
  // A missing/old selection snapshot is not permission to delete a valid note
  // before generation. The normal inject/deliver pass updates its projection.
  if (j.isPluginDisabled?.() || s.pluginDisabled || s.summaryMode === "disabled" ||
      !s.inject || s.deliveryMode !== "note")
    await removeNote(j,tx);
}
