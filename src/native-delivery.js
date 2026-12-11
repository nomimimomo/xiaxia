import { readWorld, removeNote, mirrorNote } from "./mirrors.js";
import { resolveChatId } from "./host-bridge.js";
import { clone, fingerprint, KEY, exportBook } from "./model.js";
// The complete graph stays in chat metadata; native locations contain a saved,
// budgeted projection and (for world books) a non-prompt recovery snapshot.
export async function deliver(j, plan) {
  const s = j.db.settings,
    c = j.context(),
    mode = s.deliveryMode ?? "independent";
  if (mode !== "note" && j.db.noteMirrorHash) await removeNote(j);
  c.setExtensionPrompt(
    KEY,
    s.inject && mode === "independent" && s.injectMode !== "macro"
      ? plan.text
      : "",
    s.position,
    s.depth,
    false,
    s.role,
  );
  if (mode === "note" && s.inject) await mirrorNote(j, plan);
  if (mode === "note" && !s.inject && j.db.noteMirrorHash) await removeNote(j);
  j.worldProjection = null;
  if (mode !== "world" || !s.inject) return;
  const book = await readWorld(j, s.worldName),
    baseline = await fingerprint(JSON.stringify(book)),
    data = clone(book),
    epoch = j.epoch;
  let entry = Object.values(data.entries).find(
    (e) => e.storyJournalBook === j.db.bookId && e.storyJournalMemory === true,
  );
  if (
    entry &&
    (!j.db.deliveryWorldHash ||
      (await fingerprint(entry.content)) !== j.db.deliveryWorldHash)
  )
    throw Error("世界书专属记忆被人工修改或版本未知，未覆盖；请先核对并导出");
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
      comment: "往事手账 · " + (resolveChatId(c) ?? ""),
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
    data.entries[uid] = entry;
  }
  const snapshot = exportBook(j.db);
  const changed =
    entry.content !== plan.text ||
    JSON.stringify(entry.storyJournalData) !== JSON.stringify(snapshot);
  entry.content = plan.text;
  entry.storyJournalData = snapshot;
  if (changed) {
    if (
      (await fingerprint(JSON.stringify(await readWorld(j, s.worldName)))) !==
      baseline
    )
      throw Error("世界书读取期间发生修改，取消本次同步");
    if (epoch !== j.epoch) throw Error("存档已切换");
    await c.saveWorldInfo(s.worldName, data, true);
    const stored = (await readWorld(j, s.worldName)).entries[entry.uid];
    if (JSON.stringify(stored) !== JSON.stringify(entry))
      throw Error("世界书保存读回不一致");
    j.db.deliveryWorldHash = await fingerprint(plan.text);
    await j.save();
  }
  j.worldProjection = { ...entry, disable: false, world: s.worldName };
}
export function filterWorldEntries(j, collections) {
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
        if (lore[i].storyJournalMemory === true) lore.splice(i, 1);
    }
  // Runtime entries use the native scanner and its configured depth/budget.
  // Other chats' saved entries are filtered from request copies only.
  if (selected && j.worldProjection && Array.isArray(collections.chatLore))
    collections.chatLore.push(clone(j.worldProjection));
}
