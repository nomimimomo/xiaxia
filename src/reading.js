// Reading order is independent of the model's context selection.
import { storyCalendarIndex } from "./new-date.js";
export { manualSearchMemories } from "./recall.js";
export { normalizeEntry } from "./epistemic.js";

function storyKey(row) {
  const r = row.value ?? row;
  const date = r.date?.conflict || r.date?.anchorInvalid ? "" :
    (typeof row.date === "string" ? row.date : r.date?.value ?? r.period ?? "");
  const time = String(r.structured?.time ?? "").trim();
  const match = time.match(/^(?:(\d{4}-\d{2}-\d{2})[ T])?([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?(?=$|\s|[-~至–—])/);
  const start = date.length === 10 && match && (!match[1] || match[1] === date) &&
    !r.date?.historicalCandidates?.length
    ? Number(match[2])*3600 + Number(match[3])*60 + Number(match[4] ?? 0) : null;
  return {date, start, index: Number(row.index ?? r.index ?? -1),
    key: String(r.orderKey ?? r.sourceId ?? r.id ?? "")};
}

// Resolve precision for the whole day before comparing any pair.
export function compareStory(items) {
  const keys = new Map(items.map(item => [item, storyKey(item)]));
  const fallback = new Set([...keys.values()].filter(k => k.start == null).map(k => k.date));
  return (left, right) => {
    const a = keys.get(left), b = keys.get(right);
    return (a.date || "\uffff").localeCompare(b.date || "\uffff") ||
      (fallback.has(a.date) ? 0 : a.start - b.start) ||
      a.index - b.index || a.key.localeCompare(b.key);
  };
}

export function sortTimeline(items, direction = "asc") {
  const sorted = items.slice().sort(compareStory(items));
  return direction === "desc" ? sorted.reverse() : sorted;
}

// Same entries as calendar dots, including unsummarized floors. The result uses
// the existing reading row shape: { kind, value, index, date: string }.
export function timelineItems(db, src = [], direction = "asc") {
  return sortTimeline(storyCalendarIndex(db, src).entries.map((entry) => ({
    kind: entry.kind,
    value: entry.item,
    index: entry.index,
    date: entry.date?.value ?? "",
  })), direction);
}

export function memoryRows(db, direction = db.records.some(r => r.orderKey) ? "asc" : "desc") {
  const archives=db.archives.filter(a=>a.valid);
  const top=archives.filter(a=>!archives.some(parent=>parent!==a&&parent.period.length<a.period.length&&a.period.startsWith(parent.period)&&a.sources.every(s=>parent.sources.some(p=>p.id===s.id&&p.revision===s.revision))));
  const covered=new Set(top.flatMap(a=>a.sources.map(s=>s.id)));
  const protectedSources=new Set([
    ...db.events.filter(e=>e.valid&&(e.protected||e.importance>=3)).flatMap(e=>e.sources),
    ...db.anniversaries.filter(a=>a.valid).flatMap(a=>a.sources??[])
  ]);
  const records=db.records.filter(r=>r.valid&&(!covered.has(r.id)||r.manual||r.protected||protectedSources.has(r.id)));
  const indexOf=a=>Math.max(-1,...a.sources.map(s=>((r)=>r&&!r.imported?r.index:-1)(db.records.find(r=>r.id===s.id))));
  return sortTimeline([...top.map(a=>({kind:'archive',value:a,index:indexOf(a),date:a.period})),...records.map(r=>({kind:'record',value:r,index:r.imported?-1:r.index,date:r.date.value}))], direction);
}
export function searchMemories(db,query,direction = "desc") {
  const term=query.trim().toLocaleLowerCase();if(!term)return [];
  const linked=new Set(db.events.filter(e=>e.valid&&[e.title,e.text,e.keywords].join(' ').toLocaleLowerCase().includes(term)).flatMap(e=>e.sources));
  return sortTimeline([...db.records.filter(r=>r.valid&&([r.text,r.date.value,r.structured?.time,r.structured?.location,...(r.structured?.people??[])].filter(Boolean).join(' ').toLocaleLowerCase().includes(term)||linked.has(r.id))).map(r=>({kind:'record',value:r,index:r.index,date:r.date.value})),...db.archives.filter(a=>a.valid&&[a.text,a.period].join(' ').toLocaleLowerCase().includes(term)).map(a=>({kind:'archive',value:a,index:-1,date:a.period}))], direction);
}

import { buildReadingSearchIndex, searchMemoriesFast } from "./search-index.js";

const readingIndexes = new WeakMap();
// Replacing a row before the revision bump must not leave the old ACL in the
// lookup maps. Mutations on retained rows are re-authorized by the searcher.
function watchRows(rows = []) {
  const refs = rows.slice(), ids = rows.map(r => r.id), texts = rows.map(r => r.text);
  return (live = []) => {
    if (live.length !== refs.length) return false;
    for (let i = 0; i < live.length; i++) {
      if (live[i] !== refs[i] || live[i].id !== ids[i] || live[i].text !== texts[i]) return false;
    }
    return true;
  };
}
export function searchMemoriesStructured(db, queryOpts, ctx = {}) {
  let cache = readingIndexes.get(db);
  if (!cache || cache.revision !== db.revision || cache.branch !== db.activeBranchId || cache.records !== db.records ||
      !cache.sameRecords(db.records ?? db.entries) || !cache.sameArchives(db.archives) || !cache.sameEvents(db.events)) {
    cache = {revision:db.revision, branch:db.activeBranchId, records:db.records,
      sameRecords:watchRows(db.records ?? db.entries), sameArchives:watchRows(db.archives),
      sameEvents:watchRows(db.events), index:buildReadingSearchIndex(db, sortTimeline)};
    readingIndexes.set(db,cache);
  }
  return searchMemoriesFast(cache.index,queryOpts,ctx);
}
