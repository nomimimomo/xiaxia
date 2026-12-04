// Only a completed normal response may schedule a paid automatic summary.
// Failures are not retried on ordinary refresh, reload, edit, or chat change.
export async function summarizeCompleted(j, ids) {
  if (
    j.db?.settings.summaryMode !== "auto" ||
    j.generation ||
    j.busy ||
    !ids.length
  )
    return;
  const epoch = j.epoch;
  await j.refresh();
  const assistant = j.src.filter(
    (s) => ids.includes(s.id) && !s.system && !s.user,
  );
  const indexes = new Set(
    assistant.flatMap((s) => [
      s.index,
      ...(j.src[s.index - 1]?.user ? [s.index - 1] : []),
    ]),
  );
  const targets = j.src.filter((s) => indexes.has(s.index) && !s.system);
  for (const source of targets) {
    if (epoch !== j.epoch || j.db.settings.summaryMode !== "auto") break;
    if (
      j.db.records.some(
        (r) => r.valid && r.sourceId === source.id && r.hash === source.hash,
      )
    )
      continue;
    j.db.settings.autoAttempts ??= {};
    if (j.db.settings.autoAttempts[source.id] === source.hash) continue;
    j.db.settings.autoAttempts[source.id] = source.hash;
    const keep = new Set(j.src.slice(-100).map((s) => s.id));
    for (const id of Object.keys(j.db.settings.autoAttempts))
      if (!keep.has(id)) delete j.db.settings.autoAttempts[id];
    await j.save();
    await j.batch(source.index, source.index, true);
  }
}
