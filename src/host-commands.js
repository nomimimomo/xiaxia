import{activeBranchId as B}from"./model-core.js"
import{hasActiveChat as H}from"./host-bridge.js"
import{cleanPlaceholder as clean}from"./epistemic.js"

const k=x=>String(x?.avatar??x).normalize("NFKC").trim().toLowerCase().split(/[\\/]/).pop()
export function resolveSafeMacroText(j,c=j?.context?.()){
 let d=j?.db,a=d?.settings,p=j?.preview,s=p?.scope,g=c?.groupId,h=g===0||!!g||!!c?.isGroupChat
 if(!a?.inject||a.injectMode!=="macro"||a.pluginDisabled||a.summaryMode=="disabled"||j.isPluginDisabled?.()||j.hasChat===false||!H(c)||!s?.owner||s.owner!==j.owner||s.owner!==j.identity?.()||s.epoch==null||s.revision==null||s.epoch!==j.epoch||s.branchId!==B(d)||s.revision!==d.revision||!!s.isGroupChat!==h||p.expired||typeof p.text!="string"||!p.text.trim())return ""
 if(h){
  let n=clean("activeSpeaker"in c?c.activeSpeaker:"activeSpeaker"in j?j.activeSpeaker:c.name2),w=k(n),r=c.groups?.find(x=>x.id==g),b=(r?.disabled_members||[]).map(k)
  if(!n||n!==s.activeSpeaker||/^(0|无|未指定|未设置|匿名|nan|[-?]+|\{\{.*\}\})$/.test(w)||b.some(x=>x==w||x.replace(/\.[^.]+$/,"")==w)||[...c.characters||[],...r?.members||[]].some(x=>b.includes(k(x))&&k(x?.name)==w))return ""
 }
 return p.text
}
let off
const m="story_memory",t=Symbol.for("sj.readonly.cmd")
export function unregisterStoryMemoryMacro(){off?.();off=null}
export function registerStoryMemoryMacro(C,J){
 unregisterStoryMemoryMacro()
 let c=C(),a=c.macros,handler=()=>resolveSafeMacroText(J(),C())
 if(a?.register){
  a.register(m,{description:"今日说法",handler})
  off=()=>a.registry?.unregisterMacro?.(m)
 }else{
  c.registerMacro?.(m,handler)
  off=()=>c.unregisterMacro?.(m)
 }
}
const N=["status","explain","export-md"]
export function unregisterReadonlySlashCommands(C){
 let l=C().SlashCommandParser?.commands
 for(let a of N)if(l?.["sj-"+a]?.[t])delete l["sj-"+a]
}
export function registerReadonlySlashCommands(C,J){
 let c=C(),p=c.SlashCommandParser,S=c.SlashCommand
 if(!p?.addCommandObject||!S?.fromProps||!p.commands)return{ok:false,reason:"unavailable"}
 for(let a of N){
  let name="sj-"+a
  if(name in p.commands)continue
  let o=S.fromProps({name,namedArgumentList:(a==N[2]?["viewer","format"]:["format"]).map(name=>{
   let o={name,typeList:[c.ARGUMENT_TYPE?.STRING??"string"]}
   return c.SlashCommandNamedArgument?.fromProps(o)??o
  }),callback:async v=>String((await import("./cmd-readonly.js")).runReadonlyCommand(a,v,C(),J()))})
  o[t]=true
  p.addCommandObject(o)
 }
 return{ok:true}
}
