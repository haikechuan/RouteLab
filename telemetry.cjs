'use strict';
const {TELEMETRY_FRESH_MS,quotaFreshness}=require('./freshness.cjs');
// Only fixed, read-only providers. Never run a user prompt or accept a path/URL from MCP.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {executable,resolveCli,childEnv,refreshPath}=require('./probes.cjs');
const {version}=require('./package.json');
const {spawn,execFile}=require('node:child_process');
const {createInterface}=require('node:readline');
const R=require('./router.js');
const A=require('./adapters.cjs');
const MF=require('./model-filter.cjs');
const sanitizeText=(v,max=240)=>typeof v==='string'?v.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,max):null;
const validEffortTag=x=>typeof x==='string'&&['off','minimal','low','medium','high','xhigh','max','ultra'].includes(x.toLowerCase());
function normalizeCodexCatalog(rawList){
 if(!Array.isArray(rawList))return [];
 const out=[];
 for(const m of rawList){
  if(!m||typeof m!=='object')continue;
  const id=typeof m.model==='string'?m.model:(typeof m.id==='string'?m.id:null);
  if(!id||!validName(id)||MF.isForbiddenKey(id))continue;
  const description=sanitizeText(m.description,240);
  const rawEfforts=Array.isArray(m.supportedReasoningEfforts)?m.supportedReasoningEfforts:(Array.isArray(m.supportedEfforts)?m.supportedEfforts:[]);
  const supportedEfforts=[...new Set(rawEfforts.map(e=>typeof e==='string'?e.toLowerCase():(typeof e?.reasoningEffort==='string'?e.reasoningEffort.toLowerCase():(typeof e?.effort==='string'?e.effort.toLowerCase():null))).filter(validEffortTag))];
  const rawDef=typeof m.defaultReasoningEffort==='string'?m.defaultReasoningEffort.toLowerCase():(typeof m.defaultEffort==='string'?m.defaultEffort.toLowerCase():null);
  const defaultEffort=validEffortTag(rawDef)?rawDef:null;
  const modalities=Array.isArray(m.inputModalities)?m.inputModalities.filter(x=>typeof x==='string'&&validName(x)).slice(0,12):[];
  const legacy=Boolean(m.legacy||/\b(?:previous generation|legacy|deprecated)\b/i.test(description||''));
  out.push({
   id,
   displayName:sanitizeText(m.displayName,120)||id,
   description,
   isDefault:Boolean(m.isDefault),
   hidden:Boolean(m.hidden),
   legacy,
   supportedEfforts,
   defaultEffort,
   modalities,
   workerEligible:!m.hidden&&!/orchestrator/i.test(id),
   supportsEffort:supportedEfforts.length>0
  });
  if(out.length>=80)break;
 }
 return out;
}
function parseAgyModelCatalog(rawOut){
 if(typeof rawOut!=='string'||!rawOut)return {models:[],modelCatalog:[]};
 const models=[],modelCatalog=[],seen=new Set();
 for(const line of rawOut.split(/\r?\n/)){
  const cleaned=line.trim().replace(/^[-*]\s*/,'');
  if(!cleaned||/^models?$|^fetching |^available /i.test(cleaned))continue;
  const parts=cleaned.split(/\t| {2,}/).map(s=>s.trim()).filter(Boolean);
  const id=parts[0];
  if(!id||!validName(id)||seen.has(id))continue;
  seen.add(id);
  const displayName=parts[1]?sanitizeText(parts[1],120):id;
  const parsed=MF.parseAgyModelId(id);
  models.push(id);
  modelCatalog.push({
   id,
   displayName,
   familyId:parsed.familyId,
   embeddedEffort:parsed.embeddedEffort,
   isOrchestrator:parsed.isOrchestrator,
   workerEligible:parsed.workerEligible,
   supportsEffort:parsed.supportsEffort,
   providerFamily:parsed.providerFamily
  });
  if(models.length>=80)break;
 }
 return {models,modelCatalog};
}
const PENDING_STALE_MS=7*86400000;
function pendingTracker(){
 const {ensure,home}=require('./ledger.cjs');
 const dir=home(),file=path.join(dir,'pending-evaluation.json');
 const entries=new Map();
 if(ensure(dir,false)){
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(st){
   if(!st.isFile())throw Error('待评估记录路径无效。');
   for(const [key,value] of JSON.parse(fs.readFileSync(file,'utf8'))){
    if(typeof key!=='string'||!Number.isFinite(Date.parse(value?.firstSeenAt))||
       !Number.isSafeInteger(value.seenCount)||value.seenCount<1)throw Error('待评估记录无效。');
    entries.set(key,value);
   }
  }
 }
 function save(){
  ensure(dir,true);
  const tmp=file+'.'+require('node:crypto').randomUUID();
  fs.writeFileSync(tmp,JSON.stringify([...entries]),{flag:'wx',mode:0o600,flush:true});
  try{fs.renameSync(tmp,file)}catch(err){fs.unlinkSync(tmp);throw err}
 }
 return {entries,save};
}
function touchPending(tracker,key,nowMs){
 const prev=tracker.get(key);
 const entry={firstSeenAt:prev?prev.firstSeenAt:new Date(nowMs).toISOString(),seenCount:prev?prev.seenCount+1:1};
 tracker.set(key,entry);
 return {...entry,stale:Math.max(0,nowMs-Date.parse(entry.firstSeenAt))>PENDING_STALE_MS};
}
function detectPendingEvaluation({codex,agy,dsh,mcode,agentRoot=process.env.ROUTELAB_AGENT_ROOT||'',scanAgentRoot=Boolean((agentRoot||process.env.ROUTELAB_AGENT_ROOT)&&!process.env.ROUTELAB_IN_PROBE),seenMap,nowMs=Date.now()}={}){
 let tracker;
 function touch(key){
  if(seenMap===null)return {};
  if(seenMap===undefined)tracker??=pendingTracker();
  return touchPending(seenMap??tracker.entries,key,nowMs);
 }
 let reg=null;
 try{reg=MF.loadModelRegistry()}catch{}
 const retiredSet=new Set(reg?.retired||[]);
 const familyMap=new Map(Object.entries(reg?.families||{}));
 const nonAtomic=reg?.nonAtomicPatterns||['orchestrator'];
 const isNonAtomic=id=>nonAtomic.some(p=>String(id||'').toLowerCase().includes(String(p).toLowerCase()));
 const pendingModels=[];
 const seenModel=new Set();
 for(const [poolId,src,isAgy] of [['codex',codex,false],['agy',agy,true],['dsh',dsh,false],['mcode',mcode,false]]){
  for(const rawId of Array.isArray(src?.models)?src.models:[]){
   if(!validName(rawId)||!rawId.trim()||MF.isForbiddenKey(rawId))continue;
   const famId=isAgy?MF.parseAgyModelId(rawId).familyId:rawId;
   if(retiredSet.has(rawId)||retiredSet.has(famId)||isNonAtomic(rawId))continue;
   if(!familyMap.has(famId)){
    const key=poolId+':'+famId;
    if(!seenModel.has(key)){
     seenModel.add(key);
     const meta=touch('model:'+key);
     pendingModels.push({poolId,modelId:rawId,familyId:famId,...meta});
    }
   }
  }
 }
 const pendingClis=[];
 if(scanAgentRoot&&agentRoot){
  try{
   const knownTokens=new Set(A.all().flatMap(a=>[a.id,a.cli,a.name]).filter(Boolean).map(x=>x.toLowerCase()));
   for(const extra of ['alma','autoloop','agent-browser','deepseek-harness','git','minimax-code','mcode','claude','gemini','node','npm','pnpm','uv','python']){
    knownTokens.add(extra);
   }
   if(fs.existsSync(agentRoot)){
    for(const entry of fs.readdirSync(agentRoot,{withFileTypes:true})){
     const name=entry.name.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/i,'');
     if(!name||knownTokens.has(name)||name.startsWith('.'))continue;
     if(entry.isDirectory()||/\.(exe|cmd|bat)$/i.test(entry.name)){
      const meta=touch('cli:'+entry.name);
      pendingClis.push({name:entry.name,source:'local_agent_dir',disposition:'pending_evaluation',...meta});
     }
    }
   }
  }catch{}
 }
 tracker?.save();
 return {models:pendingModels.slice(0,40),clis:pendingClis.slice(0,20)};
}
const validName=x=>typeof x==='string'&&x.length<=120&&/^[\p{L}\p{M}\p{N}_ .:/+@()&,–\[\]-]+$/u.test(x);
const unique=xs=>[...new Set(xs.filter(validName))].slice(0,80);
const pct=x=>Number.isFinite(x)&&x>=0&&x<=100;
const count=x=>Number.isSafeInteger(x)&&x>=0?x:null;
const now=()=>new Date().toISOString();
function inventory(){
 const paths={},agents=[],seen=new Set();
 const list=[...A.all().filter(a=>a.cli).map(({name,cli})=>({name,cli})),{name:'Ollama',cli:'ollama'},{name:'LM Studio',cli:'lms'}];
 for(const {name,cli} of list){
  if(seen.has(cli))continue;seen.add(cli);
  if((paths[cli]=executable(cli)))agents.push(name);
 }
 return {paths,agents};
}
function warn(provider,state,httpStatus){
 // No exception messages, response bodies, account names, paths, URLs or credentials on stderr.
 console.error('[RouteLab] '+provider+' · '+([401,403].includes(httpStatus)?'HTTP '+httpStatus:labels[state]||'查询未成功'));
}
function httpCode(text){
 const match=String(text).match(/\b(?:HTTP(?:\/\d(?:\.\d)?)?|http[_ ]?status|status(?: code)?)\s*[:=]?\s*(401|403)\b/i);
 return match?Number(match[1]):null;
}
function classify(error,text=''){
 if(/NODE_MODULE_VERSION|ERR_DLOPEN_FAILED|compiled against a different Node\.js version/i.test(text+' '+(error?.code||'')))return 'native_module_mismatch';
 if(httpCode(text))return 'login';
 if(error?.killed||error?.name==='TimeoutError'||/TIMEOUT|TIMEDOUT/.test(error?.code||error?.cause?.code||'')||/\btimeout\b|timed out/i.test(text))return 'timeout';
 if(/\b401\b|unauthori[sz]ed|sign in|not logged in|login required|authentication required|not authenticated|waiting for authentication/i.test(text))return 'login';
 if(/\b429\b|too many requests|rate limit exceeded/i.test(text))return 'limited';
 if(error?.name==='SyntaxError')return 'invalid';
 if(/EPERM|EACCES|ENOENT|EINVAL/.test(error?.code))return 'launch';
 return 'network';
}
async function run(file,args,timeout=4000,signal){
 signal?.throwIfAborted();
 const entry=resolveCli(file);
 if(!entry)return {ok:false,out:'',help:'',error:'launch'};
 return new Promise(resolve=>{
  execFile(entry.file,[...entry.args,...args],{cwd:os.homedir(),windowsHide:true,timeout,signal,env:childEnv(),maxBuffer:1024*1024},(error,out,err)=>{
    const diagnostic=(err+out).slice(0,8192),httpStatus=httpCode(diagnostic);
    const reason=error||httpStatus?classify(error,diagnostic):null;
    if(reason&&!signal?.aborted)warn('agy '+(args[0]==='-p'?'/usage':args[0]),reason);
    resolve({ok:!error,out,auth:reason==='login'||/login required|authentication required|not authenticated|waiting for authentication/i.test(err+out),
     error:reason,httpStatus,help:args[0]==='--help'?out+err:''});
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
  models:unique((Array.isArray(models?.data)?models.data:[]).map(m=>m?.model)),
  modelCatalog:normalizeCodexCatalog(models?.data),windows,
  lifetimeTokens:count(usage?.summary?.lifetimeTokens),source:'Codex app-server'};
}
function abiMismatch(file,abi=process.versions.modules){
 try{
  const target=resolveCli(file);
  return Boolean(target&&require('./doctor.cjs').checkAbi(target,abi)==='native_module_mismatch');
 }catch{return false}
}
function readCodex(file,signal){
 signal?.throwIfAborted();
 if(!file||process.env.ROUTELAB_IN_PROBE)return Promise.resolve({...codexResult(),state:file?'unknown':'missing'});
 if(abiMismatch(file))return Promise.resolve({...codexResult(),state:'native_module_mismatch',...probeDetails({state:'native_module_mismatch'})});
 return new Promise(resolve=>{
  const entry=resolveCli(file);
  if(!entry)return resolve({...codexResult(),state:'launch',runtimeError:'launch_failed'});
  const proc=spawn(entry.file,[...entry.args,'app-server','--stdio'],{cwd:os.homedir(),env:childEnv(),windowsHide:true,stdio:['pipe','pipe','pipe']});
  const results={};
  let stderr=Buffer.alloc(0),httpStatus=null;
  proc.stderr?.on('data',chunk=>{
   if(stderr.length<8192)stderr=Buffer.concat([stderr,Buffer.from(chunk).subarray(0,8192-stderr.length)]);
  });
  let settled=false;
  // Allow for slow quota reads without extending the worker time limit.
  const timer=setTimeout(()=>finish('timeout'),14000);
  const cancel=()=>finish();
  signal?.addEventListener('abort',cancel,{once:true});
  function finish(reason){
    if(settled)return;
    settled=true;clearTimeout(timer);signal?.removeEventListener('abort',cancel);
    proc.stdin.end();proc.kill();
    const result=codexResult(results[2],results[4],results[3]);
    const diagnostic=stderr.toString('utf8');
    stderr=Buffer.alloc(0);
    if(!results[2]&&diagnostic){
     const kind=classify(null,diagnostic);
     if(kind!=='network')reason=kind;
     httpStatus??=httpCode(diagnostic);
    }
    if(reason)warn('Codex',reason);
    if(!results[2]&&reason)result.state=reason;
    if(results[2]&&result.state==='unknown')warn('Codex','invalid');
    resolve({...result,...probeDetails({...result,httpStatus})});
  }
  proc.on('error',e=>finish(classify(e)));proc.on('close',()=>finish('launch'));proc.stdin.on('error',()=>{ /* close drains buffered diagnostics */ });
  function send(id,method,params){proc.stdin.write(JSON.stringify({id,method,params})+'\n')}
  createInterface({input:proc.stdout}).on('line',line=>{
   if(settled)return;
   let msg;try{msg=JSON.parse(line)}catch{return}
   if(!msg)return;
   if(msg.error&&[1,2,3,4].includes(msg.id)){
    httpStatus=httpCode(msg.error.message);
    const reason=classify(null,String(msg.error.code)+' '+String(msg.error.message));
    if(msg.id<=2)return finish(reason);
    warn('Codex',reason);
   }
   if(msg.id===1){
    send(undefined,'initialized');
    send(2,'account/rateLimits/read',{excludeResetCreditDetails:true});
    send(3,'model/list',{limit:80});send(4,'account/usage/read',{});
   }else if([2,3,4].includes(msg.id)){
    results[msg.id]=msg.result??null;
    if(Object.keys(results).length===3)finish();
   }
  });
  send(1,'initialize',{clientInfo:{name:'routelab',version}});
 });
}
function resetAt(value,now=Date.now()){
 const raw=String(value||'').trim().replace(/^(?:resets?\s+(?:at|in)|in)\s+/i,'');
 if(!raw)return null;
 const units=raw.replace(/([a-z天时钟秒])\s*[,，]\s*(?=\d)/gi,'$1 ');
 const duration=/^(?:(\d+)\s*(?:d(?:ays?)?|天)\s*)?(?:(\d+)\s*(?:h(?:rs?|ours?)?|小时)\s*)?(?:(\d+)\s*(?:m(?:in(?:ute)?s?)?|分钟)\s*)?(?:(\d+)\s*(?:s(?:ec(?:ond)?s?)?|秒))?$/i.exec(units);
 if(duration){
  const [,d=0,h=0,m=0,s=0]=duration,ms=(((+d*24 + +h)*60 + +m)*60 + +s)*1000;
  return ms<=31*86400000?new Date(now+ms).toISOString():null;
 }
 const clock=/^(\d{1,2}):(\d\d)(?::(\d\d))?$/.exec(raw);
 if(clock&&+clock[1]<24&&+clock[2]<60&&+(clock[3]||0)<60){
  const d=new Date(now);d.setHours(+clock[1],+clock[2],+(clock[3]||0),0);
  if(d.getTime()<=now)d.setDate(d.getDate()+1);
  return d.toISOString();
 }
 // Restrict Date.parse to full dates so plain counts are never parsed as a year.
 const date=raw.replace(/[年月]/g,'/').replace(/日/g,' ').replace(/\s+/g,' ');
 if(!/\d{4}/.test(date)||!/\d[:./-]|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)/i.test(date))return null;
 const ts=Date.parse(date);
 return Number.isFinite(ts)&&ts>0?new Date(ts).toISOString():null;
}
function parseAgy(text,group=process.env.ROUTELAB_AGY_GROUP,now=Date.now()){
 const rows=[];
 for(const line of text.split(/\r?\n/)){
  const [model,label,left,...when]=line.trim().split(/\t| {2,}|\s*\|\s*/).map(x=>x.trim());
  const v=/^(\d+(?:\.\d+)?)\s*%$/.exec(left);
  const minutes=/five[\s-]*hour|\b5\s*h|5\s*小时/i.test(label)?300:/week|7\s*d|周/i.test(label)?10080:0;
  if(!minutes||!v||!pct(+v[1])||!validName(model)||/\bused\b|已用/i.test(label))continue;
  rows.push({group:model,minutes,remaining:+v[1],reset:resetAt(when.join(' '),now)});
 }
 return agyWindows(rows,group,text);
}
function agyWindows(rows,group,text,allowSingle=true){
 const groups=unique(rows.map(w=>w.group));
 const preferred=Array.isArray(group)?group:group?[group]:[];
 const aliases=preferred.map(g=>String(g).trim().toLowerCase());
 const gemini=groups.filter(g=>/\bgemini\b/i.test(g));
 const selectedGroup=aliases.length?aliases.map(g=>groups.find(x=>x.toLowerCase()===g)).find(Boolean):
   groups.find(g=>/^gemini models$/i.test(g))||(gemini.length===1?gemini[0]:allowSingle&&groups.length===1?groups[0]:null);
 const windows=rows.filter(w=>w.group===selectedGroup);
 const plan=/\bPAYG\b|pay[- ]as[- ]you[- ]go/i.test(text)?'payg':/workspace team|(?:plan|tier)\s*:\s*team\b/i.test(text)?'team':
  windows.length===2?'personal-window':'unknown';
 return {groups,plan,selectedGroup:selectedGroup||null,windows,groupWindows:rows,
   state:windows.length===2&&new Set(windows.map(w=>w.minutes)).size===2?'ok':rows.length?'partial':'unknown'};
}
// The structured command may also echo a text table and session metadata.
// Only use explicit group buckets. Any malformed group invalidates the snapshot.
function parseAgyJson(text,group=process.env.ROUTELAB_AGY_GROUP,now=Date.now()){
 const invalid={state:'invalid',groups:[],windows:[],groupWindows:[],selectedGroup:null,plan:'unknown'};
 let root;try{root=JSON.parse(text)}catch{return invalid}
 const record=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
 const active=x=>record(x)&&['disabled','is_disabled','isDisabled'].every(k=>!Object.hasOwn(x,k)||x[k]===false)
   &&['enabled','is_enabled','isEnabled'].every(k=>!Object.hasOwn(x,k)||x[k]===true);
 if(!active(root)||root.error!=null||root.status!==undefined&&root.status!=='SUCCESS'||
    [root.num_turns,root.numTurns].some(n=>n!==undefined&&n!==0))return invalid;
 let data=root;
 if(Object.hasOwn(root,'command')){
  if(root.status!=='SUCCESS'||(root.num_turns??root.numTurns)!==0||root.command?.name!=='usage'||
     !active(root.command)||!active(root.command.data)||Object.hasOwn(root,'groups'))return invalid;
  data=root.command.data;
 }
 if(!Array.isArray(data.groups)||!data.groups.length||data.groups.length>80)return invalid;
 const rows=[],names=new Set(),hints=[];
 // Plan hints can veto execution, never supply quota values or enter the result.
 const hint=x=>{
  for(const v of [x.plan,x.tier,x.planType,x.plan_type])if(typeof v==='string')hints.push('plan: '+v);
  for(const v of [x.name,x.description,x.response])if(typeof v==='string')hints.push(v);
 };
 hint(root);if(data!==root){hint(root.command);hint(data)}
 for(const g of data.groups){
  if(!active(g)||!validName(g.name)||/[@:/]/.test(g.name)||!Array.isArray(g.buckets)||!g.buckets.length||g.buckets.length>2)return invalid;
  const name=g.name.trim(),key=name.toLowerCase().replace(/\s+/g,' ');
  if(!name||names.has(key))return invalid;
  names.add(key);hint(g);
  const seen=new Set();
  for(const b of g.buckets){
   if(!active(b)||('remaining_fraction' in b&&'remainingFraction' in b)||('reset_time' in b&&'resetTime' in b))return invalid;
   const minutes=b.window==='5h'?300:b.window==='weekly'?10080:0;
   const fraction='remaining_fraction' in b?b.remaining_fraction:b.remainingFraction;
   if(!minutes||seen.has(minutes)||!Number.isFinite(fraction)||fraction<0||fraction>1)return invalid;
   seen.add(minutes);hint(b);
   const raw='reset_time' in b?b.reset_time:b.resetTime;
   let reset=null;
   if(raw!==undefined){
    if(typeof raw!=='string'||!/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(raw))return invalid;
    const ts=Date.parse(raw),day=raw.slice(0,10);
    if(!Number.isFinite(ts)||ts<=now||new Date(day).toISOString().slice(0,10)!==day)return invalid;
    reset=new Date(ts).toISOString();
   }
   // Correct exact whole percentages such as 0.29 without rounding sub-percent values up.
   const percent=fraction*100,whole=Math.round(percent);
   rows.push({group:name,minutes,remaining:fraction===whole/100?whole:percent,reset});
  }
 }
 return agyWindows(rows,group,hints.join('\n'),false);
}
function agyCapabilities(help,version){
 const command=name=>new RegExp('^[ \\t]*'+name+'(?:[ \\t]|$)','im').test(help);
 const [major,minor,patch]=version.split('.').map(Number);
 // Headless slash support must also be advertised. Never send a fallback prompt on unknown major releases.
 const usage=command('usage');
 const usageJson=usage&&(major>1||major===1&&(minor>5||minor===5&&patch>=22));
 const compat=major===1&&minor===5&&patch>=12;
 const slash=compat&&/--print\b/.test(help)&&/--output-format\b/.test(help)&&/--disable-slash-commands\b|\/usage\b/i.test(help);
 return {structured:['--input-format','--output-format','--json-schema','--disable-slash-commands','--settings','--sandbox'].every(x=>help.includes(x)),usage,usageJson,models:command('models'),slash,model:/--model\b/.test(help),effort:/--effort\b/.test(help),xhigh:/--effort\b[^\n\r]*\bxhigh\b/i.test(help)};
}
async function readAgy(file,runCli=run){
 const r=await queryAgy(file,runCli);
 const account=r.state==='login'?'login-required':r.catalogError==='login'?'check-account':
  r.state==='ok'?'signed-in':'unknown';
 const hints=[];
 if(r.state==='login'||r.catalogError==='login')hints.push('请核对 agy 登录状态与桌面端账号，额度和目录可能来自不同会话。');
 else if(r.state==='unsupported')hints.push('当前 CLI 没有可核验的额度入口，请检查是否支持 agy usage。');
 else if(r.state==='ok'&&(!r.models.length||!r.capabilities?.model||!r.capabilities.structured))
  hints.push('额度可见，自动执行所需的模型目录或结构化能力尚未确认。');
 return {plan:'unknown',...r,...probeDetails(r),account,hints};
}
async function queryAgy(file,runCli){
 const info={state:'missing',models:[],groups:[],windows:[],source:'agy CLI'};
 if(!file)return info;
 if(abiMismatch(file))return {...info,state:'native_module_mismatch',...probeDetails({state:'native_module_mismatch'})};
 const [ver,help]=await Promise.all([runCli(file,['--version']),runCli(file,['--help'])]);
 info.version=ver.out.match(/\d+\.\d+\.\d+/)?.[0]||'未知';
 const caps=info.capabilities=agyCapabilities(help.help,info.version);
 // Modern usage is a dedicated read-only command. Keep its network wait off
 // the models critical path. The legacy slash command still needs proof first.
 const [models,direct]=await Promise.all([
  caps.models?runCli(file,['models'],12000):null,
  caps.usage?runCli(file,caps.usageJson?['usage','--json']:['usage'],16000):null
 ]);
 if(models?.auth||models&&!models.ok)info.catalogError=models.auth?'login':models.error||'unknown';
 if(models?.auth&&!direct)return {...info,httpStatus:models.httpStatus,state:'login'};
 const parsedCatalog=parseAgyModelCatalog(models?.ok&&!models.auth?models.out:'');
 info.models=parsedCatalog.models;
 info.modelCatalog=parsedCatalog.modelCatalog;
 const legacy=!caps.usage&&caps.slash&&models?.ok&&info.models.length;
 if(!caps.usage&&!legacy)return {...info,state:models?.error||help.error||'unsupported'};
 info.source=legacy?'agy /usage':caps.usageJson?'agy usage --json':'agy usage';
 const quota=legacy?await runCli(file,['-p','/usage','--output-format','json'],11500):direct;
 if(!quota.ok||quota.auth)return {...info,httpStatus:quota.httpStatus,state:quota.auth?'login':quota.error||'unknown'};
 let text=quota.out;
 if(legacy){
  let x;try{x=JSON.parse(text)}catch{}
  if(x?.command?.name!=='usage'||x.status!=='SUCCESS'||x.num_turns!==0||typeof x.response!=='string'){
   warn('agy','invalid');return {...info,state:'invalid'};
  }
  text=x.response;
 }
 const parsed=caps.usageJson?parseAgyJson(text):parseAgy(text);
 if(parsed.state==='unknown'||parsed.state==='invalid'){warn('agy','invalid');parsed.state='invalid'}
 return {...info,...parsed};
}
async function json(url,headers={},timeout=2500,label,check=x=>x!==null&&typeof x==='object',signal){
 let state='invalid',httpStatus;
 try{
  const r=await fetch(url,{headers,redirect:'error',signal:signal?AbortSignal.any([signal,AbortSignal.timeout(timeout)]):AbortSignal.timeout(timeout)});
  if(r.ok){
   const data=await r.json();
   if(check(data))return {data};
  }else if([401,403].includes(r.status)){state='login';httpStatus=r.status}
  else state=r.status===429?'limited':r.status===402&&label==='DeepSeek balance'?'blocked':'http';
 }catch(e){state=classify(e)}
 if(label&&!signal?.aborted)warn(label,state,httpStatus);
 return {error:state,...(httpStatus?{httpStatus}:{})};
}
function balance(payload){
 if(payload?.is_available===false)return {state:'blocked',cents:0};
 if(payload?.is_available!==true||!Array.isArray(payload.balance_infos))return {state:'unknown'};
 const balances=[];
 for(const row of payload.balance_infos){
  if(!['CNY','USD'].includes(row?.currency))continue;
  const m=/^(\d{1,10})(?:\.(\d+))?$/.exec(String(row.total_balance));
  if(!m||balances.some(b=>b.currency===row.currency))return {state:'unknown'};
  balances.push({currency:row.currency,cents:Number(m[1])*100+Number(((m[2]||'')+'00').slice(0,2))});
 }
 const cny=balances.find(b=>b.currency==='CNY');
 return cny?{state:'ok',balances,cents:cny.cents}:{state:'currency',balances};
}
async function deepseek(signal){
 const key=process.env.DEEPSEEK_API_KEY;
 if(!key)return {state:'noKey',models:[]};
 const headers={Authorization:'Bearer '+key};
 const [b,m]=await Promise.all([
  json('https://api.deepseek.com/user/balance',headers,4800,'DeepSeek balance',undefined,signal),
  json('https://api.deepseek.com/models',headers,4800,'DeepSeek models',x=>Array.isArray(x?.data),signal)]);
 const amount=b.error==='blocked'?{state:'blocked',cents:0}:b.error?{state:b.error}:balance(b.data);
 if(amount.state==='unknown'){warn('DeepSeek balance','invalid');amount.state='invalid'}
 return {...amount,...probeDetails({state:amount.state,httpStatus:b.httpStatus??m.httpStatus}),models:unique((m.data?.data||[]).map(t=>t?.id)),...(m.error?{catalogError:m.error}:{})};
}
async function alma(signal){
 const base='http://127.0.0.1:23001/api/';
 const health=await json(base+'health',{},1100,undefined,x=>x?.status==='ok',signal);
 if(!health.data)return {online:false,state:health.error,models:[],usage:[]};
 const [m,u]=await Promise.all([
   json(base+'models',{},2500,'Alma models',x=>Array.isArray(x?.data),signal),
   json(base+'usage/stats?period=month',{},2500,'Alma usage',x=>Array.isArray(x?.byModel),signal)]);
 return {online:true,state:m.error||u.error||'ok',models:unique((m.data?.data||[]).map(t=>t?.id)),
  usage:(u.data?.byModel||[]).filter(t=>t?.providerId==='deepseek'&&validName(t.modelId)&&count(t.totalTokens)!==null)
  .map(t=>({model:t.modelId,tokens:t.totalTokens,cached:count(t.cachedTokens)}))};
}
// No supported login-status command in the current DSH CLI. Never inspect its credential store.
// An operator attests to login separately and may pin a matching official balance key.
function dshIdentity(env){
 const loginState=env.ROUTELAB_DSH_LOGIN_CONFIRMED==='1'?'operator_confirmed':'unverified';
 const key=env.DEEPSEEK_API_KEY;
 const bound=loginState==='operator_confirmed'&&(env.ROUTELAB_DSH_PROVIDER||'deepseek-official')==='deepseek-official'&&
  key?.trim()&&env.ROUTELAB_DSH_WALLET_KEY_SHA256===require('node:crypto').createHash('sha256').update(key).digest('hex');
 return {loginState,walletBinding:bound?'operator_confirmed':'unbound'};
}
// Capability flags prove argument support only. A current, fingerprint-bound
// one-shot receipt must exist for the specific model used by the scheduler.
// Raw receipts remain local. A redacted summary is usable only when it matches
// the shipped verification report for this exact model and adapter.
function verifiedProbeUsage(id,f){
 const v=f.verification,p=v.probeSummary;
 if(!Object.hasOwn(p,'usageBounds')){
  return Number.isSafeInteger(p.outputTokens)&&p.outputTokens>0&&p.outputTokens<=128&&
   Number.isSafeInteger(p.totalTokens)&&p.totalTokens>=p.outputTokens;
 }
 const {isDeepStrictEqual}=require('node:util');
 if(p.verifyRuleVersion!=='strict-1shot-v2'||v.stage!=='graduated'||
    Object.hasOwn(p,'outputTokens')||Object.hasOwn(p,'totalTokens')||
    !isDeepStrictEqual(p.usageBounds,{outputMin:1,outputMax:128,totalMin:128}))return false;
 try{
  const report=require('./reports/wave2-13models-reverify.json');
  const records=report.models.filter(m=>m.familyId===id);
  const row=records[0];
  return records.length===1&&report.verifyRuleVersion===p.verifyRuleVersion&&
   row.pool===f.pool&&row.adapterId===f.adapterId&&row.vendor===f.vendor&&row.slot===f.slot&&
   row.status===f.status&&row.verificationStatus===v.status&&row.stage===v.stage&&
   row.adapterFingerprint===v.adapterFingerprint&&row.verifiedAt===v.verifiedAt&&
   isDeepStrictEqual(row.probeSummary,p);
 }catch{return false}
}

function verifiedLedgerModels(adapter,env=process.env){
 if(adapter.id==='mcode'&&(env.ROUTELAB_MCODE_PROVIDER||'minimax')!=='minimax')return new Set();
 if(adapter.id==='dsh'&&(env.ROUTELAB_DSH_PROVIDER||'deepseek-official')!=='deepseek-official')return new Set();
 let reg;
 try{reg=MF.loadModelRegistry(env.ROUTELAB_MODEL_REGISTRY)}catch{return new Set()}
 const fp=A.computeAdapterFingerprint(adapter.id);
 const ids=new Set([...adapter.models,...Object.keys(reg?.families||{})]);
 for(const id of ids){
  const f=reg?.families?.[id],v=f?.verification,p=v?.probeSummary;
  if(!A.matchesRegistryIdentity(adapter.id,id,f)||reg.retired?.includes(id)||f.status!=='active'||f.belowBar||
     v?.status!=='verified'||v.adapterFingerprint!==fp||p?.mode!=='verify_model_1shot'||
     !verifiedProbeUsage(id,f)||
     !['official_receipt','completed_responses'].includes(p.usageSource)||
     !A.validateAdapterContract(adapter.id,id,f.defaultEffort).ok)ids.delete(id);
 }
 return ids;
}

async function ledgerCatalog(adapter,file,runCli,help,env){
 const verified=verifiedLedgerModels(adapter,env);
 const command=/^\s*models\b/im.test(help)?['models']:/--list-models\b/.test(help)?['--list-models']:null;
 if(!command)return {models:[...verified],catalogSource:'registry',receipt:verified.size>0};
 // Once a directory is advertised, an empty/error result must never bring
 // back an old local model. Unknown IDs remain visible for fact collection.
 const result=await runCli(file,[...command,'--json'],5000);
 if(!result.ok||result.auth)return {models:[],receipt:false,httpStatus:result.httpStatus,catalogError:result.auth?'login':result.error||'unknown'};
 try{
  const raw=JSON.parse(result.out),rows=Array.isArray(raw)?raw:raw.models??raw.data;
  const models=unique(rows.filter(r=>!r?.hidden&&!r?.retired).map(r=>typeof r==='string'?r:r?.id??r?.model)
   .map(m=>adapter.id==='mcode'&&typeof m==='string'?m.replace(/^minimax\//i,''):m)
   .filter(m=>m&&!MF.isForbiddenKey(m)));
  return {models,catalogSource:'dynamic',receipt:models.some(m=>verified.has(m))};
 }catch{return {models:[],receipt:false,catalogError:'invalid'}}
}
function probeDetails(r){
 const runtimeError=({timeout:'probe_timeout',launch:'launch_failed',native_module_mismatch:'native_module_mismatch'})[r.state];
 if(runtimeError)return {runtimeError};
 if([401,403].includes(r.httpStatus))return {loginState:'auth_http_error',httpStatus:r.httpStatus};
 if(r.loginState)return {loginState:r.loginState};
 if(r.state==='login')return {loginState:'login_required'};
 if(r.state==='ok'&&r.quotaMode!=='ledger')return {loginState:'signed_in'};
 return {};
}
function probeFailure(info,results){
 for(const r of results){
  if(r.ok&&!r.error&&!r.auth&&!r.httpStatus)continue;
  const kind=r.error||(!r.ok?classify(null,r.out??''):null);
  const httpStatus=r.httpStatus??(!r.ok?httpCode(r.out):null);
  if(['native_module_mismatch','timeout','launch'].includes(kind))return {...info,state:kind,...probeDetails({state:kind})};
  if(httpStatus||r.auth||kind==='login')return {...info,cliReady:info.capabilities.structured,state:'login',...probeDetails({state:'login',httpStatus})};
 }
}
async function readDsh(file,runCli=run,env=process.env){
 const adapter=A.get('dsh');
 const info={state:'missing',models:[],quotaMode:'ledger',capabilities:{},source:'dsh CLI',
  cliReady:false,loginState:'unverified',walletBinding:'unbound'};
 if(!file||env.ROUTELAB_IN_PROBE)return {...info,state:file?'unknown':'missing'};
 if(abiMismatch(file))return {...info,state:'native_module_mismatch',...probeDetails({state:'native_module_mismatch'})};
 const [ver,rootHelp,headlessHelp]=await Promise.all([
  runCli(file,['--version'],4000),
  runCli(file,['--help'],4000),
  runCli(file,['--profile','headless','--help'],6000)
 ]);
 info.version=ver.out.match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0]||'未知';
 const hText=(headlessHelp.help||headlessHelp.out||'')+'\n'+(rootHelp.help||rootHelp.out||'');
 const caps=info.capabilities={
  headless:/headless/i.test(hText),
  json:/--json\b/.test(hText),
  patch:/--patch\b/.test(hText),
  model:true,
  structured:/headless/i.test(hText)&&/--json\b/.test(hText)&&/--patch\b/.test(hText)
 };
 const failure=probeFailure(info,[ver,rootHelp,headlessHelp]);
 if(failure)return failure;
 if(!caps.structured||!headlessHelp.ok)return {...info,state:headlessHelp.error||rootHelp.error||'unsupported'};
 const {receipt,...catalog}=await ledgerCatalog(adapter,file,runCli,hText,env);
 Object.assign(info,catalog);
 if(info.catalogError==='login')return {...info,state:'login',...probeDetails({state:'login',httpStatus:info.httpStatus})};
 info.protocolCheck={headless:Boolean(caps.headless),disableToolsVerified:Boolean(caps.patch),officialUsageReceipt:receipt};
 const identity=dshIdentity(env);
 return {...info,...identity,cliReady:true,state:identity.loginState==='operator_confirmed'?'ok':'login'};
}
// Operator attests to MiniMax login/API key separately. Never inspect ~/.minimax credential files.
function mcodeIdentity(env){
 return {loginState:env.ROUTELAB_MCODE_LOGIN_CONFIRMED==='1'?'operator_confirmed':'unverified'};
}
async function readMcode(file,runCli=run,env=process.env){
 const adapter=A.get('mcode');
 const info={state:'missing',models:[],quotaMode:'ledger',capabilities:{},source:'mcode CLI',
  cliReady:false,loginState:'unverified'};
 if(!file||env.ROUTELAB_IN_PROBE)return {...info,state:file?'unknown':'missing'};
 if(abiMismatch(file))return {...info,state:'native_module_mismatch',...probeDetails({state:'native_module_mismatch'})};
 const [ver,rootHelp,execHelp]=await Promise.all([
  runCli(file,['--version'],4000),
  runCli(file,['--help'],4000),
  runCli(file,['exec','--help'],6000)
 ]);
 info.version=ver.out.match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0]||'未知';
 const hText=(execHelp.help||execHelp.out||'');
 const caps=info.capabilities={
  headless:/--input\b/.test(hText)&&/--output-format\b/.test(hText),
  lightweight:/--mode\b/.test(hText),
  noPtc:/--no-ptc\b/.test(hText),
  maxSteps:/--max-steps\b/.test(hText),
  schema:/--output-schema\b/.test(hText),
  effort:/--effort\b/.test(hText),
  model:/--model\b/.test(hText)
 };
 caps.structured=Boolean(caps.headless&&caps.lightweight&&caps.noPtc&&caps.schema&&caps.model);
 const failure=probeFailure(info,[ver,rootHelp,execHelp]);
 if(failure)return failure;
 if(!caps.structured||!execHelp.ok)return {...info,state:execHelp.error||'unsupported'};
 const catalogHelp=(rootHelp.help||rootHelp.out||'')+'\n'+hText;
 const {receipt,...catalog}=await ledgerCatalog(adapter,file,runCli,catalogHelp,env);
 Object.assign(info,catalog);
 if(info.catalogError==='login')return {...info,state:'login',...probeDetails({state:'login',httpStatus:info.httpStatus})};
 info.protocolCheck={
  headless:Boolean(caps.headless),
  disableToolsVerified:Boolean(caps.lightweight&&caps.noPtc),
  officialUsageReceipt:receipt
 };
 const identity=mcodeIdentity(env);
 return {...info,...identity,cliReady:true,state:identity.loginState==='operator_confirmed'?'ok':'login'};
}
async function readLedgerCli(adapter,file,runCli=run){
 const info={state:'missing',models:[],quotaMode:'ledger',capabilities:{},source:adapter.cli+' CLI'};
 if(!file)return {...info,detected:false,integrationPolicy:adapter.admissionMode};
 if(adapter.admissionMode==='probe_only')return {...info,detected:true,integrationPolicy:'probe_only',state:'probe_only',admissionMode:'probe_only',cliReady:false};
 if(!file||process.env.ROUTELAB_IN_PROBE)return {...info,state:file?'unknown':'missing'};
 if(abiMismatch(file))return {...info,state:'native_module_mismatch',...probeDetails({state:'native_module_mismatch'})};
 if(typeof adapter.probe==='function')return adapter.probe(file,runCli);
 const [ver,help]=await Promise.all([runCli(file,['--version'],4000),runCli(file,['--help'],4000)]);
 info.version=ver.out.match(/\d+\.\d+\.\d+(?:-[\w.]+)?/)?.[0]||'未知';
 const structured=!help.error;
 info.capabilities={model:true,structured};
 if(!structured)return {...info,state:help.error||'unsupported'};
 return {...info,state:'ok',models:[...adapter.models]};
}
async function scan(signal,{includeAlma=false}={}){
 signal?.throwIfAborted();
 refreshPath();
 const start=Date.now(),{paths,agents}=inventory();
 const safe=(label,promise,fallback)=>promise.catch(e=>{
   signal?.throwIfAborted();
   const state=classify(e);warn(label,state);return {...fallback,state};
 });
 const runner=(file,args,ms)=>run(file,args,ms,signal);
 const ledgerAdapters=A.all().filter(a=>a.cli&&a.quotaMode==='ledger');
 const [codex,agy,ds,host,ollama,lm,...ledgerResults]=await Promise.all([
  safe('Codex',readCodex(paths.codex,signal),codexResult()),
  safe('agy',readAgy(paths.agy,runner),{models:[],windows:[],groups:[]}),
  safe('DeepSeek',deepseek(signal),{models:[]}),
  includeAlma?safe('Alma',alma(signal),{online:false,models:[],usage:[]}):null,
  json('http://127.0.0.1:11434/api/tags',{},850,undefined,x=>Array.isArray(x?.models),signal),
  json('http://127.0.0.1:1234/v1/models',{},850,undefined,x=>Array.isArray(x?.data),signal),
  ...ledgerAdapters.map(a=>safe(a.name,a.id==='dsh'?readDsh(paths[a.cli],runner):a.id==='mcode'?readMcode(paths[a.cli],runner):readLedgerCli(a,paths[a.cli],runner),
   {models:[],quotaMode:'ledger',capabilities:{},source:a.cli+' CLI'}))
 ]);
 signal?.throwIfAborted();
 const localModels={ollama:unique((ollama.data?.models||[]).map(t=>t?.name)),lms:unique((lm.data?.data||[]).map(t=>t?.id))};
 const local=unique([...localModels.ollama,...localModels.lms]);
 if(host?.online)agents.push('Alma');
 const ledgerPools=Object.fromEntries(ledgerAdapters.map((a,i)=>[a.id,ledgerResults[i]]));
 const pendingEvaluation=detectPendingEvaluation({codex,agy,dsh:ledgerPools.dsh,mcode:ledgerPools.mcode});
 return {at:now(),elapsedMs:Date.now()-start,agents,codex,agy,ds,...ledgerPools,...(host?{alma:host}:{}),local,localModels,ollama:{models:localModels.ollama},lmstudio:{models:localModels.lms},pendingEvaluation};
}
function collector(read=scan,clock=Date.now){
 let cached,pending,forced,epoch=0;
 function publish(data){
   const start=clock();
   const resets=[...(data.codex?.windows||[]),...(data.agy?.groupWindows||data.agy?.windows||[])]
    .map(w=>Date.parse(w.reset)).filter(n=>n>start);
   cached={start,data,until:Math.max(start+500,Math.min(start+60000,...resets))};
   return data;
 }
 function start(){
  const generation=epoch;
  return Promise.resolve().then(()=>read()).then(data=>generation===epoch?publish(data):cached?.data??data);
 }
 function get(force=false){
  if(forced)return forced;
  if(force){
   // A forced read must begin after the request. Coalesce other forced reads.
   forced=(pending?pending.then(start,start):start()).finally(()=>{forced=null});
   return forced;
  }
  if(pending)return pending;
  if(cached&&clock()<cached.until&&clock()>=cached.start)return Promise.resolve(cached.data);
  pending=start().finally(()=>{pending=null});
  return pending;
 }
 // A worker requires its own cancellable read. Do not cancel a host reader or
 // let an older in-flight snapshot replace the post-execution measurements.
 get.fresh=async signal=>{
  const data=await read(signal);
  signal?.throwIfAborted();
  epoch++;
  return publish(data);
 };
 return get;
}
const labels={probe_only:'仅探测，不可调度',network:'网络错误',timeout:'查询超时',http:'HTTP 请求失败',invalid:'返回结构异常',limited:'HTTP 429 限流',launch:'CLI 启动失败',missing:'未检测到 CLI',unknown:'查询未成功',login:'登录状态待核对',native_module_mismatch:'当前 Node 与原生模块 ABI 不兼容',unsupported:'CLI 不支持额度命令',
 partial:'窗口不完整或未选额度组',blocked:'账号不可用',noKey:'未提供独立 API Key',currency:'无可核对的人民币余额',ok:'已读取'};
function apply(s,t,{strict=false,profile,nowMs=Date.now(),env=process.env}={}){
 const notes={},verified={},seen=nowMs;
 const valid=!quotaFreshness(t.at,[],seen).isStale;
 const grant=(id,pool,scores)=>{
  const old=s.pools[id];
  s.pools[id]={...pool,enabled:pool.enabled&&(old?.enabled??true)};
  s.abilities[id]??=Array.from({length:s.prefer.length},(_,i)=>scores[i]??scores[2]);
 };
 const partner=g=>/claude|gpt|partner/i.test(g)||!!g&&g===process.env.ROUTELAB_AGY_PARTNER_GROUP;
 const grouped=t.agy.groupWindows||[];
 const personal=!['team','payg'].includes(t.agy.plan);
 const groups=(t.agy.groups||[]).filter(g=>partner(g)&&g!==t.agy.selectedGroup);
 const windows=grouped.filter(w=>groups.length===1&&w.group===groups[0]);
 const subs={codex:t.codex,agy:t.agy};
 if(valid&&personal&&windows.length===2&&[300,10080].every(m=>windows.some(w=>w.minutes===m&&pct(w.remaining)&&(!w.reset||Date.parse(w.reset)>seen)))){
  grant('agyPartner',{...R.init().pools.agy,...s.pools.agyPartner,enabled:true,name:'Antigravity · Partner',adapterId:'agy',budgetGroupId:'agy_partner'},[94,93,94]);
  subs.agyPartner={state:'ok',windows,models:t.agy.models};
 }
 for(const [id,r] of Object.entries(subs)){
  const p=s.pools[id];
  const isPartner=partner(r.windows[0]?.group);
  p.models=(r.models||[]).filter(m=>id==='codex'||(isPartner?/^(claude|gpt)[- .]/i.test(m):R.gemini(m)&&!/orchestrator/i.test(m)));
  const srcCatalog=isPartner?t.agy?.modelCatalog:r.modelCatalog;
  if(Array.isArray(srcCatalog)&&srcCatalog.length){
   const allowed=new Set(p.models);
   p.modelCatalog=srcCatalog.filter(c=>c&&allowed.has(c.id));
  }
  const a=r.windows.find(w=>w.minutes===300),b=r.windows.find(w=>w.minutes===10080);
  const fresh=w=>w&&pct(w.remaining)&&(!w.reset||Date.parse(w.reset)>seen);
  const ready=!quotaFreshness(t.at,r.windows,seen).isStale&&(id==='codex'||personal)&&r.state==='ok'&&fresh(a)&&fresh(b);
  verified[id]=ready;
  p.used=id==='codex'?r.lifetimeTokens??0:0;
  p.left=ready?Math.floor(a.remaining):0;p.week=ready?Math.floor(b.remaining):0;
  p.monthly=false;
  const timer=w=>w?.reset?Math.min(w.minutes,Math.max(1,Math.ceil((Date.parse(w.reset)-seen)/60000))):w?.minutes||0;
  p.minutes=ready?timer(a):300;p.weekMinutes=ready?timer(b):10080;
  if(!ready){
   p.enabled=false;
   notes[id]=id==='agy'&&!personal?'Team / PAYG 套餐没有已核验的个人窗口':r.state==='ok'?'数据超过有效期，待重读':labels[r.state]||'未知';
  }else notes[id]=(a.group?a.group+' · ':'')+'短期余 '+p.left+'% · 周余 '+p.week+'%';
 }
 const api=s.pools.ds,r=t.ds,hasModel=t.alma?.models?.some(m=>/^deepseek[-.]/i.test(m))||r.models.length>0;
 api.models=r.models;
 api.used=(t.alma?.usage||[]).reduce((n,m)=>n+m.tokens,0);
 verified.ds=valid&&r.state==='ok';
 if(verified.ds){
  api.cash=profile?Math.min(api.cash,r.cents):Math.min(api.budget,r.cents);
  notes.ds='人民币余额已核对 · 受项目预算限制'+(r.balances?.some(b=>b.currency==='USD')?' · 美元单列不换算':'');
 }else if(valid&&r.state==='noKey'&&!strict&&profile&&hasModel&&api.enabled){
  notes.ds='仅按项目预算试算，账户余额未知';
 }else{
  api.enabled=false;api.cash=0;notes.ds=!valid?'数据已过期':labels[r.state]||'无法核实';
 }
 const handled=new Set([...R.ids,...Object.keys(subs)]);
 for(const a of A.all().filter(x=>x.quotaMode==='ledger')){
  const lr=t[a.id];
  if(!lr)continue;
  handled.add(a.id);
  const metered=a.id==='dsh'||a.id==='mcode';
  const pc=lr.protocolCheck;
  const protocolOk=pc?pc.headless===true&&pc.disableToolsVerified===true&&pc.officialUsageReceipt===true:
   lr.capabilities?.structured===true;
  const verifiedModels=metered?verifiedLedgerModels(a,env):null;
  const models=metered?(lr.models||[]).filter(m=>verifiedModels.has(m)):lr.models;
  const ready=valid&&lr.state==='ok'&&a.admissionMode!=='probe_only'&&lr.capabilities?.structured!==false&&
   (!metered||lr.cliReady===true&&lr.loginState==='operator_confirmed'&&protocolOk&&models.length>0);
  verified[a.id]=ready;
  const bound=ready&&a.id==='dsh'&&lr.walletBinding==='operator_confirmed';
  const walletOk=bound&&t.ds?.state==='ok'&&count(t.ds.cents)!==null;
  const walletBlocked=bound&&t.ds?.state==='blocked';
  const walletCents=walletOk?t.ds.cents:walletBlocked?0:null;
  const walletVerified=walletOk||walletBlocked;
  if(ready){
   grant(a.id,{...R.init().pools.agy,...s.pools[a.id],kind:'subscription',name:a.name,models:models??[],enabled:true,left:100,week:100,monthly:false,minutes:300,weekMinutes:10080,used:0,quotaMode:'ledger',walletVerified,walletCents,walletBlocked},a.abilities);
   const ver=lr.version&&lr.version!=='未知'?' · '+lr.version:'';
   notes[a.id]=walletOk?'本地账本配额 · DeepSeek 钱包余 ¥'+(walletCents/100).toFixed(2)+ver:
    walletBlocked?'本地账本配额 · DeepSeek 钱包已耗尽'+ver:
    '本地账本配额 · 未接余额查询'+ver;
   if(!s.pools[a.id].enabled)notes[a.id]+=' · 已手动停用';
  }else if(s.pools[a.id]){
   s.pools[a.id].enabled=false;
   notes[a.id]=!valid?'数据已过期':labels[lr.state]||'未就绪';
  }else{
   notes[a.id]=!valid?'数据已过期':labels[lr.state]||'未检测到 CLI';
  }
 }
 for(const id of R.all(s))if(!handled.has(id)){
  if(strict||!/^extra[1-6]$/.test(id))s.pools[id].enabled=false;
  notes[id]=strict?'未核验 · 严格模式停用':s.pools[id].enabled?'未核验 · 仅按自定义模拟上限规划':'未核验 · 已手动停用';
 }
 for(const id of Object.keys(subs))if(!s.pools[id].enabled&&notes[id].includes('余 '))notes[id]+=' · 已手动停用';
 for(const [id,name] of [['ollama','Ollama'],['lmstudio','LM Studio']]){
  const models=t[id]?.models||t.localModels?.[id==='ollama'?'ollama':'lms'];
  if(valid&&models?.length){
   grant(id,{kind:'local',name,models,enabled:true,used:0},[75,75,78]);
   notes[id]='已读取本机模型目录 · 不计云端费用';
  }
 }
 s.telemetry=t;s.verified=verified;s.resourceNotes=notes;s.preset='custom';
 return {s,source:'本机采集 · 仅作规划，消耗与费用为预测'};
}
module.exports={TELEMETRY_FRESH_MS,quotaFreshness,probeDetails,classify,inventory,executable,readCodex,readAgy,readDsh,readMcode,readLedgerCli,resetAt,agyCapabilities,deepseek,parseAgy,parseAgyJson,codexResult,balance,apply,scan,collector,detectPendingEvaluation,labels};
