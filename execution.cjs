'use strict';
const fs=require('node:fs'),path=require('node:path');
const {createHash}=require('node:crypto');
const {permit,rootOf,checkTicket,readConsent,normalizeConsent,CONSENT_KEYS}=require('./approve.cjs');
const R=require('./router.js'),B=require('./bridge.cjs'),T=require('./telemetry.cjs');
const A=require('./adapters.cjs');
const W=require('./workers.cjs');
const {openLedger,estimateBand}=require('./ledger.cjs');
const REDLINE_DEFAULT=5;
const LOW_BALANCE_DEFAULT=200;
function environment(env=process.env){
 return policy({maxCalls:Number(env.ROUTELAB_MAX_CALLS??4),timeoutSeconds:Number(env.ROUTELAB_TIMEOUT_SECONDS??90),
  stopAfterTokens:Number(env.ROUTELAB_STOP_TOKENS??80000),switchAfterTokens:Number(env.ROUTELAB_SWITCH_TOKENS??24000),
  apiCents:Number(env.ROUTELAB_API_CENTS??0)});
}
function redlineThreshold(env=process.env){
 const v=Number(env.ROUTELAB_REDLINE_PCT??REDLINE_DEFAULT);
 return Number.isFinite(v)&&v>=1&&v<=20?v:REDLINE_DEFAULT;
}
function lowBalanceThreshold(env=process.env){
 const v=Number(env.ROUTELAB_LOW_BALANCE_CENTS??LOW_BALANCE_DEFAULT);
 return Number.isSafeInteger(v)&&v>=0&&v<=1e7?v:LOW_BALANCE_DEFAULT;
}
function resetsOf(t){
 const resets={};
 for(const id of ['codex','agy']){
  const w=t?.[id]?.windows?.find(x=>x.minutes===300&&x.reset);
  if(w?.reset)resets[id]=w.reset;
 }
 return resets;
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
const money=cents=>'¥'+(cents/100).toFixed(2);
const num=n=>n.toLocaleString('zh-CN');
function estimateWalletCents(s,tokens){
 if(s.pools.ds?.pricing){
  const input=Math.floor(tokens*0.75);
  return Math.max(1,R.apiCost(s.pools.ds,{input,output:tokens-input,cached:0}));
 }
 return Math.max(1,Math.ceil(tokens*0.0005));
}
function evaluateDecision(s,result,{shared,t,consent,avoid=new Set(),poolTokens,rawPoolTokens,planRemTokens,original,redlinePct=redlineThreshold(),lowBalanceCents=lowBalanceThreshold()}){
 const notices=[];
 let rechargeReminder=false,hardExhausted=null,decision=null;
 const pending=s.parts;
 const readyIdx=result.rows.findIndex((r,j)=>r.id!=='stop'&&!pending[j].after.length);
 const k=readyIdx>=0?readyIdx:result.rows.findIndex((r,j)=>!pending[j].after.length);
 if(k<0)return {decision,notices,rechargeReminder,hardExhausted};
 const row=result.rows[k],taskNum=(original?original[k]:row.index)+1;
 const subDetected=['codex','agy'].filter(id=>t?.[id]?.state&&t[id].state!=='missing');
 const isSubExhausted=id=>avoid.has(id)||t?.[id]?.state==='blocked'||
  (t?.[id]?.state==='ok'&&(s.pools[id]?.left<=0||s.pools[id]?.week<=0));
 const subHasHeadroom=id=>!avoid.has(id)&&t?.[id]?.state==='ok'&&!shared.blocked.includes(id)&&!shared.inFlight.includes(id)&&
  s.pools[id]?.enabled!==false&&s.pools[id]?.left>0&&s.pools[id]?.week>0;
 const subLiveButGuarded=id=>!avoid.has(id)&&t?.[id]?.state==='ok'&&!shared.blocked.includes(id)&&!shared.inFlight.includes(id)&&
  s.pools[id]?.left>0&&s.pools[id]?.week>0&&(s.pools[id]?.models?.length>0)&&
  (id!=='agy'||(t.agy.capabilities?.model&&t.agy.capabilities?.structured));
 const allSubsExhausted=subDetected.length>0&&subDetected.some(isSubExhausted)&&!subDetected.some(subLiveButGuarded);
 const readyLedgerPools=A.all().filter(a=>a.quotaMode==='ledger'&&t?.[a.id]?.state==='ok'&&!avoid.has(a.id)&&
  !shared.blocked.includes(a.id)&&!shared.inFlight.includes(a.id)&&!(s.pools[a.id]?.walletVerified&&s.pools[a.id]?.walletCents<=0)).map(a=>a.id);

 // 1. Hard wallet exhaustion (verified CNY balance <= 0) when no pool can run.
 if(row.id==='stop'){
  const zeroWallet=A.all().find(a=>a.quotaMode==='ledger'&&t?.[a.id]?.state==='ok'&&s.pools[a.id]?.walletVerified&&s.pools[a.id]?.walletCents<=0);
  if(zeroWallet&&!subDetected.some(subLiveButGuarded)){
   const poolName=R.name(s,zeroWallet.id);
   hardExhausted={pool:zeroWallet.id,poolName,reason:'wallet_zero',walletCents:0,rechargeRequired:true,
    message:poolName+' 账户余额已耗尽（¥0.00），请先充值后再继续。'};
   return {decision,notices,rechargeReminder:true,hardExhausted};
  }
 }

 // 2. Subscription pool approaching redline (<= redlinePct% or blocked only by guard while > 0%).
 if(!consent.allowExhaustSubscription){
  const otherGreenSub=id=>subDetected.some(o=>o!==id&&subHasHeadroom(o)&&s.pools[o].left>redlinePct+10&&s.pools[o].week>redlinePct+5);
  const anyGreenSub=subDetected.some(o=>subHasHeadroom(o)&&s.pools[o].left>redlinePct+10&&s.pools[o].week>redlinePct+5);
  if(['codex','agy'].includes(row.id)&&!otherGreenSub(row.id)){
   const p=s.pools[row.id],req=result.quotes[k][row.id]?.req||{};
   const afterShort=Math.max(0,p.left-(req.left||0)),afterWeek=Math.max(0,p.week-(req.week||0));
   if(afterShort<=redlinePct||afterWeek<=redlinePct){
    const poolName=R.name(s,row.id);
    decision={kind:'near_redline',action:'ask_user',option:'allowExhaustSubscription',pool:row.id,poolName,task:taskNum,
     currentRemainingPct:{short:p.left,week:p.week},projectedRemainingPct:{short:afterShort,week:afterWeek},redlinePct,
     prompt:poolName+' 当前短期余 '+p.left+'%、周余 '+p.week+'%，执行任务 '+taskNum+' 后预计逼近红线（短期余约 '+afterShort+'%、周余约 '+afterWeek+'%）。请询问使用者是否同意继续执行（直至接近或耗尽本次会员额度）？'};
    return {decision,notices,rechargeReminder,hardExhausted};
   }
  }else if((row.id==='stop'&&!row.budgetBlock)||(!anyGreenSub&&A.get(row.id)?.quotaMode==='ledger'&&!consent.allowLedgerFallback)){
   const guarded=subDetected.find(id=>{
    if(!subLiveButGuarded(id))return false;
    const blk=result.quotes[k][id]?.block||'';
    if(['短期额度保护','周额度保护','预留后额度不足'].includes(blk))return true;
    const p=s.pools[id],req=result.quotes[k][id]?.req||{};
    return Math.max(0,p.left-(req.left||0))<=redlinePct||Math.max(0,p.week-(req.week||0))<=redlinePct;
   });
   if(guarded){
    const p=s.pools[guarded],req=result.quotes[k][guarded]?.req||{},poolName=R.name(s,guarded);
    const afterShort=Math.max(0,p.left-(req.left||0)),afterWeek=Math.max(0,p.week-(req.week||0));
    decision={kind:'near_redline',action:'ask_user',option:'allowExhaustSubscription',pool:guarded,poolName,task:taskNum,
     currentRemainingPct:{short:p.left,week:p.week},projectedRemainingPct:{short:afterShort,week:afterWeek},redlinePct,
     prompt:poolName+' 当前短期余 '+p.left+'%、周余 '+p.week+'%，已逼近保护红线（预计执行后短期余 '+afterShort+'%、周余 '+afterWeek+'%）。请询问使用者是否同意继续消耗会员额度直到耗尽？'};
    return {decision,notices,rechargeReminder,hardExhausted};
   }
  }
 }

 // 3. All subscription pools exhausted -> actively ask user whether to switch to ledger agent until completion.
 if(allSubsExhausted&&readyLedgerPools.length&&!consent.allowLedgerFallback){
  const targetId=A.get(row.id)?.quotaMode==='ledger'?row.id:readyLedgerPools[0];
  const pool=s.pools[targetId],poolName=R.name(s,targetId);
  const subNames=subDetected.filter(isSubExhausted).map(id=>R.name(s,id)).join('、');
  const walletVerified=!!pool?.walletVerified,walletCents=pool?.walletCents??null;
  const prompt=walletVerified
   ?'会员制额度（'+subNames+'）已耗尽。当前 '+poolName+' 可用（已接入余额查询，钱包余 '+money(walletCents)+'）。请询问使用者：是否改用 '+poolName+' 继续执行直到完成？'
   :'会员制额度（'+subNames+'）已耗尽。当前 '+poolName+' 可用（未接入官方余额查询）。请询问使用者：是否改用 '+poolName+' 继续执行直到完成？请同时提醒使用者：未接入余额查询时，将继续执行任务直到完成或账户余额耗尽（调用失败时将返回耗尽）。';
  decision={kind:'fallback_to_ledger_agent',action:'ask_user',option:'allowLedgerFallback',pool:targetId,poolName,task:taskNum,
   exhaustedPools:subDetected.filter(isSubExhausted),walletVerified,walletCents,runUntilExhaustedWarning:!walletVerified,prompt};
  return {decision,notices,rechargeReminder,hardExhausted};
 }

 // 4. Ledger agent with verified API balance running low -> ask user & attach recharge reminder if continued.
 if(row.id!=='stop'&&A.get(row.id)?.quotaMode==='ledger'){
  const pool=s.pools[row.id],poolName=R.name(s,row.id);
  const band=row.estimateBand||estimateBand(shared.memory,row.id,row.level,row.n,shared.floors?.[row.id]?.[row.n]??0);
  if(pool?.walletVerified){
   const walletCents=pool.walletCents??0;
   if(walletCents<=0){
    hardExhausted={pool:row.id,poolName,reason:'wallet_zero',walletCents:0,rechargeRequired:true,
     message:poolName+' 账户余额已耗尽（¥0.00），请先充值后再继续。'};
    return {decision,notices,rechargeReminder:true,hardExhausted};
   }
   const estCents=estimateWalletCents(s,band.expected);
   if(walletCents<=lowBalanceCents||estCents>=Math.ceil(walletCents*0.5)){
    if(!consent.allowLowBalanceContinue){
     decision={kind:'low_wallet_balance',action:'ask_user',option:'allowLowBalanceContinue',pool:row.id,poolName,task:taskNum,
      walletCents,estimatedCents:estCents,lowBalanceThresholdCents:lowBalanceCents,estimateBand:band,rechargeReminder:true,
      prompt:poolName+' 当前账户余额仅剩 '+money(walletCents)+'（即将耗尽），任务 '+taskNum+' 预估区间 '+num(band.low)+'–'+num(band.high)+' Token（约 '+money(estCents)+'）。请询问使用者是否继续执行？如同意继续，请提醒使用者及时充值。'};
     return {decision,notices,rechargeReminder:true,hardExhausted};
    }
    rechargeReminder=true;
    notices.push('提醒：'+poolName+' 账户余额偏低（当前 '+money(walletCents)+'），已按你的确认继续执行，请尽快充值。');
   }
  }else if(consent.allowLedgerFallback){
   notices.push('提醒：'+poolName+' 未接入官方余额查询，将在本次授权下持续执行直到任务完成或账户余额耗尽；若调用失败将返回耗尽。');
  }
 }

 // 5. Borderline token estimate in swing zone (remaining >= band.low && remaining < hold).
 if(row.id==='stop'&&row.budgetBlock==='Token 预算不足'&&!consent.allowBorderline){
  const candidates=[];
  for(const id of R.all(s)){
   const q=result.quotes[k][id];
   if(!s.pools[id].enabled||(q?.block&&q.block!=='历史用量或 Token 上限限制'))continue;
   const floor=shared.floors?.[id]?.[row.n]??0;
   const band=estimateBand(shared.memory,id,row.level,row.n,floor);
   const hold=band.samples>=3?band.expected:Math.max(row.n,floor);
   const pRem=poolTokens[id]??planRemTokens;
   const rawRem=rawPoolTokens?.[id]??pRem;
   const rem=Math.min(planRemTokens,pRem);
   if(rem>0&&rem>=band.low&&rem<hold){
    candidates.push({id,band,hold,rem,blockedByPlanCap:planRemTokens<hold&&rawRem>=hold,score:q?.score??0});
   }
  }
  candidates.sort((a,b)=>b.score-a.score);
  if(candidates.length){
   const c=candidates[0],poolName=R.name(s,c.id);
   decision={kind:'borderline_budget',action:'ask_user',option:'allowBorderline',pool:c.id,poolName,task:taskNum,
    estimateBand:c.band,reservedTokens:c.hold,remainingTokens:c.rem,shortfallTokens:c.hold-c.rem,
    blockedByPlanCap:c.blockedByPlanCap,
    prompt:'任务 '+taskNum+' 预估消耗 '+num(c.hold)+' Token（摇摆区间 '+num(c.band.low)+'–'+num(c.band.high)+'），略超 '+poolName+' 当前余量 '+num(c.rem)+'（差 '+num(c.hold-c.rem)+' Token），但保守下界仍在余量内。请询问使用者是否放行本次执行，还是暂停？'};
  }
 }
 return {decision,notices,rechargeReminder,hardExhausted};
}
function executor({dir,limits,profile,scan=T.scan,work=W.work,ledger=openLedger(),authorize}){
 const root=rootOf(dir),p=policy(limits);
 let current,controller,completion,runtime;
 // Both the approval preview and each dispatch start from a fresh resource state.
 function prepare(s,{avoid=new Set(),cost=0,job,profileCents=p.apiCents,parts=s.parts,done=new Map(),consent=normalizeConsent()}={}){
  const targets=job?.targets??files(parts);
  const t=s.telemetry;
  const resets=resetsOf(t);
  const shared=ledger.view({resets});
  const planRemCalls=Math.max(0,p.maxCalls-(job?.receipts.length??0));
  const planRemTokens=Math.max(0,p.stopAfterTokens-(job?.tokens??0));
  const poolCalls={},poolTokens={},rawPoolTokens={};
  const allowRunToExhaustion=consent.allowLedgerFallback?A.all().filter(a=>a.quotaMode==='ledger').map(a=>a.id):[];
  for(const id of R.all(s)){
   const r=s.pools[id],wasEnabled=r.enabled,adapter=A.get(id);
   r.models=(r.models||[]).filter(x=>R.slug(x)&&(!t?.[id]?.models?.length?false:t[id].models.includes(x)));
   if(!t||!adapter||avoid.has(id)||!r.models.length)r.enabled=false;
   const blocked=shared.blocked.includes(id),busy=id!=='ds'&&shared.inFlight.includes(id);
   if(blocked||busy)r.enabled=false;
   if(id==='codex'&&t?.codex?.windows?.some(w=>w.minutes===300&&w.remaining<=1)&&!consent.allowExhaustSubscription)r.enabled=false;
   if(id==='codex'&&t?.codex?.windows?.some(w=>w.minutes===300&&w.remaining<=0))r.enabled=false;
   if(id==='agy'&&(!t?.agy?.capabilities?.model||!t.agy.capabilities.structured||!r.models.every(R.gemini)))r.enabled=false;
   const pWin=shared.pools?.[id];
   const winRemCalls=pWin?.remaining.calls??shared.remaining.calls;
   const winRemTokens=pWin?.remaining.tokens??shared.remaining.tokens;
   poolCalls[id]=shared.poolIsolated?Math.min(winRemCalls,planRemCalls):Math.min(shared.remaining.calls,winRemCalls,planRemCalls);
   rawPoolTokens[id]=shared.poolIsolated?winRemTokens:Math.min(shared.remaining.tokens,winRemTokens);
   poolTokens[id]=Math.min(rawPoolTokens[id],planRemTokens);
   if(adapter?.quotaMode==='ledger'){
    if(t?.[id]?.state!=='ok'||t?.[id]?.capabilities?.structured===false)r.enabled=false;
    const subStillHasQuota=['codex','agy'].some(subId=>!avoid.has(subId)&&t?.[subId]?.state==='ok'&&
     !shared.blocked.includes(subId)&&!shared.inFlight.includes(subId)&&s.pools[subId]?.left>0&&s.pools[subId]?.week>0);
    if(consent.allowExhaustSubscription&&!consent.allowLedgerFallback&&subStillHasQuota)r.enabled=false;
    const cap=pWin?.limits.tokens??A.quotaCap(id,shared.limits);
    const used=(pWin?.spent.tokens??0)+(pWin?.held.tokens??0);
    const leftPct=consent.allowLedgerFallback?100:Math.max(0,Math.floor((cap-used)/Math.max(1,cap)*100));
    r.left=leftPct;r.week=leftPct;r.used=pWin?.spent.tokens??0;
    if(pWin?.until){
     const mins=Math.max(1,Math.ceil((Date.parse(pWin.until)-Date.now())/60000));
     r.minutes=Math.min(300,mins);
    }
    if(r.walletVerified&&r.walletCents<=0)r.enabled=false;
    if(leftPct<=0&&!consent.allowLedgerFallback)r.enabled=false;
    if(r.enabled&&s.resourceNotes){
     const walletNote=r.walletVerified?' · 钱包余 '+money(r.walletCents):' · 未接余额查询';
     s.resourceNotes[id]='独立本地窗口 · 余 '+leftPct+'% ('+used+'/'+cap+' Token)'+walletNote;
    }else if(r.walletVerified&&r.walletCents<=0&&s.resourceNotes){
     s.resourceNotes[id]='账户余额已耗尽（¥0.00），请先充值';
    }
   }
   if(id==='ds'){
    r.cash=Math.max(0,Math.min(r.cash-shared.held.apiCents,Math.min(p.apiCents,profileCents)-cost,shared.remaining.apiCents));
    r.models=r.models.filter(R.dsModel);
    const price=r.pricing;
    if(!r.models.length||!r.cash||!profile||!process.env.DEEPSEEK_API_KEY?.trim()||t?.ds?.state!=='ok'||
       !price||![price.hit,price.miss,price.output].every(v=>Number.isFinite(v)&&Math.round(v*10000)/10000===v)||price.hit<0||price.hit>price.miss||
       price.miss<=0||price.output<=0)r.enabled=false;
   }
   if(wasEnabled&&!r.enabled&&s.resourceNotes&&!(r.walletVerified&&r.walletCents<=0))
    s.resourceNotes[id]=(s.resourceNotes[id]||'')+(blocked?' · 上次用量待核对':busy?' · 其他任务正在使用此订阅':' · 本次不可执行');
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
  const described=R.describe(s);
  const bands={};
  for(const id of R.all(s)){
   bands[id]={};
   for(const task of described){
    const key=task.level+':'+task.n;
    if(!bands[id][key])bands[id][key]=estimateBand(shared.memory,id,task.level,task.n,shared.floors?.[id]?.[task.n]??0);
   }
  }
  s.executionBudget={
   floors:shared.floors,
   bands,
   poolCalls,
   poolTokens,
   poolIsolated:shared.poolIsolated,
   allowBorderline:!!consent.allowBorderline,
   allowExhaustSubscription:!!consent.allowExhaustSubscription,
   allowRunToExhaustion,
   calls:shared.poolIsolated?planRemCalls:Math.min(shared.remaining.calls,planRemCalls),
   tokens:shared.poolIsolated?planRemTokens:Math.min(shared.remaining.tokens,planRemTokens)
  };
  return {original,requests,shared:safeSummary(shared),poolTokens,rawPoolTokens,planRemTokens,resets,consent};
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
  status(id);controller?.abort();return status(id);
 }
 function parseAuth(res){
  if(res===true)return {ok:true,consent:normalizeConsent()};
  if(res&&typeof res==='object'&&res.ok===true)return {ok:true,consent:normalizeConsent(res.consent)};
  return {ok:false,consent:normalizeConsent()};
 }
 function begin(planId,data){
  if(current?.planId===planId){
   if(['confirmation_required','budget_stop'].includes(current.state)&&current.decision&&runtime){
    let auth=null;
    if(authorize){
     const got=parseAuth(authorize(planId,{continue:true,decision:current.decision}));
     if(got.ok)auth=got.consent;
    }else{
     auth=readConsent(root,planId,{kind:'continue',consume:true});
    }
    if(auth)return resumeJob(planId,auth);
   }
   return status(planId);
  }
  if(current?.state==='running')throw Error('已有执行进行中。');
  if(!data?.parts?.length||data.question||data.restored)throw Error('须先澄清需求并在当前会话新建计划。');
  const parts=structuredClone(data.parts),targets=files(parts),ticket=permit(root,planId),out=path.join(root,planId);
  if(rootOf(root)!==root||fs.lstatSync(out,{throwIfNoEntry:false}))throw Error('目录已改变或计划已经启动，不可重复执行。');
  B.checkRoles(B.resources(profile?{profile}:{demo:true}).s,parts);
  // A broker never accepts filesystem tickets. Its operator channel is separate.
  let consent=normalizeConsent();
  if(authorize){
   const got=parseAuth(authorize(planId));
   if(!got.ok)return {planId,state:'awaiting_confirmation',executed:false,limits:p,targets};
   consent=got.consent;
  }else{
   const st=fs.lstatSync(ticket,{throwIfNoEntry:false});
   if(!st)return {planId,state:'awaiting_confirmation',executed:false,limits:p,targets};
   checkTicket(st);
   consent=readConsent(root,planId,{kind:'consent',consume:true})??normalizeConsent();
  }
  ledger.recover();
  fs.mkdirSync(out,{mode:0o700});
  if(!authorize)fs.unlinkSync(ticket);
  controller=new AbortController();
  current={planId,state:'running',executed:false,limits:p,targets,initialScanMs:null,receipts:[],decisions:[],tokens:0,estimatedCents:0,completed:[],notices:[],rechargeReminder:false};
  runtime={parts,out,done:new Map(),spent:{},avoid:new Set(),attempts:{},last:{},cost:0,consent};
  const job=current,signal=controller.signal;
  completion=run(job,signal,runtime).catch(()=>{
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
 function resumeJob(planId,extraConsent){
  if(!current||current.planId!==planId||!runtime||!['confirmation_required','budget_stop'].includes(current.state)||!current.decision)
   throw Error('当前计划不在等待确认状态。');
  const merged=normalizeConsent(Object.fromEntries(CONSENT_KEYS.map(k=>[k,Boolean(runtime.consent[k]||extraConsent[k])])));
  runtime.consent=merged;
  const accepted=current.decision.kind;
  delete current.decision;
  current.state='running';
  current.decisions.push({at:new Date().toISOString(),action:'user_consent',accepted,consent:merged});
  controller=new AbortController();
  const job=current,signal=controller.signal;
  completion=run(job,signal,runtime).catch(()=>{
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
 async function run(job,signal,ctx){
  const {parts,out,done,spent,avoid,attempts}=ctx;
  job.stage='scan';
  const refresh=()=>abortable(scan,signal);
  let t=job.initialScanMs===null?await measure(job,'initialScanMs',refresh):await refresh();
  let conflicts=0;
  job.shared=safeSummary(ledger.view({resets:resetsOf(t)}));
  const stop=state=>{job.state=state};
  while(done.size<parts.length){
   if(signal.aborted)return stop('cancelled');
   if(job.receipts.length>=p.maxCalls&&!ctx.consent.allowLedgerFallback)return stop('budget_stop');
   if(job.tokens>=p.stopAfterTokens&&!ctx.consent.allowBorderline&&!ctx.consent.allowLedgerFallback)return stop('budget_stop');
   job.stage='routing';
   const {s,profileCents}=B.resources({profile,telemetry:t,strict:true});
   B.checkRoles(s,parts);
   const {original,requests,shared,poolTokens,rawPoolTokens,planRemTokens,resets}=prepare(s,{avoid,cost:ctx.cost,job,profileCents,parts,done,consent:ctx.consent});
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
    if(ctx.last[n]&&ctx.last[n]!==r.id)changes.push({task:n,from:ctx.last[n],to:r.id,reason:avoid.has(ctx.last[n])?'worker_unavailable':useAlt&&first.rows[k].id===ctx.last[n]&&pressured.includes(ctx.last[n])?'token_threshold':'fresh_quota_or_reservation'});
   });
   job.decisions.push({at:t.at,assigned:next,changes,revision:shared.revision,remaining:shared.remaining,
    resetBoundaries:job.receipts.at(-1)?.resetBoundaries??[]});ctx.last=next;
   const evalOut=evaluateDecision(s,result,{shared,t,consent:ctx.consent,avoid,poolTokens,rawPoolTokens,planRemTokens,original});
   for(const msg of evalOut.notices)if(!job.notices.includes(msg))job.notices.push(msg);
   if(evalOut.rechargeReminder)job.rechargeReminder=true;
   if(evalOut.hardExhausted){
    job.exhausted=evalOut.hardExhausted;
    return stop('exhausted');
   }
   if(evalOut.decision){
    job.decision=evalOut.decision;
    return stop(evalOut.decision.blockedByPlanCap?'budget_stop':'confirmation_required');
   }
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
   const rec={task:i+1,target,...route,estimatedTokens:row.n,...(row.estimateBand?{estimateBand:row.estimateBand}:{}),
    durationMs:null,scanMs:null,usage:null,usageStatus:'unknown',attempt:escalate+1,before:readings(t),state:'running'};
   const key=job.planId+':'+rec.task+':'+rec.attempt;
   const hold=id==='ds'?result.quotes[k].ds.hold:0;
   const adapter=A.get(id);
   const ledgerOverride=ctx.consent.allowLedgerFallback&&adapter?.quotaMode==='ledger'?'exhaustion':
    ctx.consent.allowBorderline?'borderline':undefined;
   job.stage='ledger';
   const outcome=ledger.reserve({id:key,pool:id,tokens:row.reservedTokens,estimate:row.n,apiCents:hold,revision:shared.revision,
    level:row.level,override:ledgerOverride,windowUntil:resets[id],resets});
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
   job.shared=safeSummary(ledger.view({resets}));
   if(signal.aborted||rec.state==='cancelled'){rec.state='cancelled';return stop('cancelled')}
   if(rec.state==='timeout')return stop('timeout');
   job.stage='scan';
   t=await measure(rec,'scanMs',refresh);rec.after=readings(t);
   rec.resetBoundaries=boundaries(rec.before,rec.after);
   if(signal.aborted){rec.state='cancelled';return stop('cancelled')}
   // Exhausted wallet / quota handling: distinguish true account exhaustion cleanly.
   const isExhaustedErr=rec.state==='quota_exhausted'||
    (rec.state==='provider_limit'&&((adapter?.quotaMode==='ledger'&&ctx.consent.allowLedgerFallback)||id==='ds'));
   if(isExhaustedErr){
    avoid.add(id);
    const hasOtherReady=R.all(s).some(other=>other!==id&&!avoid.has(other)&&A.has(other)&&
     (A.get(other).quotaMode==='ledger'?t?.[other]?.state==='ok':t?.[other]?.state==='ok'&&t[other].windows?.every(w=>w.remaining>0)));
    if(!hasOtherReady){
     const poolName=R.name(s,id),needsTopUp=adapter?.quotaMode==='ledger'||id==='ds';
     job.exhausted={pool:id,poolName,reason:rec.state,rechargeRequired:needsTopUp,
      message:poolName+(needsTopUp?' 账户余额或额度已耗尽，任务已停止，请充值后重试。':' 会员额度已耗尽，任务已停止。')};
     if(needsTopUp)job.rechargeReminder=true;
     return stop('exhausted');
    }
    if(rec.attempt<2&&job.receipts.length<p.maxCalls&&job.shared.remaining.calls){
     attempts[i]=rec;continue;
    }
    if(rec.usageStatus==='unknown')return stop('exhausted');
   }
   // A balance delta can include unrelated activity. It cannot repair missing usage.
   if(rec.usageStatus==='unknown')return stop(rec.state==='invalid_output'?'missing_usage':rec.state);
   if(id==='ds'&&rec.usage)ctx.cost+=Math.max(rec.estimatedCents,rec.after.dsCents===null?0:rec.before.dsCents-rec.after.dsCents);
   const entries=response.error?null:outputs(task,response.content);
   if(!entries){
    rec.state=response.error||'invalid_output';
    if(rec.attempt>=2||!['invalid_output','provider_limit','quota_exhausted','missing','launch'].includes(rec.state))return stop(rec.state==='quota_exhausted'?'exhausted':rec.state);
    if(rec.state==='invalid_output'&&rec.usageStatus!=='confirmed')return stop('missing_usage');
    if(job.receipts.length>=p.maxCalls||(!job.shared.poolIsolated&&!job.shared.remaining.calls)){
     rec.retryBlockedBy='call_limit';return stop(rec.state==='quota_exhausted'?'exhausted':rec.state);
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
 return {begin,status,cancel,prepare,evaluate:(s,result,prep)=>evaluateDecision(s,result,{shared:prep.shared,t:s.telemetry,consent:prep.consent,poolTokens:prep.poolTokens,rawPoolTokens:prep.rawPoolTokens,planRemTokens:prep.planRemTokens,original:prep.original}),
  budget:(t)=>safeSummary(ledger.view({resets:t?resetsOf(t):{}})),limits:{...p},wait:()=>completion,close:()=>controller?.abort()};
}
module.exports={executor,formats,files,manifest,policy,environment,boundaries,evaluateDecision,resetsOf};