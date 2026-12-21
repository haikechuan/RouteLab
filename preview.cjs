'use strict';
// An explicitly requested view, never an execution authority.
const fs=require('node:fs'),path=require('node:path'),{randomUUID}=require('node:crypto');
const R=require('./router.js');
const {bundle,marker}=require('./build.cjs');
function create(output){
 function preview(s,source,planId,time){
  const ranks=R.tieRanks(s.parts);
  const parts=R.describe(s).map(t=>({...(s.executionBudget?{guardCents:s.parts[t.index].guardCents}:{}),tieRank:ranks[t.index],role:t.role,level:t.level,privacy:s.parts[t.index].privacy,after:s.parts[t.index].after||[],tokens:t.n,text:'任务 '+(t.index+1)}));
  const state={...s,title:'RouteLab · 项目分工',origin:'宿主会话模型',preset:'custom',parts,brief:parts.map(p=>p.text).join('；')};
  const view={state,time:time||new Date().toLocaleString('zh-CN',{hour12:false}),source,planId};
  const tmp=output+'.'+randomUUID()+'.tmp';
  let created=false;
  try{
   const html=bundle({ROUTELAB_ALMA:view});
   const fd=fs.openSync(tmp,'wx',0o600);created=true;
   try{fs.writeFileSync(fd,html)}finally{fs.closeSync(fd)}
   fs.renameSync(tmp,output);created=false;
   return '已更新 Alma分工台.local.html，按编号显示。';
  }catch{return '本地分工快照更新失败，请以本轮工具返回值为准。'}
  finally{if(created)try{fs.unlinkSync(tmp)}catch{}}
 }
 preview.restore=function(){
  try{
   if(fs.statSync(output).size>1500000)return;
   const html=fs.readFileSync(output,'utf8'),i=html.indexOf(marker);
   if(i<0)return;
   const j=html.indexOf('</script>',i+marker.length);
   if(j<0)return;
   const {state,planId}=JSON.parse(html.slice(i+marker.length,j)).ROUTELAB_ALMA;
   if(typeof planId!=='string'||!/^[0-9a-f-]{36}$/.test(planId))return;
   const tasks=state.parts.map(t=>({text:t.text,privacy:t.privacy,role:R.roleNames(state)[t.role],level:R.levels[t.level],after:t.after}));
   const data=R.parseAdvice(JSON.stringify({tasks,question:state.question}),R.roleNames(state));
   data.parts.forEach((p,index)=>{
    p.roleKey=(state.roleIds||R.defaultRoles)[p.role];
    const {tokens,tieRank}=state.parts[index];
    if(tokens===500&&p.level==='easy')p.tokens=500;
    if(Number.isInteger(tieRank)&&tieRank>=0&&tieRank<data.parts.length)p.tieRank=tieRank;
   });
   return {planId,data};
  }catch{return}
 };
 return preview;
}
module.exports=Object.assign(create(path.join(__dirname,'Alma分工台.local.html')),{create});
