'use strict';
const {lifecycleView,classifyJobLifecycle}=require('./job-lifecycle.cjs');
const fs=require('node:fs'),path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {rootOf,claim,strictGrant,risks,validPlanId}=require('./approve.cjs');
const R=require('./router.js'),B=require('./bridge.cjs'),T=require('./telemetry.cjs');
const A=require('./adapters.cjs');
const W=require('./workers.cjs');
const {openLedger,taskBand,outputPrior}=require('./ledger.cjs');
const MF=require('./model-filter.cjs'),K=require('./routing-kernel.cjs');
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
const subscriptions=()=>A.all().filter(a=>a.kind==='subscription'&&a.quotaMode==='live'&&A.isEnabled(a));
const poolTelemetry=(t,id)=>t?.[id]??t?.[A.get(id)?.adapterId];
const poolWindows=(t,id)=>id==='agyPartner'?MF.partnerWindowsOf(t):poolTelemetry(t,id)?.windows??[];
function resetsOf(t){
 const resets={};
 for(const {id} of subscriptions()){
  const w=poolWindows(t,id).find(x=>x.minutes===300&&x.reset);
  if(w)resets[id]=w.reset;
 }
 return resets;
}
function safeSummary(v){
 const {pending,...budget}=v;
 return {...budget,unresolved:pending.filter(r=>r.state==='unknown').length};
}
function budgetOf(t,ledger=openLedger()){
 return safeSummary(ledger.view({resets:t?resetsOf(t):{}}));
}
function boundaries(before,after){
 const events=[];
 for(const {id} of subscriptions()){
  for(const w of before[id]||[]){
   const at=Date.parse(w.reset);
   if(at>Date.parse(before.at)&&at<=Date.parse(after.at))
    events.push({pool:id,minutes:w.minutes,expectedReset:w.reset});
  }
 }
 return events;
}
function clampEffortForAgent(agent,modelId,effort,telemetry){
 if(agent==='agy'){
  if(!telemetry?.agy?.capabilities?.effort)return null;
  if(/-xhigh$/i.test(modelId))return telemetry.agy.capabilities.xhigh?'xhigh':null;
  return ['low','medium','high'].includes(effort)?effort:'medium';
 }
 if(agent==='codex'){
  if(effort==='ultra'&&!/^gpt-(?:6\.[1-9]|[7-9])/i.test(modelId))return 'max';
  if((effort==='xhigh'||effort==='max')&&!/^gpt-6/i.test(modelId))return 'high';
  return effort;
 }
 if(agent==='dsh')return ['off','low','high','max'].includes(effort)?effort:'low';
 if(agent==='mcode'){
  if(/^MiniMax-M(?:3|2\.7(?:-highspeed)?)$/i.test(modelId))return null;
  return ['low','medium','high','xhigh','max'].includes(effort)?effort:'medium';
 }
 return effort;
}
const ROLE_5D_MAP=Object.freeze({
 proposal:'proposal',architecture:'proposal',review:'review',acceptance:'acceptance',
 implementation:'implementation',coding:'implementation',frontend:'implementation',backend:'implementation',
 testing:'general',docs:'general',general:'general'
});
const DIFF_5D_MAP=Object.freeze({easy:'low',normal:'medium',hard:'high',low:'low',medium:'medium',high:'high'});
const EFFORT_5D_VALID=new Set(['off','low','medium','high','xhigh']);
function toRole5D(role){return Object.hasOwn(ROLE_5D_MAP,role)?ROLE_5D_MAP[role]:'general'}
function toDifficulty5D(level){return Object.hasOwn(DIFF_5D_MAP,level)?DIFF_5D_MAP[level]:'medium'}
function toEffort5D(effort,level='normal'){
 if(EFFORT_5D_VALID.has(effort))return effort;
 if(effort==='max'||effort==='ultra')return 'xhigh';
 if(effort==='minimal')return 'low';
 return level==='hard'?'high':level==='easy'?'low':'medium';
}
const taskMetaOf=part=>({
 constraintIR:part.constraintIR,text:part.text,riskText:part.riskText??part.text,role:part.role,highRisk:Boolean(part.highRisk),blocking:Boolean(part.blocking),
 privacy:part.privacy,attachments:part.attachments,contextTokens:part.contextTokens,requiredSpecialties:part.requiredSpecialties,
 inputTokens:part.inputTokens,outputTokens:part.outputTokens,localOnly:part.localOnly,
 requiresVision:part.requiresVision,requiresAudio:part.requiresAudio,requiresVideo:part.requiresVideo,
 structuredOutput:part.structuredOutput,requiresStructuredOutput:part.requiresStructuredOutput,minAbility:part.minAbility
});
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
 const live={};
 for(const {id} of subscriptions()){
  const wins=poolWindows(t,id);
  if(wins.length||t[id])live[id]=wins.map(({minutes,remaining,reset,group})=>({minutes,remaining,reset,group}));
 }
 const ledger=Object.fromEntries(A.all().filter(a=>a.quotaMode==='ledger'&&t[a.id]).map(a=>[a.id,{state:t[a.id].state,version:t[a.id].version??null}]));
 return {at:t.at,...live,dsCents:t.ds?.state==='ok'?t.ds.cents:null,...(Object.keys(ledger).length?{ledger}:{})};
}
const hold=reason=>({decision:'HOLD_AND_ESCALATE',reason,assignment:null});
function snapshotFor(s,telemetry,ledgerView,nowMs){
 const enabledPools=new Set(R.all(s).filter(id=>s.pools[id].enabled&&A.isEnabled(A.get(id))));
 return K.dispatchSnapshot({telemetry,ledgerView,enabledPools,nowMs});
}
function resolveRoutes(s,row,telemetry,snapshot,{previousRoute,escalate=0,taskMeta={},mode=s.mode,failureSummary}={}){
 const tier=['fast','standard','deep'][Math.min(2,Math.max(0,['easy','normal','hard'].indexOf(row.level)+escalate))];
 const roleIndex=typeof row.role==='number'?row.role:R.defaultRoles.indexOf(taskMeta.role);
 const task={...taskMeta,level:row.level,role:taskMeta.role??row.role,
  text:taskMeta.riskText??taskMeta.text??row.text??''};
 const policy={mode,constrain({poolSnap,family,modelId,effort}){
  const id=poolSnap.poolId,pool=s.pools[id],tel=poolTelemetry(telemetry,id);
  if(!pool?.enabled||!pool.models?.includes(modelId)||!tel?.models?.includes(modelId))return null;
  const manual=pool.tiers?.[tier];
  if(manual&&manual!==modelId)return null;
  const entry=tel.modelCatalog?.find(x=>x.id===modelId);
  if(tel.capabilities?.structured===false||tel.modelCatalog?.length&&!entry)return null;
  if(entry?.hidden||entry?.workerEligible===false||entry?.supportedEfforts?.length&&!entry.supportedEfforts.includes(effort))return null;
  const effective=clampEffortForAgent(poolSnap.adapterId,modelId,effort,telemetry);
  if(effective!==null&&effective!==effort)return null;
  // For a model with no effort flag, only a slug-encoded level or its native
  // default can be scored. Never silently send a different supported level.
  if(effective===null&&!/-(low|medium|high|xhigh)$/i.test(modelId)&&effort!==family.defaultEffort)return null;
  const band=s.executionBudget?.bands[id]?.[row.index];
  // Budget feasibility and any explicit borderline approval use the same
  // reservation as the DAG solver, not another standalone token prior.
  const tokens=band?Math.min(band.expected,s.executionBudget.poolTokens[id]):undefined;
  return {priorAbility:s.abilities[id]?.[roleIndex],tokens};
 }};
 const previous=previousRoute;
 const failure=failureSummary??(previous&&{failureType:previous.state,failedModel:previous.model,failedEffort:previous.effort});
 const isTruncation=previous?.errorCategory==='truncation'||previous?.state==='truncation';
 const isProtocol=previous?.errorCategory==='protocol_error';
 const isFormatRetry=previous?.errorCategory==='format_error'&&previous?.state!=='invalid_output';
 const upgrade=previous&&!isTruncation&&!isProtocol&&(!previous.state||['invalid_output','format_error','quality_failure'].includes(previous.state));
 let result;
 if(isTruncation){
  const targetEffort=previous.cappedEffort??previous.effort;
  const rank=R.rankCandidatesV2({...task,preferredPool:previous.pool},snapshot,policy);
  const kept=rank.ranked.filter(p=>p.poolId===previous.pool&&p.modelId===previous.model&&(targetEffort===null||p.effort===targetEffort));
  if(!kept.length)return hold('no_truncation_retry_candidate');
  result={decision:'ALLOW',ranked:kept,rejections:rank.rejections};
 }else if(upgrade){
  if(!previous.v2)return hold('missing_previous_assignment');
  result=R.escalateCandidateV2(task,{...previous.v2,modelId:previous.model,effort:previous.effort,failure},snapshot,policy);
  if(!result.ok){
   if(isFormatRetry&&(result.reason==='no_monotonic_jump_candidate'||result.nonQualityFailure)){
    const rank=R.rankCandidatesV2({...task,preferredPool:previous.pool},snapshot,policy);
    const same=rank.ranked.filter(p=>p.poolId===previous.pool&&p.modelId===previous.model);
    if(!same.length)return hold(result.reason);
    result={decision:'ALLOW',ranked:same,rejections:rank.rejections,retryHint:'retry_with_schema_hint'};
   }else return hold(result.reason);
  }
 }else{
  if(previous)task.excludePools=[...(task.excludePools??[]),previous.pool];
  result=R.rankCandidatesV2(task,snapshot,policy);
 }
 const routes={};
 for(const pick of result.ranked){
  const {poolId:pool,adapterId,modelId:model}=pick;
  if(Object.hasOwn(routes,pool))continue;
  const effort=clampEffortForAgent(adapterId,model,pick.effort,telemetry);
  const assignment=Object.freeze({poolId:pool,adapterId,modelId:model,effort});
  const notes=snapshot.pools[pool].pendingEvaluation?.length?['发现未收录新模型待评估（pending_evaluation）']:[];
  const compactFailure=isTruncation
   ?R.summarizeFailureCompact({failureType:'truncation',error:'widen_output_ceiling',failedModel:previous.model,failedEffort:previous.effort})
   :result.retryHint
    ?R.summarizeFailureCompact({failureType:'format_error',error:result.retryHint,failedModel:previous.model,failedEffort:previous.effort})
    :failure?R.summarizeFailureCompact(failure):null;
  routes[pool]={decision:'ALLOW',assignment,pool,tier,executor:adapterId,model,effort,notes,ability:pick.ability,
   v2:{familyId:pick.familyId,slot:pick.slot,passProb:pick.passProb,ecp:pick.ecp,rankCost:pick.rankCost,
    shadowLambda:pick.shadowLambda,risk:pick.risk,priorAbility:pick.priorAbility,
    ...(compactFailure?{compactError:compactFailure}:{}),
    ...(upgrade&&result.cascadeStep?{cascadeStep:result.cascadeStep,passProbJump:Math.round((pick.passProb-previous.v2.passProb)*10000)/10000}:{})}};
 }
 if(Object.keys(routes).length)return {decision:'ALLOW',routes,rejections:result.rejections??[]};
 return {...hold(result.rejections?.length?result.reason:snapshot.reason??'no_eligible_v2_candidate'),rejections:result.rejections??[]};
}
function prepareTelemetryRoutes(s,telemetry,{nowMs}={}){
 const snapshot=snapshotFor(s,telemetry,undefined,nowMs);
 for(const row of R.describe(s)){
  const part=s.parts[row.index];
  const result=resolveRoutes(s,row,telemetry,snapshot,{taskMeta:taskMetaOf(part)});
  part.dispatch={routes:result.routes??{},reason:result.reason,rejections:result.rejections??[]};
 }
}
function recommendRouteV2(s,pool,row,telemetry,options={}){
 if(!s?.pools?.[pool]||!telemetry)return hold('missing_pool_or_telemetry');
 const prepared=s.parts?.[row.index]?.dispatch;
 if(prepared&&!options.previousRoute&&!options.escalate)
  return prepared.routes[pool]??hold(prepared.reason??'pool_not_admitted');
 const snap=snapshotFor(s,telemetry,options.ledgerView,options.nowMs);
 const result=resolveRoutes(s,row,telemetry,snap,options);
 return result.routes?.[pool]??hold(result.reason??'pool_not_admitted');
}
// The final check runs synchronously after reservation and immediately before
// ledger.submit. It reopens the registry, and checks both live directories.
function stillEligible(check,args,assignment){
 if(!check||!assignment||assignment.poolId!==args.id||assignment.modelId!==args.model||
    assignment.effort!==args.effort||assignment.adapterId!==A.get(args.id)?.adapterId)return false;
 const {s,row,telemetry,shared,options}=check;
 const snap=snapshotFor(s,telemetry,shared);
 const current=resolveRoutes(s,row,telemetry,snap,options).routes?.[args.id]?.assignment;
 return current?.modelId===args.model&&current.adapterId===assignment.adapterId&&current.effort===args.effort;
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
 if(typeof content!=='string'||!content.trim()||content.includes('\0')||!W.checkCandidateBudget(content).ok)return false;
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
 const usage=W.normalizeUsage(response?.usage??{});
 // A metered request needs an input/output split to price the receipt.
 // CLI exitCode === 0 alone never confirms billing when usage is missing.
 if(usage&&(rec.pool!=='ds'||usage.input!==null&&usage.output!==null)){
  rec.usage=usage;rec.usageStatus='confirmed';rec.usageSource='official_receipt';
 }else{
  const preflight=response?.submitted===false||response?.submitted==null&&
   ['missing','launch','context_limit','no_key'].includes(response?.error);
  const notSent=preflight&&response?.error&&response?.usage==null;
  rec.usageStatus=notSent?'not_submitted':'unknown';
  rec.usageSource=notSent?null:'unknown';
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
function evaluateDecision(s,result,opts){
 const out=assess(s,result,opts),d=out.decision;
 if(!d)return out;
 const i=opts.original?.indexOf(d.task-1)??d.task-1;
 const band=s.executionBudget.bands[d.pool][i];
 const expectedTokens=band.expected,maxTokens=Math.min(expectedTokens,opts.poolTokens[d.pool]);
 const attempt=(opts.attempts?.[d.task-1]?.attempt??0)+1;
 d.estimateBand=band;d.decisionId=randomUUID();
 if(opts.planId)d.grant=strictGrant({planId:opts.planId,decisionId:d.decisionId,pool:d.pool,kind:d.kind,
  task:d.task,attempt,calls:1,maxTokens,expectedTokens});
 d.prompt+=' 仅限任务 '+d.task+' 的第 '+attempt+' 次尝试，使用 '+d.pool+' 池 1 次，最多预留 '+num(maxTokens)+
  ' Token。当前计划与跨计划预算取较小值后，可用  '+s.executionBudget.calls+' 次、'+num(opts.planRemTokens)+' Token，上限不变。实际消耗可能超出预估。';
 return out;
}
function assess(s,result,{shared,t,consent={},avoid=new Set(),previousFallback=false,poolTokens,planRemTokens,original,redlinePct=redlineThreshold(),lowBalanceCents=lowBalanceThreshold()}){
 const notices=[];
 let rechargeReminder=false,hardExhausted=null,decision=null;
 const pending=s.parts;
 const readyIdx=result.rows.findIndex((r,j)=>r.id!=='stop'&&!pending[j].after.length);
 const k=readyIdx>=0?readyIdx:result.rows.findIndex((r,j)=>!pending[j].after.length);
 if(k<0)return {decision,notices,rechargeReminder,hardExhausted};
 const row=result.rows[k],taskNum=(original?original[k]:row.index)+1;
 const livePools=subscriptions().map(a=>a.id);
 const state=id=>poolTelemetry(t,id)?.state;
 const subDetected=livePools.filter(id=>s.pools[id]&&state(id)&&state(id)!=='missing');
 const guard=id=>id==='agyPartner'?Math.max(20,redlinePct):redlinePct;
 const isSubExhausted=id=>state(id)==='blocked'||state(id)==='ok'&&(s.pools[id].left<=0||s.pools[id].week<=0);
 const subHasHeadroom=id=>!avoid.has(id)&&state(id)==='ok'&&!shared.blocked.includes(id)&&!shared.inFlight.includes(id)&&
  s.pools[id].enabled!==false&&s.pools[id].left>0&&s.pools[id].week>0;
 const subLiveButGuarded=id=>subHasHeadroom(id)&&s.pools[id].models?.length>0&&poolTelemetry(t,id)?.capabilities?.structured!==false;
 const allSubsExhausted=subDetected.length>0&&subDetected.every(isSubExhausted);

 const walletZero=(poolId,poolName)=>({pool:poolId,poolName,reason:'wallet_zero',walletCents:0,rechargeRequired:true,
  message:poolName+' 账户余额已耗尽（¥0.00），请先充值后再继续。'});
 const nearRedline=(id,detail)=>{
  const p=s.pools[id],req=result.quotes[k][id]?.req||{},poolName=R.name(s,id);
  const afterShort=Math.max(0,p.left-(req.left||0)),afterWeek=Math.max(0,p.week-(req.week||0));
  return {kind:'near_redline',action:'ask_user',option:'allowExhaustSubscription',pool:id,poolName,task:taskNum,
   currentRemainingPct:{short:p.left,week:p.week},projectedRemainingPct:{short:afterShort,week:afterWeek},redlinePct:guard(id),
   prompt:poolName+' 当前短期余 '+p.left+'%、周余 '+p.week+'%，'+detail+'（'+
    (detail.includes('执行')?'短期余约 ':'预计执行后短期余 ')+afterShort+'%、周余约 '+afterWeek+'%）。是否允许本次使用保护区额度？'};
 };

 // 1. Hard wallet exhaustion (verified CNY balance <= 0) when no pool can run.
 if(row.id==='stop'){
  const zeroWallet=A.all().find(a=>a.quotaMode==='ledger'&&t?.[a.id]?.state==='ok'&&s.pools[a.id]?.walletVerified&&s.pools[a.id]?.walletCents<=0);
  if(zeroWallet&&!subDetected.some(subLiveButGuarded)){
   hardExhausted=walletZero(zeroWallet.id,R.name(s,zeroWallet.id));
   return {decision,notices,rechargeReminder:true,hardExhausted};
  }
 }

 // 2. Subscription pool approaching redline (<= redlinePct% or blocked only by guard while > 0%).
 if(!consent.allowExhaustSubscription){
  const anyGreenSub=subDetected.some(o=>subHasHeadroom(o)&&s.pools[o].left>guard(o)+10&&s.pools[o].week>guard(o)+5);
  if(livePools.includes(row.id)){
   const p=s.pools[row.id],req=result.quotes[k][row.id]?.req||{};
   if(Math.max(0,p.left-(req.left||0))<=guard(row.id)||Math.max(0,p.week-(req.week||0))<=guard(row.id)){
    decision=nearRedline(row.id,'执行任务 '+taskNum+' 后预计逼近红线');
    return {decision,notices,rechargeReminder,hardExhausted};
   }
  }else if((row.id==='stop'&&!row.budgetBlock)||(!s.executionBudget.scope&&!anyGreenSub&&A.get(row.id)?.quotaMode==='ledger')){
   const guarded=subDetected.find(id=>{
    const pool=s.pools[id],q=result.quotes[k][id];
    if(!subLiveButGuarded(id)||!pool.enabled||!q?.q||row.fixed&&row.preferred!==id||
       s.parts[k].privacy==='local_only'||!s.executionBudget.poolCalls[id]||
       poolTokens[id]<s.executionBudget.bands[id][k].expected)return false;
    if(q.block&&!['短期额度保护','周额度保护','预留后额度不足'].includes(q.block))return false;
    if(q.req.left>pool.left||q.req.week>pool.week)return false;
    return !!q.block||pool.left-q.req.left<=guard(id)||pool.week-q.req.week<=guard(id);
   });
   if(guarded){
    decision=nearRedline(guarded,'已逼近保护红线');
    return {decision,notices,rechargeReminder,hardExhausted};
   }
  }
 }

 // 3. Only request fallback for an actually eligible selected pool.
 const fallbackNeeded=allSubsExhausted||previousFallback||livePools.some(id=>avoid.has(id));
 if(fallbackNeeded&&A.get(row.id)?.quotaMode==='ledger'&&!consent.allowLedgerFallback){
  const targetId=row.id;
  const pool=s.pools[targetId],poolName=R.name(s,targetId);
  const subNames=subDetected.map(id=>R.name(s,id)).join('、');
  const walletVerified=!!pool?.walletVerified,walletCents=pool?.walletCents??null;
  const reason=allSubsExhausted?'会员制额度（'+subNames+'）已耗尽。':'会员池本轮未选用，切换需单独确认。';
  const prompt=reason+'是否改用 '+poolName+'？'+
   (walletVerified?'同账户钱包余 '+money(walletCents)+'。':'未接入余额查询，可能产生费用或因余额不足失败。');
  decision={kind:'fallback_to_ledger_agent',action:'ask_user',option:'allowLedgerFallback',pool:targetId,poolName,task:taskNum,
   exhaustedPools:subDetected.filter(isSubExhausted),walletVerified,walletCents,walletUnverified:!walletVerified,prompt};
  return {decision,notices,rechargeReminder,hardExhausted};
 }

 // 4. Ledger agent with verified API balance running low -> ask user & attach recharge reminder if continued.
 if(row.id!=='stop'&&A.get(row.id)?.quotaMode==='ledger'){
  const pool=s.pools[row.id],poolName=R.name(s,row.id);
  const band=s.executionBudget.bands[row.id][k];
  if(pool?.walletVerified){
   const walletCents=pool.walletCents??0;
   if(walletCents<=0){
    hardExhausted=walletZero(row.id,poolName);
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
  }else{
   notices.push('提醒：'+poolName+' 未接入官方余额查询，仅按本地账本预留，无法核实实际余额。');
  }
 }

 // 5. Borderline token estimate in swing zone (remaining >= band.low && remaining < hold).
 if(row.id==='stop'&&row.budgetBlock==='Token 预算不足'&&!consent.allowBorderline){
  const candidates=[];
  for(const id of R.all(s)){
   const q=result.quotes[k][id];
   if(!s.pools[id].enabled||(q?.block&&q.block!=='历史用量或 Token 上限限制'))continue;
   const band=s.executionBudget.bands[id][k];
   const hold=band.expected;
   const pRem=poolTokens[id]??planRemTokens;
   const rem=Math.min(planRemTokens,pRem);
   if(s.executionBudget.poolCalls[id]>0&&hold<=planRemTokens&&rem>=band.low&&rem<hold){
    candidates.push({id,band,hold,rem,score:q?.score??0});
   }
  }
  candidates.sort((a,b)=>b.score-a.score);
  if(candidates.length){
   const c=candidates[0],poolName=R.name(s,c.id);
   decision={kind:'borderline_budget',action:'ask_user',option:'allowBorderline',pool:c.id,poolName,task:taskNum,
    estimateBand:c.band,expectedTokens:c.hold,reservedTokens:c.rem,remainingTokens:c.rem,shortfallTokens:c.hold-c.rem,
    prompt:'任务 '+taskNum+' 预估消耗 '+num(c.hold)+' Token（摇摆区间 '+num(c.band.low)+'–'+num(c.band.high)+'），略超 '+poolName+' 当前余量 '+num(c.rem)+'（差 '+num(c.hold-c.rem)+' Token），但保守下界仍在余量内。请询问使用者是否放行本次执行，还是暂停？'};
  }
 }
 return {decision,notices,rechargeReminder,hardExhausted};
}
function makePreparer(ledger,p,profile){
 // Both the approval preview and each dispatch start from a fresh resource state.
 return function prepare(s,{avoid=new Set(),cost=0,job,profileCents=p.apiCents,parts=s.parts,done=new Map(),grants=[],attempts={},materials,snapshot}={}){
  const scope=grants[0];
  const consent=Object.fromEntries(grants.map(g=>[risks[g.kind],true]));
  const targets=job?.targets??files(parts);
  const t=s.telemetry;
  const resets=resetsOf(t);
  const shared=ledger.view({resets});
  // A risk grant can narrow a pool hold, never the plan or the cross-plan gate.
  const total=shared.global.remaining;
  const planRemCalls=Math.min(total.calls??Infinity,Math.max(0,p.maxCalls-(job?.receipts.length??0)));
  const planRemTokens=Math.min(total.tokens??Infinity,Math.max(0,p.stopAfterTokens-(job?.tokens??0)));
  const poolCalls={},poolTokens={};
  for(const id of R.all(s)){
   const r=s.pools[id],wasEnabled=r.enabled,adapter=A.get(id);
   const isPartner=id==='agyPartner',partnerEnabled=isPartner&&process.env.ROUTELAB_AGY_PARTNER==='1';
   const tel=isPartner?t?.agy:t?.[id];
   r.models=(r.models||[]).filter(x=>R.slug(x)&&(!tel?.models?.length?false:tel.models.includes(x)));
   if(!t||!adapter||avoid.has(id)||!r.models.length)r.enabled=false;
   if(isPartner&&!partnerEnabled)r.enabled=false;
   const gid=shared.poolGroups?.[id]??(adapter?A.identityOf(id).budgetGroupId:null);
   const bg=gid?shared.budgetGroups?.[gid]:null;
   const groupBlocked=!!(bg?.frozen||(gid&&shared.blockedGroups?.includes(gid)));
   const groupExhausted=!!bg?.exhausted;
   const blocked=shared.blocked.includes(id)||groupBlocked,busy=id!=='ds'&&shared.inFlight.includes(id);
   if(blocked||busy||groupExhausted)r.enabled=false;
   if(id==='codex'&&t?.codex?.windows?.some(w=>w.minutes===300&&w.remaining<=0))r.enabled=false;
   if(id==='agy'&&(!t?.agy?.capabilities?.model||!t.agy.capabilities.structured||!r.models.every(R.gemini)))r.enabled=false;
   if(partnerEnabled&&(!t?.agy?.capabilities?.model||!t.agy.capabilities.structured||!r.models.every(m=>/^(claude|gpt)[- .]/i.test(m))||MF.partnerWindowsOf(t).some(w=>w.minutes===300&&w.remaining<=0)))r.enabled=false;
   const pWin=shared.pools?.[id];
   poolCalls[id]=Math.min(pWin?.remaining.calls??0,bg?.remaining.calls??Infinity,planRemCalls);
   poolTokens[id]=Math.min(pWin?.remaining.tokens??0,bg?.remaining.tokens??Infinity,planRemTokens);
   if(adapter?.quotaMode==='ledger'){
    if(t?.[id]?.state!=='ok'||t?.[id]?.capabilities?.structured===false)r.enabled=false;
    const cap=pWin?.limits.tokens??A.quotaCap(id,shared.limits);
    const used=(pWin?.spent.tokens??0)+(pWin?.held.tokens??0);
    const leftPct=Math.max(0,Math.ceil((cap-used)/Math.max(1,cap)*100));
    r.left=leftPct;r.week=leftPct;r.used=pWin?.spent.tokens??0;
    if(pWin?.until){
     const mins=Math.max(1,Math.ceil((Date.parse(pWin.until)-Date.now())/60000));
     r.minutes=Math.min(300,mins);
    }
    if(r.walletVerified&&r.walletCents<=0)r.enabled=false;
    if(leftPct<=0)r.enabled=false;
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
    s.resourceNotes[id]=(s.resourceNotes[id]||'')+(groupBlocked?' · 共享预算组已冻结':groupExhausted?' · 共享预算组已耗尽':blocked?' · 上次用量待核对':busy?' · 其他任务正在使用此订阅':' · 本次不可执行');
  }
  // Only the numeric hold enters a preview. Dependency content stays in memory.
  const original=parts.map((_,i)=>i).filter(i=>!done.has(i)&&(!scope||scope.task===i+1)),requests=[];
  if(scope&&(original.length!==1||parts[original[0]].after?.some(n=>!done.has(n-1))))throw Error('任务状态已变化。');
  s.parts=original.map(i=>{
   const part=parts[i],deps=part.after??[];
   const names=bundle(part.format);
   const task={target:targets[i],...(names?{files:names}:{}),request:part.text,role:R.roleNames(s)[part.role],
    dependencies:deps.map(n=>({file:targets[n-1],content:done.get(n-1)??''}))};
   if(materials)task.dependencies=materials;
   requests.push(task);
   const guardCents=s.pools.ds.enabled?R.apiCost(s.pools.ds,{
    input:Buffer.byteLength(JSON.stringify(task))+2048,cached:0,output:4096}):0;
   return {...part,taskNo:i+1,guardCents,after:deps.filter(n=>!done.has(n-1)).map(n=>original.indexOf(n-1)+1)};
  });
  const described=R.describe(s);
  // Use projected output for unresolved predecessors, then the actual UTF-8
  // bodies before dispatch. Keep the content out of the preview and journal.
  const dependencies=described.map((_,i)=>materials?
    Math.ceil(Buffer.byteLength(JSON.stringify(requests[i]))/3):requests[i].dependencies.reduce((sum,dep,j)=>{
   const source=parts[original[i]].after[j]-1;
   const count=done.has(source)?Math.ceil(Buffer.byteLength(dep.content)/3)
    :outputPrior(described[original.indexOf(source)].n);
   return sum+count;
  },0));
  const roleIds=s.roleIds||R.defaultRoles;
  const bands={};
  for(const id of R.all(s)){
   const adapterId=A.identityOf(id).adapterId;
   bands[id]=described.map(({level,n,role},i)=>{
    const role5d=toRole5D(roleIds[role]);
    const diff5d=toDifficulty5D(level);
    const effort5d=toEffort5D(null,level);
    return taskBand(shared.memory,id,level,n,shared.floors[id]?.[n]??0,dependencies[i],
     {memory5d:shared.memory5d,adapterId,model:'*',role:role5d,difficulty:diff5d,reasoningEffort:effort5d});
   });
  }
  s.executionBudget={
   floors:shared.floors,
   bands,
   poolCalls,
   poolTokens,
   poolIsolated:shared.poolIsolated,
   planTokens:planRemTokens,
   ...(scope?{scope:{task:scope.task,pool:scope.pool,maxTokens:scope.maxTokens,...consent}}:{}),
   calls:planRemCalls,tokens:planRemTokens
  };
  const snap=snapshot??snapshotFor(s,t,shared);
  const checks=described.map((row,k)=>{
   const part=s.parts[k],previousRoute=attempts[original[k]];
   const options={previousRoute,escalate:previousRoute?.attempt??0,taskMeta:taskMetaOf(part)};
   const result=resolveRoutes(s,row,t,snap,options);
   part.dispatch={routes:result.routes??{},reason:result.reason,rejections:result.rejections??[]};
   const role5d=toRole5D(roleIds[row.role]),diff5d=toDifficulty5D(row.level);
   for(const [pool,route] of Object.entries(part.dispatch.routes)){
    if(!route?.assignment)continue;
    bands[pool][k]=taskBand(shared.memory,pool,row.level,row.n,shared.floors[pool]?.[row.n]??0,dependencies[k],{
     memory5d:shared.memory5d,adapterId:route.assignment.adapterId,model:route.model,
     role:role5d,difficulty:diff5d,reasoningEffort:toEffort5D(route.effort,row.level)
    });
   }
   return {s,row,telemetry:t,shared,options};
  });
  return {original,requests,shared:safeSummary(shared),poolTokens,planRemTokens,resets,consent,attempts,checks};
 }
}

// Each branch sees the same complete model inventory. Only after admission
// do we price the scoped resource holds and outstanding operator approvals.
function waveOptions({profile,ledger,limits,telemetry,branches,shared,minimum=0},diagnostics=null){
 const prepare=makePreparer(ledger,limits,profile);
 const base=B.resources({profile,telemetry,strict:true}).s;
 const snapshot=snapshotFor(base,telemetry,shared);
 return branches.map((branch,index)=>{
  const s=R.copy(base),role=(s.roleIds||R.defaultRoles).indexOf(branch.role);
  if(role<0){diagnostics?.rejectedCandidates.push({branch:index+1,reason:'unknown_role'});return [];}
  s.telemetry=telemetry;
  s.parts=[{...branch,role,after:[],minAbility:Math.max(minimum,branch.minAbility??0)}];
  const prep=prepare(s,{materials:branch.materials,snapshot});
  for(const rej of s.parts[0].dispatch.rejections||[]){
   diagnostics?.rejectedCandidates.push({branch:index+1,...rej});
  }
  const task=prep.requests[0];
  if(prep.shared.revision!==shared.revision||!W.fitsPrompt(task)){
   diagnostics?.rejectedCandidates.push({branch:index+1,reason:prep.shared.revision!==shared.revision?'revision_changed':W.PAYLOAD_BUDGET_EXCEEDED});
   return [];
  }
  const list=[];
  for(const [pool,route] of Object.entries(s.parts[0].dispatch.routes)){
   const a=A.get(pool);
   if(!a?.cli||!a.freshContext||a.legacy)continue;
   const pending=[],flags={};
   const maxTokens=Math.min(prep.poolTokens[pool],s.executionBudget.bands[pool][0].expected);
   for(let n=0;n<=Object.keys(risks).length;n++){
    s.executionBudget.scope={task:1,pool,maxTokens,...flags};
    const result=R.plan(s);
    const out=assess(s,result,{...prep,original:[index],t:telemetry,consent:flags,
     previousFallback:a.quotaMode==='ledger'&&branch.role!=='coding'});
    if(out.hardExhausted)break;
    if(out.decision){
     const d=out.decision,key=risks[d.kind];
     if(d.pool!==pool||!key||flags[key])break;
     pending.push(d);flags[key]=true;
     continue;
    }
    const row=result.rows[0];
    if(row.id!==pool)break;
    const q=result.quotes[0][pool],p=s.pools[pool];
    const candidate={pool,adapterId:route.assignment.adapterId,budgetGroupId:A.identityOf(pool,shared.poolGroups).budgetGroupId,
     route,task,level:row.level,estimate:row.n,band:row.estimateBand,
     expectedTokens:row.estimateBand.expected,reservedTokens:row.reservedTokens,
     risks:pending,notices:out.notices,fresh:a.freshContext===true,isolatedReview:a.isolatedReview===true,
     localBudget:a.quotaMode==='ledger',ability:route.ability,score:q.score,headroom:Math.min(p.left,p.week)};
    branchChecks.set(candidate,prep.checks[0]);
    list.push(candidate);
    break;
   }
  }
  return list;
 });
}
const branchChecks=new WeakMap();
function solveWorkflowWaveDetailed(input,constraints){
 const diagnostics={rejectedCandidates:[],rerouteReasons:[],budgetBottleneck:null};
 const options=waveOptions({...input,minimum:constraints.review?constraints.minimum:0},diagnostics);
 const {budgetGroups,poolGroups}=input.shared;
 const selected=R.selectWave(options,{...constraints,budgetGroups,poolGroups});
 if(constraints.acceptance&&constraints.authors?.length){
  if(selected?.some(x=>!constraints.authors.includes(x.pool)))diagnostics.rerouteReasons.push('same_author_isolation');
  else if(selected?.length)diagnostics.rerouteReasons.push('same_pool_fresh_context');
 }
 if(selected?.some(x=>x.risks?.some(r=>r.kind==='near_redline')))diagnostics.rerouteReasons.push('near_redline_guard');
 if(selected&&options.some(list=>list.some(c=>selected.every(s=>s.pool!==c.pool)&&c.budgetGroupId!==selected[0].budgetGroupId))){
  if(diagnostics.rejectedCandidates.length)diagnostics.rerouteReasons.push('rejected_candidate_avoided');
 }
 if(!selected){
  const hasCallsGap=constraints.calls<input.branches.length;
  const hasTokensGap=constraints.tokens<=0||options.every(list=>list.some(c=>c.expectedTokens>constraints.tokens));
  diagnostics.budgetBottleneck=hasCallsGap&&hasTokensGap?'both':hasCallsGap?'calls':hasTokensGap?'tokens':null;
 }
 const routingReason=!selected?'no_eligible_combination':
  diagnostics.rerouteReasons.includes('same_author_isolation')?'rerouted_for_author_isolation':
  diagnostics.rerouteReasons.includes('near_redline_guard')?'selected_with_redline_guard':
  'selected_lowest_ecp_within_budget';
 return {selected,rationale:{...diagnostics,routingReason}};
}
function solveWorkflowWave(input,constraints){
 return solveWorkflowWaveDetailed(input,constraints).selected;
}

function settleOptsFor(rec){
 const opts={usageSource:rec.usageSource};
 if(rec.usageStatus==='confirmed'&&rec.usage&&Number.isSafeInteger(rec.usage.input)&&
    Number.isSafeInteger(rec.usage.output)&&rec.usage.input+rec.usage.output<=rec.usage.total){
  opts.inputTokens=rec.usage.input;opts.outputTokens=rec.usage.output;
 }
 return opts;
}
function settleReceipt(ledger,rec,apiCents=0){
 ledger.settle(rec.callId,rec.usageStatus,rec.usage?.total??0,apiCents,false,settleOptsFor(rec));
 ledger.recordAdapterFault?.(rec.callId,rec.state);
}
async function invokeHeld(ledger,work,args,signal,rec,check,assignment){
 const {id,task}=args;
 if(!stillEligible(check,args,assignment)){
  rec.state='admission_revoked';
  rec.usageStatus='not_submitted';
  return {error:rec.state,submitted:false};
 }
 args.grant=ledger.submit(rec.callId,args);
 const raw=await measure(rec,'durationMs',()=>dispatch(work,args,signal,rec));
 const response=!raw.error?W.artifact(raw,task.target,id):raw;
 account(rec,response);
 rec.state=response.error||(rec.usage?'returned':'missing_usage');
 if(response.stream)rec.stream=structuredClone(response.stream);
 if(response.diagnostic){
  rec.diagnostic={...response.diagnostic,callId:rec.callId,adapterId:rec.adapterId??id,poolId:rec.poolId??id};
 }
 if(rec.usage)rec.overReservation=Math.max(0,rec.usage.total-rec.reservedTokens);
 return response;
}
async function executeBranch({ledger,work,limits,signal,onDiagnostic},candidate,rec){
 const {pool:id,task,route}=candidate;
 const ident=A.identityOf(id);
 rec.assignment=route.assignment;
 rec.adapterId??=candidate.adapterId??ident.adapterId;
 rec.poolId??=id;
 rec.budgetGroupId??=candidate.budgetGroupId??ident.budgetGroupId;
 const role5d=toRole5D(task.role),diff5d=toDifficulty5D(candidate.level),effort5d=toEffort5D(route.effort,candidate.level);
 const maxOutputTokens=K.computeOutputCeiling({role:role5d,difficulty:diff5d,reasoningEffort:effort5d,estimatedOutputTokens:candidate.band?.outputTokens??4000});
 const outputContract=K.ROLE_OUTPUT_CONTRACTS[role5d]??K.ROLE_OUTPUT_CONTRACTS.general;
 const args={id,model:route.model,effort:route.effort,task,timeoutSeconds:limits.timeoutSeconds,governance:{maxOutputTokens,outputContract}};
 let response;
 try{
  if(signal.aborted){
   rec.state='cancelled';rec.usageStatus='not_submitted';
  }else{
   response=await invokeHeld(ledger,work,args,signal,rec,branchChecks.get(candidate),route.assignment);
  }
 }catch{
  rec.state='interrupted';
  // A failed submit may already have a durable marker. Never infer zero.
  if(!args.grant)throw Error('提交状态待核对。');
  rec.usageStatus='unknown';
 }
 rec.outputGovernance={maxOutputTokens,outputContract,effectiveDelivery:A.paramCapabilitiesOf(id),applied:true,...(response?.outputGovernance??{})};
 settleReceipt(ledger,rec);
 if(rec.diagnostic&&typeof onDiagnostic==='function'){
  try{
   const saved=onDiagnostic(rec.diagnostic,rec);
   if(saved?.relativePath)rec.diagnosticFile=saved.relativePath;
  }catch{}
 }
 if(signal.aborted)rec.state='cancelled';
 if(rec.state!=='returned'||rec.usageStatus!=='confirmed')return null;
 if(!task.files&&typeof response.content==='string'){
  const sizeCheck=W.checkCandidateBudget(response.content);
  if(!sizeCheck.ok){
   rec.state='payload_budget_exceeded';
   rec.errorCode=W.PAYLOAD_BUDGET_EXCEEDED;
   rec.payloadBudget=sizeCheck;
   return null;
  }
 }
 if(!outputs(task,response.content)){
  const cls=W.classifyDispatchOutputError({content:response.content,usage:rec.usage,maxOutputTokens,finishReason:response.finishReason??null,outputsValid:false});
  rec.state=cls?.category==='truncation'?'truncation':'invalid_output';
  rec.errorCategory=cls?.category??'format_error';
  rec.retryStrategy=cls?.retryStrategy??'retry_with_schema_hint';
  return null;
 }
 rec.state='generated';
 return response.content;
}
function executor({dir,diagnosticBase,limits,profile,scan=T.scan,work=W.work,ledger=openLedger(),authorize}){
 const root=rootOf(dir),p=policy(limits);
 let current,controller,completion,runtime;
 const previews=new Map();
 const prepare=makePreparer(ledger,p,profile);
 function status(id){
  if(!current||id!==current.planId)throw Error('本进程没有这项执行。');
  const view=structuredClone(current);
  const unknown=view.receipts.filter(r=>r.usageStatus==='unknown');
  view.unaccountedCalls=unknown.length;
  view.confirmedTokens=view.tokens;
  if(unknown.length)view.tokens=null;
  if(unknown.some(r=>r.pool==='ds'))view.estimatedCents=null;
  return Object.assign(view,lifecycleView(view));
 }
 function cancel(id){
  status(id);controller?.abort();
  if(current.decision?.grant){
   current.state='cancelled';delete current.decision;
   runtime=null;
  }
  return status(id);
 }
 function begin(planId,data){
  validPlanId(planId);
  if(current?.planId===planId){
   if(classifyJobLifecycle(current)==='awaiting_grant'&&runtime){
    const expected=current.decision.grant;
    const auth=authorize?authorize(planId,{continue:true,decision:structuredClone(current.decision)}):null;
    const grant=authorize?(auth?.ok===true?strictGrant(auth.consent,expected):null):claim(root,planId,expected);
    if(grant)return resumeJob(planId,grant);
   }
   return status(planId);
  }
  if(current?.state==='running'||current?.decision?.grant)throw Error('已有执行进行中或正等待确认，请先完成或取消。');
  if(!data?.parts?.length||data.question||data.restored)throw Error('须先澄清需求并在当前会话新建计划。');
  const parts=structuredClone(data.parts),targets=files(parts),out=path.join(root,planId);
  if(rootOf(root)!==root||fs.lstatSync(out,{throwIfNoEntry:false}))throw Error('目录已改变或计划已经启动，不可重复执行。');
  B.checkRoles(B.resources(profile?{profile}:{demo:true}).s,parts);
  // A broker never accepts filesystem tickets. Its operator channel is separate.
  const auth=authorize?authorize(planId):claim(root,planId);
  if(auth!==true&&auth?.ok!==true)return {planId,state:'awaiting_confirmation',executed:false,limits:p,targets};
  const grants=[];
  if(auth?.consent!=null){
   const expected=previews.get(planId);
   if(!expected)throw Error('没有该计划的待确认风险。');
   grants.push(strictGrant(auth.consent,expected));
  }
  previews.delete(planId);
  ledger.recover();
  fs.mkdirSync(out,{mode:0o700});
  controller=new AbortController();
  current={planId,state:'running',executed:false,limits:p,targets,initialScanMs:null,receipts:[],decisions:[],tokens:0,estimatedCents:0,completed:[],notices:[],rechargeReminder:false};
  runtime={parts,out,done:new Map(),spent:{},avoid:new Set(),attempts:{},last:{},cost:0,grants};
  return launch(planId);
 }
 function resumeJob(planId,extraConsent){
  if(!current||current.planId!==planId||!runtime||classifyJobLifecycle(current)!=='awaiting_grant')
   throw Error('当前计划不在等待确认状态。');
  const grant=strictGrant(extraConsent,current.decision.grant);
  if(grant.planId!==planId||rootOf(runtime.out)!==runtime.out)throw Error('计划或目录已变更。');
  runtime.grants.push(grant);
  delete current.decision;
  current.state='running';
  current.decisions.push({at:new Date().toISOString(),action:'user_consent',accepted:grant.kind,grant});
  controller=new AbortController();
  return launch(planId);
 }
 function launch(planId){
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
  const stop=(state,reason)=>{
   job.state=state;
   if(state==='paused')job.decision=hold(reason??'no_eligible_v2_candidate');
  };
  while(done.size<parts.length){
   if(signal.aborted)return stop('cancelled');
   if(job.receipts.length>=p.maxCalls||job.tokens>=p.stopAfterTokens)return stop('budget_stop');
   job.stage='routing';
   const {s,profileCents}=B.resources({profile,telemetry:t,strict:true});
   B.checkRoles(s,parts);
   const prep=prepare(s,{avoid,cost:ctx.cost,job,profileCents,parts,done,grants:ctx.grants,attempts});
   const {original,requests,shared,resets}=prep;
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
    if(ctx.last[n]&&ctx.last[n]!==r.id)changes.push({task:n,from:ctx.last[n],to:r.id,reason:avoid.has(ctx.last[n])||attempts[n-1]?.pool===ctx.last[n]?'worker_unavailable':useAlt&&first.rows[k].id===ctx.last[n]&&pressured.includes(ctx.last[n])?'token_threshold':'fresh_quota_or_reservation'});
   });
   job.decisions.push({at:t.at,assigned:next,changes,revision:shared.revision,remaining:shared.remaining,globalRemaining:shared.global.remaining,
    resetBoundaries:job.receipts.at(-1)?.resetBoundaries??[]});ctx.last=next;
   // Re-scan before use. A changed assignment, estimate, or attempt cannot inherit a grant.
   if(ctx.grants.length){
    const row=result.rows[0],i=original[0];
    if(ctx.grants.some(g=>g.planId!==job.planId||g.task!==i+1||g.pool!==row.id||
     g.attempt!==(attempts[i]?.attempt??0)+1||g.expectedTokens!==row.estimateBand?.expected||
     g.maxTokens!==row.reservedTokens)){
     job.notices.push('本轮确认范围已变化，未继续派单，请重新规划。');
     return stop('paused');
    }
   }
   const evalOut=evaluateDecision(s,result,{...prep,t,avoid,planId:job.planId,previousFallback:ctx.previousFallback});
   for(const msg of evalOut.notices)if(!job.notices.includes(msg))job.notices.push(msg);
   if(evalOut.rechargeReminder)job.rechargeReminder=true;
   if(evalOut.hardExhausted){
    job.exhausted=evalOut.hardExhausted;
    return stop('exhausted');
   }
   if(evalOut.decision){
    job.decision=evalOut.decision;
    return stop('confirmation_required');
   }
   const k=result.rows.findIndex((r,j)=>r.id!=='stop'&&!pending[j].after.length);
   if(k<0)return stop(result.rows.some(r=>r.budgetBlock)?'budget_stop':
    shared.blocked.length?'reconciliation_required':shared.inFlight.length?'pool_busy':'paused',
    pending.find(part=>!part.after.length)?.dispatch.reason);
   const row=result.rows[k],i=original[k],id=row.id,part=parts[i];
   if(part.privacy==='local_only')return stop('privacy_stop');
   const previous=attempts[i],escalate=previous?.attempt||0;
   const route=row.route;
   if(!route?.assignment)return stop('paused','missing_admitted_tuple');
   const task=requests[k],target=task.target;
   if(route.v2.compactError)task.failureSummary=route.v2.compactError.summaryText;
   const ident=A.identityOf(id,shared.poolGroups);
   const rec={task:i+1,target,...route,adapterId:ident.adapterId,poolId:id,budgetGroupId:shared.poolGroups?.[id]??ident.budgetGroupId,
    estimatedTokens:row.estimateBand?.expected??row.n,...(row.estimateBand?{estimateBand:row.estimateBand}:{}),
    durationMs:null,scanMs:null,usage:null,usageStatus:'unknown',attempt:escalate+1,before:readings(t),state:'running'};
   const key=job.planId+':'+rec.task+':'+rec.attempt;
   const hold=id==='ds'?result.quotes[k].ds.hold:0;
   const adapter=A.get(id);
   const ledgerOverride=prep.consent.allowBorderline?'borderline':undefined;
   job.stage='ledger';
   const role5d=toRole5D((s.roleIds||R.defaultRoles)[row.role]);
   const diff5d=toDifficulty5D(row.level);
   const effort5d=toEffort5D(route.effort,row.level);
   const outcome=ledger.reserve({id:key,pool:id,tokens:row.reservedTokens,estimate:row.n,apiCents:hold,revision:shared.revision,
    model:route.model,familyId:route.v2.familyId,role:role5d,difficulty:diff5d,reasoningEffort:effort5d,
    level:row.level,dependencyTokens:row.estimateBand.dependencyTokens,override:ledgerOverride,windowUntil:resets[id],resets});
   if(outcome==='changed'&&++conflicts<=5){
    t=await refresh();continue;
   }
   if(outcome!=='reserved')return stop(outcome==='duplicate'?'duplicate_attempt':'shared_budget_stop');
   conflicts=0;
   if(prep.consent.allowLedgerFallback)ctx.previousFallback=true;
   if(ctx.grants.length)rec.grants=ctx.grants.splice(0);
   rec.callId=key;rec.heldApiCents=hold;rec.reservedTokens=row.reservedTokens;
   job.receipts.push(rec);
   job.stage='worker';job.attempted=true;
   const maxOutputTokens=previous?.nextMaxOutputTokens??K.computeOutputCeiling({
    role:role5d,difficulty:diff5d,reasoningEffort:effort5d,
    estimatedOutputTokens:row.estimateBand?.outputTokens??4000
   });
   const outputContract=K.ROLE_OUTPUT_CONTRACTS[role5d]??K.ROLE_OUTPUT_CONTRACTS.general;
   const args={id,model:route.model,effort:route.effort,task,timeoutSeconds:p.timeoutSeconds,governance:{maxOutputTokens,outputContract}};
   // Persist possible submission before crossing the external-worker boundary.
   const response=await invokeHeld(ledger,work,args,signal,rec,prep.checks[k],route.assignment);
   rec.outputGovernance={maxOutputTokens,outputContract,effectiveDelivery:A.paramCapabilitiesOf(id),applied:true,...(response?.outputGovernance??{})};
   if(rec.usage){
    spent[id]=(spent[id]||0)+rec.usage.total;job.tokens+=rec.usage.total;
    if(id==='ds'){
     rec.estimatedCents=R.apiCost(s.pools.ds,{...rec.usage,cached:rec.usage.cached??0});
     job.estimatedCents+=rec.estimatedCents;
    }
   }
   job.stage='ledger';
   settleReceipt(ledger,rec,rec.estimatedCents??0);
   if(rec.state==='admission_revoked')return stop('paused',rec.state);
   if(rec.diagnostic&&diagnosticBase){
    try{
     const saved=W.writeDiagnosticBundle({base:diagnosticBase,runId:job.planId,stepId:'task-'+rec.task+'-a'+rec.attempt,diagnostic:{...rec.diagnostic,runId:job.planId,stepId:'task-'+rec.task+'-a'+rec.attempt}});
     rec.diagnosticFile=saved.relativePath;
    }catch{}
   }
   job.shared=safeSummary(ledger.view({resets}));
   // An uncertain charge is a terminal stop, even with a second ready pool.
   if(rec.usageStatus==='unknown'){
    job.reconciliationRequired=true;
    job.notices.push('本次用量未知，已保留预留并停止派单。请核对回执后再规划。');
   }
   if(signal.aborted||rec.state==='cancelled'){rec.state='cancelled';return stop('cancelled')}
   if(rec.state==='timeout')return stop('timeout');
   if(rec.state==='quota_exhausted'){
    const poolName=R.name(s,id),needsTopUp=adapter?.quotaMode==='ledger'||id==='ds';
    if(needsTopUp||job.reconciliationRequired){
     job.exhausted={pool:id,poolName,reason:rec.state,rechargeRequired:needsTopUp,
      message:poolName+(needsTopUp?' 余额已耗尽，请核对账户。':' 会员额度已耗尽。')};
     if(needsTopUp)job.rechargeReminder=true;
     return stop('exhausted');
    }
   }
   if(job.reconciliationRequired)return stop(rec.state==='invalid_output'?'missing_usage':rec.state);
   job.stage='scan';
   t=await measure(rec,'scanMs',refresh);rec.after=readings(t);
   rec.resetBoundaries=boundaries(rec.before,rec.after);
   if(rec.usageStatus==='confirmed'&&rec.usage?.total>0&&rec.resetBoundaries.length===0&&
      shared.inFlight.length===0&&typeof ledger.recordQuotaSample==='function'){
    const beforeWins=rec.before?.[id],afterWins=rec.after?.[id];
    if(Array.isArray(beforeWins)&&Array.isArray(afterWins)){
     const deltaFor=mins=>{
      const bw=beforeWins.find(w=>w.minutes===mins);
      const aw=afterWins.find(w=>w.minutes===mins);
      return bw&&aw&&Number.isFinite(bw.remaining)&&Number.isFinite(aw.remaining)
       ?Math.round((bw.remaining-aw.remaining)*10000)/10000:null;
     };
     const delta5h=deltaFor(300),delta7d=deltaFor(10080);
     if((delta5h!==null||delta7d!==null)&&(delta5h===null||delta5h>=0)&&(delta7d===null||delta7d>=0)&&
        (rec.usage.total>=500||(delta5h??0)>0||(delta7d??0)>0)){
      try{
       ledger.recordQuotaSample({
        id:key,pool:id,familyId:rec.v2?.familyId,model:rec.model,
        tokens:rec.usage.total,delta5h,delta7d,isolatedCalls:1,crossedReset:false
       });
      }catch{}
     }
    }
   }
   if(signal.aborted){rec.state='cancelled';return stop('cancelled')}
   if(id==='ds'&&rec.usage)ctx.cost+=Math.max(rec.estimatedCents,rec.after.dsCents===null?0:rec.before.dsCents-rec.after.dsCents);
   if(!response.error&&!task.files&&typeof response.content==='string'){
    const sizeCheck=W.checkCandidateBudget(response.content);
    if(!sizeCheck.ok){
     rec.state=W.PAYLOAD_BUDGET_EXCEEDED;
     rec.errorCode=W.PAYLOAD_BUDGET_EXCEEDED;
     rec.payloadBudget=sizeCheck;
     job.errorCode=W.PAYLOAD_BUDGET_EXCEEDED;
     job.payloadBudget=sizeCheck;
     return stop('paused',W.PAYLOAD_BUDGET_EXCEEDED);
    }
   }
   const entries=response.error?null:outputs(task,response.content);
   if(!entries){
    const cls=W.classifyDispatchOutputError({
     error:response.error??null,
     content:response.content??null,
     usage:rec.usage,
     maxOutputTokens,
     finishReason:response.finishReason??null,
     outputsValid:!response.error&&Boolean(entries),
     qualityPassed:response.qualityPassed!==false
    });
    if(cls){
     rec.errorCategory=cls.category;
     rec.retryStrategy=cls.retryStrategy;
    }
    if(cls?.category==='truncation'){
     rec.state='truncation';
     rec.truncationCount=(previous?.truncationCount??0)+1;
     rec.nextMaxOutputTokens=Math.min(65536,Math.ceil(maxOutputTokens*1.35));
     if(rec.truncationCount>=2||maxOutputTokens>=48000){
      const order=['off','low','medium','high','xhigh'];
      const idx=order.indexOf(effort5d);
      if(idx>0)rec.cappedEffort=order[idx-1];
     }
    }else if(cls?.category==='format_error'){
     rec.state=(response.error==='invalid_output'||task.files)?'invalid_output':'format_error';
    }else if(cls?.category==='quality_failure'){
     rec.state='quality_failure';
     ledger.recordQualityFeedback?.({
      id:key,pool:id,model:route.model,familyId:route.v2?.familyId,
      role:role5d,difficulty:diff5d,effort:effort5d,passed:false,
      priorPassProb:Number.isFinite(route.v2?.passProb)?route.v2.passProb:0.85,
      signalSource:'explicit_quality',blockerCount:1
     });
    }else{
     rec.state=response.error||'invalid_output';
    }
    const maxAttempts=3;
    const retryable=['invalid_output','format_error','truncation','quality_failure','protocol_error','worker_failed','worker_tool','empty_output','overflow','provider_limit','quota_exhausted','missing','launch'];
    if(rec.attempt>=maxAttempts||!retryable.includes(rec.state))return stop(rec.state==='quota_exhausted'?'exhausted':rec.state);
    if(['invalid_output','format_error','truncation','quality_failure'].includes(rec.state)&&rec.usageStatus!=='confirmed')return stop('missing_usage');
    if(job.receipts.length>=p.maxCalls||job.shared.global.remaining.calls===0){
     rec.retryBlockedBy='call_limit';return stop(rec.state==='quota_exhausted'?'exhausted':rec.state);
    }
    attempts[i]=rec;
    if(!['invalid_output','format_error','truncation','quality_failure'].includes(rec.state))avoid.add(id);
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
 function evaluate(s,result,prep,planId){
  const out=evaluateDecision(s,result,{...prep,t:s.telemetry,planId});
  if(authorize&&planId){
   previews.delete(planId);
   if(out.decision?.grant)previews.set(planId,out.decision.grant);
   if(previews.size>64)previews.delete(previews.keys().next().value);
  }
  return out;
 }
 return {begin,status,cancel,prepare,evaluate,
  budget:t=>budgetOf(t,ledger),limits:{...p},wait:()=>completion,close:()=>{if(current)cancel(current.planId)}};
}
module.exports={executor,prepareTelemetryRoutes,waveOptions,solveWorkflowWave,solveWorkflowWaveDetailed,executeBranch,recommendRouteV2,readings,formats,files,manifest,policy,environment,boundaries,evaluateDecision,resetsOf,budgetOf,toRole5D,toDifficulty5D,toEffort5D};