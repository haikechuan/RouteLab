'use strict';
// Only fixed, read-only providers. Never run a user prompt or accept a path/URL from MCP.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawn,execFile}=require('node:child_process');
const {createInterface}=require('node:readline');
const R=require('./router.js');
const win=process.platform==='win32';
const validName=x=>typeof x==='string'&&x.length<=100&&/^[\w .:/+@()-]+$/u.test(x);
const unique=xs=>[...new Set(xs.filter(validName))].slice(0,80);
const pct=x=>Number.isFinite(x)&&x>=0&&x<=100;
const count=x=>Number.isSafeInteger(x)&&x>=0?x:null;
const now=()=>new Date().toISOString();
function executable(name,dirs=(process.env.PATH||'').split(path.delimiter)){
 const more=win?[path.join(os.homedir(),'.local','bin')]:['/usr/local/bin','/opt/homebrew/bin',path.join(os.homedir(),'.local/bin')];
 for(let dir of [...dirs,...more]){
  dir=dir.trim().replace(/^"|"$/g,'');
  if(!path.isAbsolute(dir)||/^[\\/]{2}/.test(dir)||path.resolve(dir)===process.cwd())continue;
  const file=path.join(dir,name+(win?'.exe':''));
  try{
   if(!fs.statSync(file).isFile())continue;
   fs.accessSync(file,fs.constants.X_OK);
   return file;
  }catch{}
 }
}
function inventory(){
 const paths={},agents=[];
 for(const {name,cli} of [...Object.values(R.catalog),{name:'DeepSeek Harness',cli:'dsh'},{name:'Ollama',cli:'ollama'},{name:'LM Studio',cli:'lms'}]){
  if((paths[cli]=executable(cli)))agents.push(name);
 }
 return {paths,agents};
}
function childEnv(){
 const env={...process.env,AGY_CLI_DISABLE_AUTO_UPDATE:'true',ROUTELAB_IN_PROBE:'1'};
 delete env.DEEPSEEK_API_KEY;
 return env;
}
function run(file,args,timeout=3800){
 return new Promise(resolve=>{
  execFile(file,args,{cwd:os.homedir(),windowsHide:true,timeout,env:childEnv(),maxBuffer:1024*1024},(error,out,err)=>{
    resolve({ok:!error,out,auth:/sign in|login required|authentication required|not authenticated|waiting for authentication/i.test(err+out),
     help:args[0]==='--help'?out+err:''});
  });
 });
}
function codexResult(reply,usage,models){
 const groups=reply?.rateLimitsByLimitId;
 const g=groups&&Object.keys(groups).length?groups.codex:reply?.rateLimits;
 const windows=[];
 for(const w of [g?.primary,g?.secondary]){
  if(!w||!pct(w.usedPercent)||!Number.isInteger(w.windowDurationMins)||w.windowDurationMins<1)continue;
  const reset=Number.isFinite(w.resetsAt)&&w.resetsAt>0&&w.resetsAt<1e11?new Date(w.resetsAt*1000).toISOString():null;
  windows.push({minutes:w.windowDurationMins,remaining:100-w.usedPercent,reset});
 }
 const has=minutes=>windows.filter(w=>w.minutes===minutes).length===1;
 const complete=has(300)&&has(10080)&&windows.length===2;
 return {state:reply?.ordinaryUsageAllowed===false?'blocked':complete?'ok':windows.length?'partial':'unknown',
  models:unique((models?.data||[]).map(m=>m.model)),windows,
  lifetimeTokens:count(usage?.summary?.lifetimeTokens),source:'Codex app-server'};
}
function readCodex(file){
 if(!file||process.env.ROUTELAB_IN_PROBE)return Promise.resolve({...codexResult(),state:file?'unknown':'missing'});
 return new Promise(resolve=>{
  const proc=spawn(file,['app-server','--stdio'],{cwd:os.homedir(),env:childEnv(),windowsHide:true,stdio:['pipe','pipe','ignore']});
  const results={};
  let settled=false;
  const timer=setTimeout(finish,6500);
  function finish(){
    if(settled)return;
    settled=true;clearTimeout(timer);
    proc.stdin.end();proc.kill();
    resolve(codexResult(results[2],results[4],results[3]));
  }
  proc.on('error',finish);proc.on('close',finish);proc.stdin.on('error',finish);
  function send(id,method,params){proc.stdin.write(JSON.stringify({id,method,params})+'\n')}
  createInterface({input:proc.stdout}).on('line',line=>{
   if(settled)return;
   let msg;try{msg=JSON.parse(line)}catch{return}
   if(msg.id===1){
    if(msg.error)return finish();
    send(undefined,'initialized');
    send(2,'account/rateLimits/read',{excludeResetCreditDetails:true});
    send(3,'model/list',{limit:80});send(4,'account/usage/read',{});
   }else if([2,3,4].includes(msg.id)){
    results[msg.id]=msg.result??null;
    if(Object.keys(results).length===3)finish();
   }
  });
  send(1,'initialize',{clientInfo:{name:'routelab',version:'0.3.0'}});
 });
}
function parseAgy(text,group=process.env.ROUTELAB_AGY_GROUP){
 // Accept only identified percentage rows. Never combine two different model groups.
 const rows=[];
 for(const line of text.split(/\r?\n/)){
  const [model,label,left,when]=line.split('\t').map(x=>x.trim());
  const v=/^(\d+(?:\.\d+)?)\s*%$/.exec(left);
  const minutes=/five\s*hour|5\s*h/i.test(label)?300:/week/i.test(label)?10080:0;
  if(!minutes||!v||!pct(+v[1])||!validName(model))continue;
  const ts=Date.parse(when);
  rows.push({group:model,minutes,remaining:+v[1],reset:Number.isFinite(ts)&&ts>0?new Date(ts).toISOString():null});
 }
 const groups=unique(rows.map(w=>w.group));
 // The project's Antigravity route targets Gemini, never pool its limits with Claude/GPT.
 const selected=group||groups.find(g=>/^Gemini Models$/i.test(g))||(groups.length===1?groups[0]:null);
 const windows=rows.filter(w=>w.group===selected);
 return {groups,windows,state:windows.length===2&&new Set(windows.map(w=>w.minutes)).size===2?'ok':rows.length?'partial':'unknown'};
}
let agyInfo;
async function readAgy(file){
 const info={state:'missing',models:[],windows:[],source:'agy CLI'};
 if(!file)return info;
 const reuse=agyInfo?.file===file&&Date.now()<agyInfo.until;
 const [ver,help]=reuse?agyInfo.tools:await Promise.all([run(file,['--version']),run(file,['--help'])]);
 info.version=ver.out.match(/\d+\.\d+\.\d+/)?.[0]||'未知';
 const supported=/^[ \t]+usage[ \t]{2,}/m.test(help.help);
 const models=reuse?agyInfo.models:/^[ \t]+models[ \t]+/m.test(help.help)?await run(file,['models'],6500):null;
 // Only use the older slash command on the verified version with a signed-in model list.
 const legacy=!supported&&info.version==='1.5.12'&&!models?.auth&&/gemini[- ]/i.test(models?.out||'');
 const quota=models?.auth?null:supported?await run(file,['usage'],6200):legacy?await run(file,['-p','/usage','--output-format','json'],9500):null;
 info.models=unique((models?.out||'').split(/\r?\n/).map(s=>s.trim().replace(/^[-*]\s*/, '').split(/\t/)[0]).filter(x=>/^(gemini|claude|gpt|deepseek)[ -]/i.test(x)));
 if(models?.auth||quota?.auth){agyInfo=null;return {...info,state:'login'}}
 if(!reuse&&info.models.length)agyInfo={file,tools:[ver,help],models,until:Date.now()+300000};
 if(legacy){
  let x;try{x=JSON.parse(quota.out)}catch{return {...info,state:'unknown'}}
  if(x.command?.name!=='usage'||x.status!=='SUCCESS'||x.num_turns!==0||typeof x.response!=='string')return {...info,state:'unknown'};
  return {...info,source:'agy /usage',...parseAgy(x.response)};
 }
 if(!supported)return {...info,state:info.version==='1.5.12'?'unknown':'unsupported'};
 return {...info,...parseAgy(quota.ok?quota.out:'')};
}
async function json(url,headers={},timeout=2500){
 try{
  const r=await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(timeout)});
  if(!r.ok)return null;
  const data=await r.json();return data;
 }catch{return null}
}
function balance(payload){
 if(payload?.is_available===false)return {state:'blocked',cents:0};
 if(payload?.is_available!==true||!Array.isArray(payload.balance_infos))return {state:'unknown'};
 const rows=payload.balance_infos.filter(t=>t.currency==='CNY');
 if(rows.length!==1)return {state:'currency'};
 const m=/^(\d{1,10})(?:\.(\d+))?$/.exec(String(rows[0].total_balance));
 if(!m)return {state:'unknown'};
 return {state:'ok',cents:Number(m[1])*100+Number(((m[2]||'')+'00').slice(0,2))};
}
async function deepseek(){
 const key=process.env.DEEPSEEK_API_KEY;
 if(!key)return {state:'noKey',models:[]};
 const headers={Authorization:'Bearer '+key};
 const [b,models]=await Promise.all(['user/balance','models'].map(p=>json('https://api.deepseek.com/'+p,headers,4800)));
 return {...balance(b),models:unique((models?.data||[]).map(t=>t.id))};
}
async function alma(){
 const base='http://127.0.0.1:23001/api/';
 if((await json(base+'health',{},1100))?.status!=='ok')return {online:false,models:[],usage:[]};
 const [m,u]=await Promise.all([json(base+'models'),json(base+'usage/stats?period=month')]);
 return {online:true,models:unique((m?.data||[]).map(t=>t.id)),
  usage:(u?.byModel||[]).filter(t=>t.providerId==='deepseek'&&validName(t.modelId)&&count(t.totalTokens)!==null)
  .map(t=>({model:t.modelId,tokens:t.totalTokens,cached:count(t.cachedTokens)}))};
}
async function scan(){
 const start=Date.now(),{paths,agents}=inventory();
 const safe=(promise,fallback)=>promise.catch(()=>fallback);
 const [codex,agy,ds,host,ollama,lm]=await Promise.all([
  safe(readCodex(paths.codex),codexResult()),safe(readAgy(paths.agy),{state:'unknown',models:[],windows:[]}),
  safe(deepseek(),{state:'unknown',models:[]}),safe(alma(),{online:false,models:[],usage:[]}),
  json('http://127.0.0.1:11434/api/tags',{},850),json('http://127.0.0.1:1234/v1/models',{},850)]);
 const local=unique([...(Array.isArray(ollama?.models)?ollama.models:[]).map(t=>t?.name),
   ...(Array.isArray(lm?.data)?lm.data:[]).map(t=>t?.id)]);
 if(host.online)agents.push('Alma');
 return {at:now(),elapsedMs:Date.now()-start,agents,codex,agy,ds,alma:host,local};
}
function collector(read=scan,clock=Date.now){
 let cached,pending;
 return function get(force=false){
  if(pending)return pending;
  if(!force&&cached&&clock()<cached.until&&clock()>=cached.start)return Promise.resolve(cached.data);
  pending=read().then(data=>{
   const start=clock();
   const resets=[...data.codex.windows,...data.agy.windows].map(w=>Date.parse(w.reset)).filter(Number.isFinite);
   cached={start,data,until:Math.min(start+60000,...resets)};
   return data;
  }).finally(()=>{pending=null});
  return pending;
 };
}
const labels={missing:'未检测到 CLI',unknown:'查询未成功',login:'CLI 未登录',unsupported:'CLI 不支持额度命令',
 partial:'窗口不完整或未选额度组',blocked:'账号不可用',noKey:'未提供独立 API Key',currency:'无可核对的人民币余额',ok:'已读取'};
function apply(s,t,{strict=false,profile}={}){
 const notes={},seen=Date.now();
 const valid=seen-Date.parse(t.at)<75000&&seen>=Date.parse(t.at);
 for(const id of ['codex','agy']){
  const p=s.pools[id],r=t[id];
  const a=r.windows.find(w=>w.minutes===300),b=r.windows.find(w=>w.minutes===10080);
  const fresh=w=>w&&pct(w.remaining)&&(!w.reset||Date.parse(w.reset)>seen);
  const ready=valid&&r.state==='ok'&&fresh(a)&&fresh(b);
  p.used=id==='codex'?r.lifetimeTokens??0:0;
  p.left=ready?Math.floor(a.remaining):0;p.week=ready?Math.floor(b.remaining):0;
  p.monthly=false;
  const timer=w=>w?.reset?Math.min(w.minutes,Math.max(1,Math.ceil((Date.parse(w.reset)-seen)/60000))):w?.minutes||0;
  p.minutes=ready?timer(a):300;p.weekMinutes=ready?timer(b):10080;
  if(!ready){
   p.enabled=false;
   notes[id]=r.state==='ok'?'数据超过有效期，待重读':labels[r.state]||'未知';
  }else notes[id]=(a.group?a.group+' · ':'')+'短期余 '+p.left+'% · 周余 '+p.week+'%';
 }
 const api=s.pools.ds,r=t.ds,hasModel=t.alma.models.some(m=>/^deepseek[-.]/i.test(m))||r.models.length>0;
 api.used=t.alma.usage.reduce((n,m)=>n+m.tokens,0);
 if(valid&&r.state==='ok'){
  api.cash=profile?Math.min(api.cash,r.cents):Math.min(api.budget,r.cents);
  notes.ds='账户余额已核对 · 受项目预算限制';
 }else if(valid&&r.state==='noKey'&&!strict&&profile&&hasModel&&api.enabled){
  notes.ds='仅按项目预算试算，账户余额未知';
 }else{
  api.enabled=false;api.cash=0;notes.ds=!valid?'数据已过期':labels[r.state]||'无法核实';
 }
 for(const id of R.all(s))if(!R.ids.includes(id))s.pools[id].enabled=false;
 for(const id of R.ids)if(!s.pools[id].enabled&&notes[id].includes('余 '))notes[id]+=' · 已手动停用';
 s.telemetry=t;s.resourceNotes=notes;s.preset='custom';
 return {s,source:'本机采集 · 仅作规划，消耗与费用为预测'};
}
module.exports={inventory,readCodex,parseAgy,codexResult,balance,apply,scan,collector,labels};
