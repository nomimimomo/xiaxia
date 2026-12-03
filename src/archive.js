export function archiveInput(db, period) {
  const records = db.records.filter(
    (r) => r.valid && r.date.value.startsWith(period),
  );
  if (!records.length) throw Error("该年月没有可整理的有效来源");
  const ids = new Set(records.map((r) => r.id)),
    covered = new Set(),
    units = [];
  const bases = db.archives
    .filter(
      (a) =>
        a.valid &&
        (a.period === period ||
          (period.length === 4 && a.period.startsWith(period + "-"))) &&
        a.sources.every((s) => ids.has(s.id)),
    )
    .sort(
      (a, b) =>
        a.period.length - b.period.length || a.period.localeCompare(b.period),
    );
  for (const a of bases) {
    if (a.sources.some((s) => covered.has(s.id))) continue;
    units.push({ date: a.period, text: a.text });
    a.sources.forEach((s) => covered.add(s.id));
  }
  for (const r of records) {
    if (covered.has(r.id)) continue;
    if (r.retired)
      throw Error(
        "部分细节已经退出，且没有有效归档承接；不能凭空重建。请先核对失效来源。",
      );
    units.push({ date: r.date.value, text: r.text });
    covered.add(r.id);
  }
  const events = db.events
    .filter(
      (e) =>
        e.valid &&
        (e.protected || e.importance >= 3) &&
        e.sources.some((id) => ids.has(id)),
    )
    .map((e) => ({
      date: e.date?.value ?? "",
      text: e.text,
      importance: e.importance,
    }));
  return {
    sources: records.map((r) => ({ id: r.id, revision: r.revision })),
    units,
    events,
  };
}
