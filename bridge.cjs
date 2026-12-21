'use strict';
const fs=require('node:fs');
const {executable}=require('./probes.cjs');
const R=require('./router.js');

function discover(dirs){
 return Object.keys(R.catalog).filter(k=>executable(R.catalog[k].cli,dirs));
}
const validate=R.validateProfile;
function resources({profile,demo=false,found,telemetry,strict}={}){
 const s=R.init();
 if(profile){
  if(demo)throw Error('请只选择一种资源来源。');
  try{
   if(fs.statSync(profile).size>64000)throw Error();
   Object.assign(s,validate(JSON.parse(fs.readFileSync(profile,'utf8').replace(/^\uFEFF/,''))));
  }catch{throw Error('资源配置无法读取或格式错误，已停止规划。')}
  if(telemetry){
   const profileCents=s.pools.ds.cash;
   return {...require('./telemetry.cjs').apply(s,telemetry,{profile,strict}),profileCents};
  }
  return {s,source:'本地配置快照'};
 }
 if(demo){
  if(typeof demo==='string')R.applyPreset(s,demo);
  return {s,source:'三模型模拟'};
 }
 if(telemetry)return require('./telemetry.cjs').apply(s,telemetry,{strict});
 R.fit(s,found??discover());
 return {s,source:'本机命令检测，余量为模拟值'};
}
function checkRoles(s,parts){
 const ids=s.roleIds||R.defaultRoles;
 for(const part of parts){
  const id=ids[part.role];
  if(!id||part.roleKey!==undefined&&part.roleKey!==id)throw Error('角色已删除或顺序已改变，请重新创建计划。');
 }
}
function advise({parts,question=''},opts,loaded=resources(opts)){
 const {s,source}=loaded;
 checkRoles(s,parts);
 s.parts=parts;
 const prepared=opts?.runner?.prepare(s,{profileCents:loaded.profileCents});
 const p=R.plan(s);
 const board=opts?.preview?.({...s,question},source,opts.planId);
 return {
  ...(board?{board}:{}),
  ...(s.telemetry?{observedAt:s.telemetry.at,resources:s.resourceNotes}:{}),
  execution:{mode:opts?.runner?'controlled':'plan_only',directAgentCalls:false,
   next:!opts?.runner?'stop':question?'clarify':p.paused===p.rows.length?'refresh_or_stop':'await_confirmation',
   instruction:opts?.runner?'仅通过 routelab_execute 派单。等待独立批准。不可用、出错或取消时停止，不得改用命令或 API 直调。':
    '当前仅规划。请停止并提示接入受控入口。禁止用终端、外部 Agent 或 API 代为派单。'},
  source,simulation:true,executed:false,project:R.levels[p.project],question,
  candidates:R.all(s).filter(k=>s.pools[k].enabled).map(k=>R.name(s,k)),
  items:p.rows.map(t=>({task:t.index+1,role:R.roleNames(s)[t.role],routing:R.recommend(s,t,{automatic:!!opts?.runner}),level:R.levels[t.level],
   after:parts[t.index].after||[],initial:R.name(s,t.position),assigned:R.name(s,t.id),
   tokens:t.n,...(opts?.runner?{reservedTokens:t.reservedTokens}:{}),estimated:true,reason:t.reason,review:t.review})),
  ...(opts?.runner?{admission:{...s.executionBudget,shared:prepared.shared,
   nextTask:(p.rows.find(t=>t.id!=='stop'&&!parts[t.index].after?.length)?.index??-1)+1||null,
   reservedApiCents:p.rows.reduce((n,t)=>n+(t.id==='ds'?p.quotes[t.index].ds.hold:0),0)}}:{}),
  paused:p.paused,review:p.review,apiCents:p.cash,unit:'CNY fen'
 };
}
module.exports={discover,resources,validate,advise,checkRoles};
