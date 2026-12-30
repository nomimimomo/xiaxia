import{activeBranchId as B}from"./model-core.js"
import{hasActiveChat as H}from"./host-bridge.js"
import{cleanPlaceholder as clean}from"./epistemic.js"

const k=x=>String(x?.avatar??x).normalize("NFKC").trim().toLowerCase().split(/[\\/]/).pop()
export function resolveSafeMacroText(j,c=j?.context?.(),mode="all"){
 let d=j?.db,a=d?.settings,p=j?.preview,s=p?.scope,g=c?.groupId,h=g===0||!!g||!!c?.isGroupChat
 if(!a?.inject||a.injectMode!=="macro"||a.pluginDisabled||a.summaryMode=="disabled"||j.isPluginDisabled?.()||j.hasChat===false||!H(c)||!s?.owner||s.owner!==j.owner||s.owner!==j.identity?.()||s.epoch==null||s.revision==null||s.epoch!==j.epoch||s.branchId!==B(d)||s.revision!==d.revision||!!s.isGroupChat!==h||p.expired||typeof p.text!="string"||!p.text.trim())return ""
 if(h){
  let n=clean("activeSpeaker"in c?c.activeSpeaker:"activeSpeaker"in j?j.activeSpeaker:c.name2),w=k(n),r=c.groups?.find(x=>x.id==g),b=(r?.disabled_members||[]).map(k)
  if(!n||n!==s.activeSpeaker||/^(0|无|未指定|未设置|匿名|nan|[-?]+|\{\{.*\}\})$/.test(w)||b.some(x=>x==w||x.replace(/\.[^.]+$/,"")==w)||[...c.characters||[],...r?.members||[]].some(x=>b.includes(k(x))&&k(x?.name)==w))return ""
 }
 let z=p.cacheSplit
 if(mode=="stable")return z?.enabled?String(z.zoneAText??""):p.text
 if(mode=="recall")return z?.enabled?String(z.zoneBText??""):""
 return p.text
}
let offs=[]
const M=["story_memory","story_memory_stable","story_memory_recall"],t=Symbol.for("sj.readonly.cmd")
export function unregisterStoryMemoryMacro(){for(let f of offs)f?.();offs=[]}
export function registerStoryMemoryMacro(C,J){
 unregisterStoryMemoryMacro()
 let c=C(),a=c.macros,run=(m,x)=>{try{let o=resolveSafeMacroText(J(),C(),m);return typeof o=="string"?o:""}catch{return ""}}
 for(let[name,def]of[[M[0],"all"],[M[1],"stable"],[M[2],"recall"]]){
  let handler=arg=>{
   let q=def=="all"&&Array.isArray(arg?.unnamedArgs)?String(arg.unnamedArgs[0]??"").trim().toLowerCase():""
   return run(q=="stable"||q=="recall"?q:def)
  }
  if(a?.register){
   a.register(name,{description:"今日说法",handler})
   offs.push(()=>a.registry?.unregisterMacro?.(name))
  }else{
   c.registerMacro?.(name,()=>run(def))
   offs.push(()=>c.unregisterMacro?.(name))
  }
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
