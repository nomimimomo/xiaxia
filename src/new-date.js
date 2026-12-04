import {recognizeDate} from './time.js';
export function detectStoryDate(raw,summary='',anchor=''){
  const text=String(raw??'');
  const blocks=[...text.matchAll(/<(?:time|date|datetime|日期|时间|当前时间|剧情时间)[^>]*>([\s\S]*?)<\/(?:time|date|datetime|日期|时间|当前时间|剧情时间)>/gi)].map(x=>x[1]);
  const labels=[...text.matchAll(/(?:当前日期|剧情日期|日期|当前时间|剧情时间|时间)\s*[:：|｜]\s*([^\n<>]+)/g)].map(x=>x[1]);
  const values=[...blocks,...labels,text,String(summary)].map(x=>recognizeDate(x,anchor)).filter(x=>x.value);
  if(!values.length)return recognizeDate('',anchor);
  const explicit=values.filter(x=>!x.inferred),options=explicit.length?explicit:values;
  const most=options.slice().sort((a,b)=>b.value.length-a.value.length)[0];
  return {...most,conflict:options.some(x=>x.conflict||!(most.value.startsWith(x.value)||x.value.startsWith(most.value))),candidates:options.flatMap(x=>x.candidates??[x])};
}
export function sourceDates(db,src){
  let anchor=db.settings.timeAnchor??'';
  return src.map(source=>{const rec=db.records.find(r=>r.valid&&!r.imported&&r.sourceId===source.id&&r.hash===source.hash);const date=rec?.date??detectStoryDate(source.raw,'',anchor);if(date.value&&!date.conflict&&!date.anchorInvalid)anchor=date.value;return {...source,date};});
}
