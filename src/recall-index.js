export function createRecallIndex() {
  return {
    docs: [], terms: [], termIds: new Map(), postings: [], df: [],
    live: new Map(), tombstones: 0, scratchScores: new Float32Array(0),
    hits: new Int32Array(0), touched: new Int32Array(0),
  };
}

// Keep unchanged docIds. Batch appends so each changed posting is copied once.
export function buildRecallIndex(items, index = createRecallIndex(), db = {}) {
  const removed = new Set(db.errataSupersededIds ?? []);
  const next = new Map(), additions = new Map();
  for (const item of items) {
    const raw = item.raw ?? item;
    if (raw.displayOnly || item.displayOnly || raw.valid === false || removed.has(item.id)) continue;
    const err = db.errata?.["rec:" + item.id] ?? db.errata?.["floor:" + item.floor];
    if (err && (err.tombstone || err.correctedSummary != null &&
        err.correctedSummary.trim() !== String(item.text ?? "").trim())) continue;
    if (raw.dirtyFloors?.length || raw.dirtyRecordIds?.length) continue;
    const key = item.id == null ? raw : item.tier + ":" + item.id;
    const terms = [...new Set(item.entityIds ?? [])].map(entity => {
      if (!index.termIds.has(entity)) {
        index.termIds.set(entity, index.df.length);
        index.df.push(0);
      }
      return index.termIds.get(entity);
    });
    let id = index.live.get(key);
    if (id == null || index.terms[id].length !== terms.length ||
        terms.some((term, i) => term !== index.terms[id][i])) {
      id = index.docs.length;
      index.terms.push(terms);
      for (const term of terms) {
        if (!additions.has(term)) additions.set(term, []);
        additions.get(term).push(id);
        index.df[term]++;
      }
    }
    index.docs[id] = item;
    next.set(key, id);
  }
  for (const [key, id] of index.live) {
    if (next.get(key) === id) continue;
    index.docs[id] = null;
    index.tombstones++;
    for (const term of index.terms[id]) index.df[term]--;
  }
  index.live = next;
  if (index.tombstones > index.docs.length * 0.15) {
    const remaining = index.docs.filter(Boolean);
    return buildRecallIndex(remaining, Object.assign(index, createRecallIndex()), db);
  }
  for (const [term, ids] of additions) {
    const old = index.postings[term];
    const list = new Int32Array((old?.length ?? 0) + ids.length);
    if (old) list.set(old);
    list.set(ids, old?.length ?? 0);
    index.postings[term] = list;
  }
  const n = index.docs.length;
  if (index.scratchScores.length < n) {
    index.scratchScores = new Float32Array(n);
    index.hits = new Int32Array(n);
    index.touched = new Int32Array(n);
  }
  return index;
}

export function queryRecallIndex(index, entities, visit, override) {
  const { scratchScores, hits, touched, docs } = index;
  const n = index.live.size;
  let size = 0;
  try {
    for (const [entity, info] of entities) {
      const term = index.termIds.get(entity);
      if (term == null || !index.df[term]) continue;
      const entry = override?.get(entity);
      const df = entry?.count ?? index.df[term];
      const ratio = entry?.ratio ?? df / n;
      if (n >= 3 && ratio > 0.6) continue;
      const weight = info.score * Math.min(1, Math.log1p((n + 1) / (df + 1)) / Math.log(n + 2));
      const strength = ratio <= 0.35 || info.entity?.strong !== false ? 2 : 1;
      for (const id of index.postings[term]) {
        if (!docs[id]) continue;
        if (!hits[id]) touched[size++] = id;
        hits[id] += strength;
        scratchScores[id] += weight;
      }
    }
    for (let i = 0; i < size; i++) {
      const id = touched[i];
      if (hits[id] >= 2) visit(docs[id], Math.min(1, scratchScores[id]), id);
    }
  } finally {
    while (size) {
      const id = touched[--size];
      scratchScores[id] = hits[id] = touched[size] = 0;
    }
  }
}
