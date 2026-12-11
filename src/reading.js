// Reading order is independent of the model's context selection.
import { storyCalendarIndex } from "./new-date.js";

function sortTimeline(items, direction = "desc") {
  const sign = direction === "asc" ? 1 : -1;
  return items.sort((a, b) => sign * (a.index - b.index || a.date.localeCompare(b.date)));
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

export function memoryRows(db, direction = "desc") {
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
