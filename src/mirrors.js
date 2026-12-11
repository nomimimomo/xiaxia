import { fingerprint, clone, exportBook } from "./model.js";
import { validateBook } from "./transfer.js";
import { setFloatingPromptDom } from "./host-bridge.js";

// Host adapter: module refresh when available, with the native input event as
// the fallback. No DOM or native module is required in backend-only tests.
export async function refreshAuthorsNote(j, urls = [], load = (url) => import(url)) {
  let moduleSynced = false;
  for (const url of urls) {
    try {
      const native = await load(url);
      if (typeof native.setFloatingPrompt !== "function") continue;
      await native.setFloatingPrompt();
      moduleSynced = true;
      break;
    } catch {}
  }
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
  return { moduleSynced, inputSynced, synced: moduleSynced || inputSynced };
}
export async function readWorld(j, name) {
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
  if (!response.ok) throw Error("世界书不可读取：" + response.status);
  const book = await response.json();
  j.assert();
  if (epoch !== j.epoch) throw Error("读取期间聊天切换");
  if (!book?.entries || typeof book.entries !== "object")
    throw Error("世界书格式无效");
  return book;
}
export async function mirrorWorld(j, name) {
  const book = await readWorld(j, name),
    baseline = await fingerprint(JSON.stringify(book)),
    data = clone(book),
    owner = j.owner,
    epoch = j.epoch;
  let entry = Object.values(data.entries).find(
    (e) => e.storyJournalOwner === owner,
  );
  if (
    entry &&
    (!j.db.worldMirrorHash ||
      (await fingerprint(entry.content)) !== j.db.worldMirrorHash)
  )
    throw Error("专属条目版本不明或已被手动修改，未覆盖");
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
      comment: "往事手账 · 专属备份",
      content: "",
      constant: false,
      selective: false,
      order: 100,
      position: 0,
      disable: true,
      storyJournalOwner: owner,
    };
    data.entries[id] = entry;
  }
  entry.content = content;
  if (
    (await fingerprint(JSON.stringify(await readWorld(j, name)))) !== baseline
  )
    throw Error("世界书在同步期间被修改，未覆盖");
  if (epoch !== j.epoch) throw Error("聊天已切换");
  await j.context().saveWorldInfo(name, data, true);
  const stored = await readWorld(j, name);
  if (stored.entries?.[entry.uid]?.content !== content)
    throw Error("世界书落盘核验失败");
  j.db.worldMirrorHash = await fingerprint(content);
  j.db.worldMirrorName = name;
  await j.save();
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
async function noteParts(j) {
  const note = String(j.context().chatMetadata.note_prompt ?? "");
  const start = note.indexOf(begin),
    finish = note.indexOf(end);
  if (
    start >= 0 !== finish >= 0 ||
    (finish >= 0 && finish < start) ||
    (start >= 0 && note.indexOf(begin, start + begin.length) >= 0)
  )
    throw Error("作者注释专属区域不完整或重复，请核对");
  if (start < 0) return { note, region: null, outside: note };
  const region = note.slice(start, finish + end.length);
  const emptyShell = !region.slice(begin.length, -end.length).trim();
  if (
    !emptyShell && (!j.db.noteMirrorHash ||
    (await fingerprint(region)) !== j.db.noteMirrorHash)
  )
    throw Error("作者注释专属区域已人工修改，未覆盖");
  return {
    note,
    region,
    outside: note.slice(0, start) + note.slice(finish + end.length),
  };
}
export async function mirrorNote(j, plan = null) {
  j.assert();
  if (j.db.settings.inject && j.db.settings.deliveryMode !== "note")
    throw Error("请先关闭默认和宏注入，再同步作者注释，避免重复发送");
  if (j.db.settings.deliveryMode !== "note") await j.inject();
  const parts = await noteParts(j),
    c = j.context(),
    epoch = j.epoch;
  const before = parts.note,
    oldHash = j.db.noteMirrorHash;
  const oldSources = j.db.noteMirrorSources;
  const projection = plan ?? j.preview;
  const text = String(projection?.text ?? "").trim();
  const region = text ? begin + "\n" + text + "\n" + end : "";
  if (!text && !parts.region) return;
  const snapshot = {
    records: j.db.records
      .filter((r) => r.valid)
      .map((r) => ({ id: r.id, revision: r.revision, hash: r.hash })),
    chosen: projection?.chosen ?? [],
  };
  if (parts.region === region) {
    setFloatingPromptDom(c.chatMetadata.note_prompt);
    const sync = await j.refreshAuthorsNote?.();
    if (j.preview) j.preview.authorsNote = sync ?? { synced: false };
    return;
  }
  c.chatMetadata.note_prompt = parts.outside + region;
  if (text) {
    j.db.noteMirrorHash = await fingerprint(region);
    j.db.noteMirrorSources = snapshot;
  } else {
    delete j.db.noteMirrorHash;
    delete j.db.noteMirrorSources;
  }
  try {
    await j.save();
    setFloatingPromptDom(c.chatMetadata.note_prompt);
    const sync = await j.refreshAuthorsNote?.();
    if (j.preview) j.preview.authorsNote = sync ?? { synced: false };
  } catch (e) {
    if (epoch === j.epoch) {
      c.chatMetadata.note_prompt = before;
      j.db.noteMirrorHash = oldHash;
      j.db.noteMirrorSources = oldSources;
      setFloatingPromptDom(before);
    }
    throw e;
  }
  setFloatingPromptDom(c.chatMetadata.note_prompt);
}
export async function removeNote(j) {
  j.assert();
  const parts = await noteParts(j);
  if (!parts.region) return;
  j.context().chatMetadata.note_prompt = parts.outside;
  delete j.db.noteMirrorHash;
  delete j.db.noteMirrorSources;
  await j.save();
  setFloatingPromptDom(parts.outside);
  await j.refreshAuthorsNote?.();
  setFloatingPromptDom(parts.outside);
}
export async function guardNote(j) {
  if (!j.db) return;
  const s = j.db.settings;
  // A missing/old selection snapshot is not permission to delete a valid note
  // before generation. The normal inject/deliver pass updates its projection.
  if (j.isPluginDisabled?.() || s.pluginDisabled || s.summaryMode === "disabled" ||
      !s.inject || s.deliveryMode !== "note")
    await removeNote(j);
}
