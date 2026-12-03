const collections = ["records", "archives", "events", "anniversaries"];
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export function recordUndo(db, before, reason) {
  const patch = { collections: {}, values: {} };
  for (const name of collections) {
    const old = new Map(before[name].map((x) => [x.id, x])),
      now = new Map(db[name].map((x) => [x.id, x]));
    const changes = [];
    for (const id of new Set([...old.keys(), ...now.keys()]))
      if (!equal(old.get(id), now.get(id)))
        changes.push({
          id,
          before: old.has(id) ? structuredClone(old.get(id)) : null,
        });
    if (changes.length) patch.collections[name] = changes;
  }
  for (const name of ["settings", "tombstones"])
    if (!equal(before[name], db[name]))
      patch.values[name] = structuredClone(before[name]);
  db.undo = before.undo
    .filter((x) => Date.now() - x.at < 7 * 86400000)
    .slice(-4);
  if (Object.keys(patch.collections).length || Object.keys(patch.values).length)
    db.undo.push({ at: Date.now(), reason, patch });
}
export function restoreUndo(db) {
  db.undo = db.undo.filter((x) => Date.now() - x.at < 7 * 86400000);
  const item = db.undo.pop();
  if (!item) throw Error("没有可恢复记录");
  if (item.data) {
    Object.assign(db, structuredClone(item.data));
    return item.reason;
  }
  if (!item.patch) throw Error("恢复记录格式不兼容");
  for (const [name, changes] of Object.entries(item.patch.collections))
    for (const change of changes) {
      const index = db[name].findIndex((x) => x.id === change.id);
      if (change.before === null) {
        if (index >= 0) db[name].splice(index, 1);
      } else if (index >= 0) db[name][index] = structuredClone(change.before);
      else db[name].push(structuredClone(change.before));
    }
  Object.assign(db, structuredClone(item.patch.values));
  return item.reason;
}
