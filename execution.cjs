'use strict';
const fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const {permit,rootOf,checkTicket}=require('./approve.cjs');
const R=require('./router.js'),B=require('./bridge.cjs'),T=require('./telemetry.cjs');
const A=require('./adapters.cjs');
const W=require('./workers.cjs');
const {openLedger}=require('./ledger.cjs');
function environment(env=process.env){
 return policy({maxCalls:Number(env.ROUTELAB_MAX_CALLS??4),timeoutSeconds:Number(env.ROUTELAB_TIMEOUT_SECONDS??90),
  stopAfterTokens:Number(env.ROUTELAB_STOP_TOKENS??80000),switchAfterTokens:Number(env.ROUTELAB_SWITCH_TOKENS??24000),
  apiCents:Number(env.ROUTELAB_API_CENTS??0)});
}
function safeSummary(v){
 const {pending,...budget}=v;
 return {...budget,unresolved:pending.filter(r=>r.state==='unknown').length};
}
function boundaries(before,after){
 const events=[];
 for(const id of ['codex','agy']){
  for(const w of before[id]||[]){
   const at=Date.parse(w.reset);
   if(at>Date.parse(before.at)&&at<=Date.parse(after.at))
    events.push({pool:id,minutes:w.minutes,expectedReset:w.reset});
  }
 }
 return events;
}
// The worker may supply file contents only. Names are fixed before approval.
const sets=Object.freeze({
 web:Object.freeze(['index.html','app.js','style.css']),
 android:Object.freeze(['MainActivity.kt','activity_main.xml','AndroidManifest.xml'])
});
const formats=['js','html','json','css','md','txt','py',...Object.keys(sets)];
const bundle=fmt=>Object.hasOwn(sets,fmt)?sets[fmt]:null;
function manifest(parts){
 return files(parts).map((file,i)=>bundle(parts[i].format)?.map(n=>file+'/'+n)??[file]);
}
function outputs(task,content){
 if(!valid(task.target,content))return null;
 if(!task.files)return [[task.target,content]];
 let entries;
 try{entries=JSON.parse(content)}catch{return null}
 if(!entries||Array.isArray(entries)||typeof entries!=='object'||Object.keys(entries).length!==task.files.length)return null;
 if(task.files.some(name=>!Object.hasOwn(entries,name)||!valid(name,entries[name])))return null;
 return task.files.map(name=>[name,entries[name]]);
}
function writeOutputs(out,task,entries){
 const many=!!task.files,final=path.join(out,task.target);
 let base=out;
 if(many){
  if(fs.lstatSync(final,{throwIfNoEntry:false}))throw Error('目标已存在。');
  base=fs.mkdtempSync(path.join(out,'.partial-'));
 }
 const written=[];
 for(const [name,body] of entries){
  if(rootOf(base)!==base)throw Error('目录发生变化。');
  fs.writeFileSync(path.join(base,name),body,{flag:'wx',mode:0o600});
  written.push({file:many?task.target+'/'+name:name,sha256:createHash('sha256').update(body).digest('hex')});
 }
 if(many){
  if(rootOf(base)!==base||rootOf(out)!==out||fs.lstatSync(final,{throwIfNoEntry:false}))throw Error('目录发生变化。');
  fs.renameSync(base,final);
 }
 return written;
}
const sameSettings=(a,b)=>a.model===b.model&&a.effort===b.effort;
const defaultPolicy={maxCalls:4,timeoutSeconds:90,stopAfterTokens:80000,switchAfterTokens:24000,apiCents:0};
function policy(values={}){
 if(!values||typeof values!=='object'||Array.isArray(values)||Object.keys(values).some(k=>!Object.hasOwn(defaultPolicy,k)))throw Error('未知执行上限。');
 const p={...defaultPolicy,...values};
 for(const [key,max] of Object.entries({maxCalls:8,timeoutSeconds:1200,stopAfterTokens:500000,switchAfterTokens:500000,apiCents:10000})){
  if(!Number.isInteger(p[key])||p[key]<(key==='apiCents'?0:1)||p[key]>max)throw Error('无效执行上限。');
 }
 return p;
}
function readings(t){
 const window=id=>t[id]?.windows?.map(({minutes,remaining,reset,group})=>({minutes,remaining,reset,group}));
 const ledger=Object.fromEntries(A.all().filter(a=>a.quotaMode==='ledger'&&t[a.id]).map(a=>[a.id,{state:t[a.id].state,version:t[a.id].version??null}]));
 return {at:t.at,codex:window('codex'),agy:window('agy'),dsCents:t.ds?.state==='ok'?t.ds.cents:null,...(Object.keys(ledger).length?{ledger}:{})};
}
function files(parts){
 const seen=new Set();
 return parts.map((t,i)=>{
  const ext=t.format??'md';
  if(!formats.includes(ext))throw Error('文件格式不受支持。');
  if(bundle(ext))return 'task'+(i+1)+'-'+ext;
  const name=(ext==='html'&&!seen.has(ext)?'index':'task'+(i+1))+'.'+ext;
  seen.add(ext);return name;
 });
}
function valid(name,content){
 if(typeof content!=='string'||!content.trim()||content.includes('\0')||Buffer.byteLength(content)>65536)return false;
 try{
  if(name.endsWith('.json'))JSON.parse(content);
  if(name.endsWith('.html')&&!/<(?:html|body|main)\b/i.test(content))return false;
  if(name.endsWith('.js'))new (require('node:vm').Script)(content); // parse only
  return true;
 }catch{return false}
}
// Probes and workers may ignore cancellation. Only the winning result may reach the job.
async function abortable(operation,signal){
 signal.throwIfAborted();
 let reject;
 const aborted=new Promise((_,fail)=>{reject=fail});
 const cancel=()=>reject(signal.reason);
 signal.addEventListener('abort',cancel,{once:true});
 try{
  // Capture a synchronous throw even if the operation fired abort first.
  const pending=new Promise(resolve=>resolve(operation(signal)));
  return await Promise.race([aborted,pending]);
 }
 finally{signal.removeEventListener('abort',cancel)}
}
async function measure(record,key,operation){
 const start=performance.now();
 try{return await operation()}
 finally{record[key]=Math.round(performance.now()-start)}
}
async function dispatch(work,args,signal,rec){
 const deadline=new AbortController(),stop=AbortSignal.any([signal,deadline.signal]);
 const timer=setTimeout(()=>deadline.abort(),args.timeoutSeconds*1000);
 let submitted,active=true;
 // Only the adapter can prove that no prompt was sent. Never downgrade a known submission.
 function onSubmission(value){
  if(!active||stop.aborted||submitted===true||typeof value!=='boolean')return;
  submitted=value;rec.usageStatus=value?'unknown':'not_submitted';
 }
 try{
  const result=await abortable(signal=>work({...args,signal,onSubmission}),stop);
  if(!result||typeof result!=='object')return {error:'protocol',submitted};
  const sent=submitted===true||result.submitted===true?true:result.submitted??submitted;
  if(sent===false&&(result.content!=null||result.usage!=null))return {error:'protocol'};
  return {...result,submitted:sent};
 }catch{
  return {error:signal.aborted?'cancelled':deadline.signal.aborted?'timeout':'transport',submitted};
 }finally{active=false;clearTimeout(timer)}
}
function account(rec,response){
 const usage=W.normalizeUsage(response.usage??{});
 // A metered request needs an input/output split to price the receipt.
 if(usage&&(rec.pool!=='ds'||usage.input!==null&&usage.output!==null)){
  rec.usage=usage;rec.usageStatus='confirmed';
 }else{
  const preflight=response.submitted===false||response.submitted==null&&
   ['missing','launch','context_limit','no_key'].includes(response.error);
  rec.usageStatus=preflight&&response.error&&response.usage==null?'not_submitted':'unknown';
 }
}
function executor({dir,limits,profile,scan=T.scan,work=W.work,ledger=openLedger(),authorize}){
 const root=rootOf(dir),p=policy(limits);
 let current,controller,completion;
 // Both the approval preview and each dispatch start from a fresh resource state.
 function prepare(s,{avoid=new Set(),cost=0,job,profileCents=p.apiCents,parts=s.parts,done=new Map()}={}){
  const targets=job?.targets??files(parts);
  const shared=ledger.view();
  s.executionBudget={
   floors:shared.floors,
   calls:Math.min(shared.remaining.calls,Math.max(0,p.maxCalls-(job?.receipts.length??0))),
   tokens:Math.min(shared.remaining.tokens,Math.max(0,p.stopAfterTokens-(job?.tokens??0)))
  };
  const t=s.telemetry;
  for(const id of R.all(s)){
   const r=s.pools[id],wasEnabled=r.enabled,adapter=A.get(id);
   r.models=(r.models||[]).filter(x=>R.slug(x)&&(!t?.[id]?.models?.length?false:t[id].models.includes(x)));
   if(!t||!adapter||avoid.has(id)||!r.models.length)r.enabled=false;
   const blocked=shared.blocked.includes(id),busy=id!=='ds'&&shared.inFlight.includes(id);
   if(blocked||busy)r.enabled=false;
   if(id==='codex'&&t?.codex?.windows?.some(w=>w.minutes===300&&w.remaining<=1))r.enabled=false;
   if(id==='agy'&&(!t?.agy?.capabilities?.model||!t.agy.capabilities.structured||!r.models.every(R.gemini)))r.enabled=false;
   if(adapter?.quotaMode==='ledger'){
    if(t?.[id]?.state!=='ok'||t?.[id]?.capabilities?.structured===false)r.enabled=false;
    const cap=A.quotaCap(id,shared.limits);
    const used=(shared.byPool?.[id]?.tokens??0)+(shared.heldByPool?.[id]?.tokens??0);
    const leftPct=Math.max(0,Math.floor((cap-used)/Math.max(1,cap)*100));
    r.left=leftPct;r.week=leftPct;r.used=shared.byPool?.[id]?.tokens??0;
    if(leftPct<=0)r.enabled=false;
    if(r.enabled&&s.resourceNotes)s.resourceNotes[id]='本地账本配额 · 余 '+leftPct+'% ('+used+'/'+cap+' Token)';
   }
   if(id==='ds'){
    r.cash=Math.max(0,Math.min(r.cash-shared.held.apiCents,Math.min(p.apiCents,profileCents)-cost,shared.remaining.apiCents));
    r.models=r.models.filter(R.dsModel);
    const price=r.pricing;
    if(!r.models.length||!r.cash||!profile||!process.env.DEEPSEEK_API_KEY?.trim()||t?.ds?.state!=='ok'||
       !price||![price.hit,price.miss,price.output].every(v=>Number.isFinite(v)&&Math.round(v*10000)/10000===v)||price.hit<0||price.hit>price.miss||
       price.miss<=0||price.output<=0)r.enabled=false;
   }
   if(wasEnabled&&!r.enabled&&s.resourceNotes)s.resourceNotes[id]=(s.resourceNotes[id]||'')+(blocked?' · 上次用量待核对':busy?' · 其他任务正在使用此订阅':' · 本次不可执行');
  }
  // Only the numeric hold enters a preview. Dependency content stays in memory.
  const original=parts.map((_,i)=>i).filter(i=>!done.has(i)),requests=[];
  s.parts=original.map(i=>{
   const part=parts[i],deps=part.after??[];
   const names=bundle(part.format);
   const task={target:targets[i],...(names?{files:names}:{}),request:part.text,role:R.roleNames(s)[part.role],
    dependencies:deps.map(n=>({file:targets[n-1],content:done.get(n-1)??''}))};
   requests.push(task);
   const guardCents=s.pools.ds.enabled?R.apiCost(s.pools.ds,{
    input:Buffer.byteLength(JSON.stringify(task))+2048,cached:0,output:4096}):0;
   return {...part,guardCents,after:deps.filter(n=>!done.has(n-1)).map(n=>original.indexOf(n-1)+1)};
  });
  return {original,requests,shared:safeSummary(shared)};
 }
 function status(id){
  if(!current||id!==current.planId)throw Error('本进程没有这项执行。');
  const view=structuredClone(current);
  const unknown=view.receipts.filter(r=>r.usageStatus==='unknown');
  view.unaccountedCalls=unknown.length;
  view.confirmedTokens=view.tokens;
  if(unknown.length)view.tokens=null;
  if(unknown.some(r=>r.pool==='ds'))view.estimatedCents=null;
  return view;
 }
 function cancel(id){
  status(id);controller.abort();return status(id);
 }
 function begin(planId,data){
  if(current?.planId===planId)return status(planId);
  if(current?.state==='running')throw Error('已有执行进行中。');
  if(!data?.parts?.length||data.question||data.restored)throw Error('须先澄清需求并在当前会话新建计划。');
  const parts=structuredClone(data.parts),targets=files(parts),ticket=permit(root,planId),out=path.join(root,planId);
  if(rootOf(root)!==root||fs.lstatSync(out,{throwIfNoEntry:false}))throw Error('目录已改变或计划已经启动，不可重复执行。');
  B.checkRoles(B.resources(profile?{profile}:{demo:true}).s,parts);
  // A broker never accepts filesystem tickets. Its operator channel is separate.
  const st=authorize?null:fs.lstatSync(ticket,{throwIfNoEntry:false});
  if(authorize?!authorize(planId):!st)return {planId,state:'awaiting_confirmation',executed:false,limits:p,targets};
  if(!authorize)checkTicket(st);
  ledger.recover();
  fs.mkdirSync(out,{mode:0o700});
  if(!authorize)fs.unlinkSync(ticket);
  controller=new AbortController();
  current={planId,state:'running',executed:false,limits:p,targets,initialScanMs:null,receipts:[],decisions:[],tokens:0,estimatedCents:0,completed:[]};
  const job=current,signal=controller.signal;
  completion=run(job,signal,parts,out).catch(()=>{
   const rec=job.receipts.at(-1);
   if(signal.aborted)job.state='cancelled';
   else{
    job.state='interrupted';
    console.error('[RouteLab] execution · '+job.stage+' · unexpected');
   }
   if(rec&&['running','returned'].includes(rec.state))rec.state=job.state;
  }).finally(()=>{delete job.stage});
  return status(planId);
 }
 async function run(job,signal,parts,out){
  const done=new Map(),spent={},avoid=new Set(),attempts={};
  job.stage='scan';
  const refresh=()=>abortable(scan,signal);
  let t=await measure(job,'initialScanMs',refresh),last={},cost=0,conflicts=0;
  job.shared=safeSummary(ledger.view());
  const stop=state=>{job.state=state};
  while(done.size<parts.length){
   if(signal.aborted)return stop('cancelled');
   if(job.receipts.length>=p.maxCalls||job.tokens>=p.stopAfterTokens)return stop('budget_stop');
   job.stage='routing';
   const {s,profileCents}=B.resources({profile,telemetry:t,strict:true});
   B.checkRoles(s,parts);
   const {original,requests,shared}=prepare(s,{avoid,cost,job,profileCents,parts,done});
   job.shared=shared;
   const pending=s.parts;
   const pressured=R.all(s).filter(id=>A.has(id)&&(spent[id]||0)>=p.switchAfterTokens);
   const first=R.plan(s);
   // Soft token threshold changes choices only if coverage and quality are preserved.
   const reduced=R.copy(s);
   for(const id of pressured)reduced.pools[id].enabled=false;
   const alt=pressured.length?R.plan(reduced):first;
   const useAlt=alt!==first&&alt.rows.every((r,k)=>first.rows[k].id==='stop'||r.id!=='stop'&&(!r.review||first.rows[k].review));
   const result=useAlt?alt:first;
   const next={},changes=[];
   result.rows.forEach((r,k)=>{
    const n=original[k]+1;next[n]=r.id;
    if(last[n]&&last[n]!==r.id)changes.push({task:n,from:last[n],to:r.id,reason:avoid.has(last[n])?'worker_unavailable':useAlt&&first.rows[k].id===last[n]&&pressured.includes(last[n])?'token_threshold':'fresh_quota_or_reservation'});
   });
   job.decisions.push({at:t.at,assigned:next,changes,revision:shared.revision,remaining:shared.remaining,
    resetBoundaries:job.receipts.at(-1)?.resetBoundaries??[]});last=next;
   const k=result.rows.findIndex((r,j)=>r.id!=='stop'&&!pending[j].after.length);
   if(k<0)return stop(result.rows.some(r=>r.budgetBlock)?'budget_stop':
    shared.blocked.length?'reconciliation_required':shared.inFlight.length?'pool_busy':'paused');
   const row=result.rows[k],i=original[k],id=row.id,part=parts[i];
   if(part.privacy==='local_only')return stop('privacy_stop');
   const previous=attempts[i],escalate=previous?.attempt||0;
   const route=R.recommend(s,row,{automatic:true,escalate});
   // A rescan may remove the model that made escalation possible.
   if(previous?.pool===id&&sameSettings(previous,route)){avoid.add(id);continue}
   if(!R.slug(route.model))return stop('unsupported');
   const task=requests[k],target=task.target;
   const rec={task:i+1,target,...route,estimatedTokens:row.n,durationMs:null,scanMs:null,usage:null,
    usageStatus:'unknown',attempt:escalate+1,before:readings(t),state:'running'};
   const key=job.planId+':'+rec.task+':'+rec.attempt;
   const hold=id==='ds'?result.quotes[k].ds.hold:0;
   job.stage='ledger';
   const outcome=ledger.reserve({id:key,pool:id,tokens:row.reservedTokens,estimate:row.n,apiCents:hold,revision:shared.revision});
   if(outcome==='changed'&&++conflicts<=5){
    t=await refresh();continue;
   }
   if(outcome!=='reserved')return stop(outcome==='duplicate'?'duplicate_attempt':'shared_budget_stop');
   conflicts=0;
   rec.callId=key;rec.heldApiCents=hold;rec.reservedTokens=row.reservedTokens;
   job.receipts.push(rec);
   job.stage='worker';job.attempted=true;
   const args={id,model:route.model,effort:route.effort,task,timeoutSeconds:p.timeoutSeconds};
   // Persist possible submission before crossing the external-worker boundary.
   args.grant=ledger.submit(key,args);
   const raw=await measure(rec,'durationMs',()=>dispatch(work,args,signal,rec));
   const response=!raw.error?W.artifact(raw,target,id):raw;
   account(rec,response);
   rec.state=response.error||(rec.usage?'returned':'missing_usage');
   if(response.stream)rec.stream=structuredClone(response.stream);
   if(rec.usage){
    rec.overReservation=Math.max(0,rec.usage.total-rec.reservedTokens);
    spent[id]=(spent[id]||0)+rec.usage.total;job.tokens+=rec.usage.total;
    if(id==='ds'){
     rec.estimatedCents=R.apiCost(s.pools.ds,{...rec.usage,cached:rec.usage.cached??0});
     job.estimatedCents+=rec.estimatedCents;
    }
   }
   job.stage='ledger';
   ledger.settle(key,rec.usageStatus,rec.usage?.total??0,rec.estimatedCents??0);
   job.shared=safeSummary(ledger.view());
   if(signal.aborted||rec.state==='cancelled'){rec.state='cancelled';return stop('cancelled')}
   if(rec.state==='timeout')return stop('timeout');
   job.stage='scan';
   t=await measure(rec,'scanMs',refresh);rec.after=readings(t);
   rec.resetBoundaries=boundaries(rec.before,rec.after);
   if(signal.aborted){rec.state='cancelled';return stop('cancelled')}
   // A balance delta can include unrelated activity. It cannot repair missing usage.
   if(rec.usageStatus==='unknown')return stop(rec.state==='invalid_output'?'missing_usage':rec.state);
   if(id==='ds'&&rec.usage)cost+=Math.max(rec.estimatedCents,rec.after.dsCents===null?0:rec.before.dsCents-rec.after.dsCents);
   const entries=response.error?null:outputs(task,response.content);
   if(!entries){
    rec.state=response.error||'invalid_output';
    if(rec.attempt>=2||!['invalid_output','provider_limit','missing','launch'].includes(rec.state))return stop(rec.state);
    if(rec.state==='invalid_output'&&rec.usageStatus!=='confirmed')return stop('missing_usage');
    if(job.receipts.length>=p.maxCalls||!job.shared.remaining.calls){
     rec.retryBlockedBy='call_limit';return stop(rec.state);
    }
    attempts[i]=rec;
    if(rec.state==='invalid_output'){
     const upgraded=R.recommend(s,row,{automatic:true,escalate:rec.attempt});
     if(!R.slug(upgraded.model)||sameSettings(rec,upgraded))avoid.add(id);
    }else avoid.add(id);
    continue;
   }
   job.stage='output';
   if(rootOf(out)!==out)return stop('directory_changed');
   rec.artifacts=writeOutputs(out,task,entries);
   if(!task.files)rec.sha256=rec.artifacts[0].sha256;
   rec.verification={files:'written',checks:'basic_format',build:'not_run',functional:'not_run'};
   rec.state='written';job.executed=true;done.set(i,response.content);job.completed.push(i+1);
  }
  stop('completed');
 }
 return {begin,status,cancel,prepare,budget:()=>safeSummary(ledger.view()),limits:{...p},wait:()=>completion,close:()=>controller?.abort()};
}
module.exports={executor,formats,files,manifest,policy,environment,boundaries};
