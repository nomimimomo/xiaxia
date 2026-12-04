import * as M from './model.js';
import {summaryConfiguration} from './configuration.js';
import {organize,consolidate} from './organize.js';
const E=(tag,text)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;return n;};
const details=(p,title)=>{const d=E('details');d.append(E('summary',title));p.append(d);return d;};
export function taskView(ui,p){
  const j=ui.j,db=j.db;const prefs=details(p,'摘要方式与显示');summaryConfiguration(ui,prefs);
  p.append(E('p',`待整理 ${M.pending(db,j.src).length} 楼${j.busy?' · 正在整理':''}`));
  p.append(E('small',db.settings.summaryMode==='extract'?'整理摘要会读取正文已有摘要，不调用模型；整理成总结会调用所选连接。':'整理摘要和总结会调用所选连接。已有摘要不会自动重做。'));
  const actions=E('div');actions.className='sj-primary-actions';p.append(actions);
  const range=details(p,'指定楼层范围与重做');
  const use=ui.field(range,'仅整理指定范围',false,'checkbox'),from=ui.field(range,'起始楼层',0,'number'),to=ui.field(range,'结束楼层',Math.max(0,j.src.length-1),'number');
  const bounds=()=>use.checked?[Number(from.value),Number(to.value)]:[0,j.src.length-1];
  ui.button(actions,'整理摘要',()=>organize(j,...bounds())).disabled=j.busy;
  ui.button(actions,'整理成总结',()=>consolidate(j)).disabled=j.busy;
  ui.button(range,'重做已有摘要',()=>organize(j,...bounds(),true)).disabled=j.busy;
  range.append(E('small','重做使用当前摘要方式，结果先存成草稿，由你采用后替换；原文保持完整。'));
  p.append(E('small','摘要保存核验成功后，自动隐藏近期完整正文窗口以外的对应楼层。仍可在手账中阅读原文。'));
  if(j.busy)ui.button(p,'停止整理',()=>{j.stopped=true;});
  for(const task of db.tasks){
    const d=details(p,`${task.status==='done'?'已完成':task.status==='running'?'整理中':'待继续'} · ${task.done.length}/${task.targets.length}${task.failed.length?' · '+task.failed.length+' 项失败':''}`);
    if(task.failed.length)d.append(E('p',task.failed.map(f=>f.reason).join('；')));
    if(task.status!=='done'&&task.kind!=='extract'&&!j.busy)ui.button(d,task.failed.length?'重试未完成项':'继续整理',()=>j.resumeTask(task.id,true));
    for(const draft of (task.drafts??[]).filter(x=>!x.accepted)){const card=E('article');card.append(E('p',draft.text));ui.button(card,'采用这条重做摘要',()=>j.adoptSummaryDraft(task.id,draft.sourceId));d.append(card);}
    const log=details(d,'查看处理详情');log.append(E('pre',task.raw||'没有额外模型返回内容'));
  }
  for(const draft of db.archiveDrafts??[]){const card=E('section');card.append(E('h3',draft.period+' · 总结草稿'));ui.draft(card,draft.text,()=>j.adoptArchive(draft));ui.button(card,'丢弃草稿',()=>j.change(()=>{db.archiveDrafts=db.archiveDrafts.filter(x=>x.id!==draft.id);},'丢弃总结草稿'));p.append(card);}
  const recovery=details(p,'恢复正文显示');ui.button(recovery,'恢复全部插件隐藏的正文',()=>j.restoreAllHidden());
}
