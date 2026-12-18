'use strict';
// Optional local snapshot. The tool caller never chooses a destination or executable.
const fs=require('node:fs'),path=require('node:path');
const R=require('./router.js');
const {bundle}=require('./build.cjs');
const output=path.join(__dirname,'Alma分工台.local.html');
module.exports=function preview(s,source,planId,time){
 const state={...s,title:'Alma · 项目分工',origin:'Alma 主模型',preset:'custom',
  brief:s.parts.map(p=>p.text).join('；')};
 if(state.question&&!/[?？]|是否|哪种|哪一|如何|需要确认/.test(state.question)){
  state.brief=state.question;
  state.question='';
 }
 const view={state,time:time||new Date().toLocaleString('zh-CN',{hour12:false}),source,planId};
 const json=JSON.stringify(view).replaceAll('<','\\u003c').replaceAll('\u2028','\\u2028').replaceAll('\u2029','\\u2029');
 const page=bundle().replace('<script>',()=>'<script>globalThis.ROUTELAB_ALMA='+json+';');
 try{
   const tmp=output+'.'+process.pid+'.tmp';
   fs.writeFileSync(tmp,page,{encoding:'utf8',flag:'wx'});
   fs.renameSync(tmp,output);
   return '已更新本机项目目录中的 Alma分工台.local.html。';
 }catch{return '本地分工快照更新失败，请以本轮工具返回值为准。'}
};
// The only durable plan is the visible snapshot. Recover just its validated task data, never scripts or settings.
module.exports.restore=function(){
 try{
  if(fs.statSync(output).size>500000)return;
  const html=fs.readFileSync(output,'utf8');
  const line=html.match(/<script>globalThis\.ROUTELAB_ALMA=([^\n]+);\r?\n/);
  if(!line)return;
  const {state,planId}=JSON.parse(line[1]);
  if(typeof planId!=='string'||!/^[0-9a-f-]{36}$/.test(planId))return;
  const tasks=state.parts.map(t=>({text:t.text,role:R.roles[t.role],level:R.levels[t.level],after:t.after,why:t.advice}));
  return {planId,data:R.parseAdvice(JSON.stringify({tasks,question:state.question}))};
 }catch{return}
};
// Local diagnostics contain only connection state, not credentials, prompts or balances.
module.exports.health=t=>{
 const data={at:t.at,elapsedMs:t.elapsedMs,codex:t.codex.state,agy:t.agy.state,ds:t.ds.state,alma:t.alma.online};
 try{fs.writeFileSync(path.join(__dirname,'Alma采集状态.local.json'),JSON.stringify(data,null,2))}catch{}
};
