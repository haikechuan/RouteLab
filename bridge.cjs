'use strict';
const fs=require('node:fs');
const path=require('node:path');
const R=require('./router.js');

// Only stat fixed executable names on PATH. No shell, process launches or credentials.
function discover(dirs=(process.env.PATH||'').split(path.delimiter)){
 const extensions=process.platform==='win32'?['.exe','.cmd','.bat','.ps1']:[''];
 return Object.keys(R.catalog).filter(k=>dirs.some(dir=>{
  dir=dir.trim().replace(/^"|"$/g,'');
  if(!path.isAbsolute(dir)||/^[\\/]{2}/.test(dir))return false;
  return extensions.some(ext=>{
   try{
    const file=path.join(dir,R.catalog[k].cli+ext);
    if(!fs.statSync(file).isFile())return false;
    fs.accessSync(file,fs.constants.X_OK);
    return true;
   }catch{return false}
  });
 }));
}
const number=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
const triple=(a,fn)=>Array.isArray(a)&&a.length===3&&a.every(fn);
function validate(data){
 const fail=()=>{throw Error('本地资源配置无效，请从调度台重新导出。')};
 if(!data||data.version!==1||typeof data.auto!=='boolean'||!Object.hasOwn(R.policies,data.mode)||!data.pools||!data.abilities)fail();
 const d=R.profile(data),models=R.all(d);
 if(models.length>6||!R.ids.every(k=>models.includes(k))||
  !triple(d.prefer,id=>models.includes(id))||!triple(d.locked,x=>typeof x==='boolean')||
  !triple(d.tokens,n=>number(n,1,1e6)))fail();
 for(const id of models){
  const p=d.pools[id];
  if(!p||typeof p.enabled!=='boolean'||!number(p.used,0,1e14)||!triple(d.abilities[id],n=>number(n,0,100)))fail();
  if(R.ids.includes(id)){if(p.kind!==R.init().pools[id].kind)fail()}
  else if(!/^extra[123]$/.test(id)||typeof p.name!=='string'||!p.name.trim()||p.name.length>24||/[\r\n`]/.test(p.name))fail();
  if(p.kind==='api'){
   if(!number(p.budget,1,1e7)||!number(p.cash,0,p.budget)||!Number.isFinite(p.rate)||p.rate<.01||p.rate>10000||typeof p.fast!=='boolean')fail();
  }else if(p.kind!=='subscription'||!number(p.left,0,100)||!number(p.week,0,100)||!number(p.month,0,100)||
    !number(p.minutes,1,300)||!number(p.weekMinutes,1,10080)||!number(p.monthMinutes,1,43200)||typeof p.monthly!=='boolean')fail();
 }
 if(new Set(models.map(id=>R.name(d,id).toLowerCase())).size!==models.length)fail();
 return d;
}
function resources({profile,demo=false,found,telemetry,strict}={}){
 const s=R.init();
 if(profile){
  if(demo)throw Error('请只选择一种资源来源。');
  try{
   if(fs.statSync(profile).size>64000)throw Error();
   Object.assign(s,validate(JSON.parse(fs.readFileSync(profile,'utf8').replace(/^\uFEFF/,''))));
  }catch{throw Error('资源配置无法读取或格式错误，已停止规划。')}
  if(telemetry)return require('./telemetry.cjs').apply(s,telemetry,{profile,strict});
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
function advise({parts,question=''},opts){
 const {s,source}=resources(opts);
 s.parts=parts;
 const p=R.plan(s);
 const board=opts?.preview?.({...s,question},source,opts.planId);
 return {
  ...(board?{board}:{}),
  ...(s.telemetry?{observedAt:s.telemetry.at,resources:s.resourceNotes}:{}),
  source,simulation:true,executed:false,project:R.levels[p.project],question,
  candidates:R.all(s).filter(k=>s.pools[k].enabled).map(k=>R.name(s,k)),
  items:p.rows.map(t=>({task:t.index+1,role:R.roles[t.role],level:R.levels[t.level],
   after:parts[t.index].after||[],initial:R.name(s,t.position),assigned:R.name(s,t.id),
   tokens:t.n,reason:t.reason,review:t.review})),
  paused:p.paused,review:p.review,apiCents:p.cash,unit:'CNY fen'
 };
}
module.exports={discover,resources,validate,advise};
