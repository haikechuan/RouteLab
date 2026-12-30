'use strict';
const fs=require('node:fs'),http=require('node:http'),net=require('node:net'),path=require('node:path');
const {randomUUID,randomBytes,createHash}=require('node:crypto');
const {session,queue}=require('./mcp.cjs');
const {executor,environment,resetsOf,files,manifest,policy}=require('./execution.cjs');
const Q=require('./round-queue.cjs');
const {openLedger,home,ensure}=require('./ledger.cjs');
const {strictGrant,rootOf}=require('./approve.cjs');
const {openOperator}=require('./probes.cjs');
const {address,frames}=require('./gateway.cjs');
const R=require('./router.js'),T=require('./telemetry.cjs'),B=require('./bridge.cjs'),A=require('./adapters.cjs');
const {RUN_MODES,sameSecret}=require('./workflow-control.cjs');
const {isCancellableJob,lifecycleView}=require('./job-lifecycle.cjs');
const ttl=15*60000;
const HOST_FORBIDDEN_ACTIONS=new Set(['workflow_inspect','workflow_confirm','workflow_cancel','confirm','decide','approve','attest','handoff','export_feedback_preview','export_feedback_save','feedback_plan_stats','set_pool_cap','override_task_model','split_task','unsplit_task','start_round','reconcile_call','reconcile_ledger_call','inspect_call_diagnostic','update_plan_limits','renew_plan']);
const FX_USD_TO_CNY=7.2;
const MODEL_OVERRIDE_RE=/^[a-z0-9][a-z0-9_.:/-]{0,120}$/i;
const EFFORT_OVERRIDE_VALUES=new Set(['off','low','medium','high','xhigh','max','ultra']);
function parsePort(value){
 if(value===undefined||value===null||value==='')return 0;
 const n=Number(value);
 if(!Number.isSafeInteger(n)||(n!==0&&(n<1024||n>65535)))throw Error('无效监听端口，请使用 0 或 1024–65535 之间的整数。');
 return n;
}
function readCallDiagnostic(base,callId){
 const m=/^([a-f0-9-]{36}):([1-9]\d{0,2}):([1-9]\d{0,3})$/.exec(String(callId||''));
 const empty={available:false,recommendation:{likelyNotSubmitted:false,summary:'暂无诊断包，请按提供方账单或会话记录人工核对。'}};
 if(!m)return empty;
 try{
  const diagRoot=path.join(base,'diagnostics',m[1]);
  const file=path.join(diagRoot,'task-'+m[2]+'-a'+m[3]+'.json');
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!st||!st.isFile()||st.size>262144||rootOf(diagRoot)!==diagRoot)return empty;
  const diag=JSON.parse(fs.readFileSync(file,'utf8'));
  const stderrSummary=String(diag.stderrSummary||'').slice(0,400);
  const envFail=['missing','launch','no_key','native_module_mismatch'].includes(diag.error)||
   (Number.isInteger(diag.exitCode)&&diag.exitCode!==0&&/NODE_MODULE_VERSION|ERR_DLOPEN_FAILED|ECONNREFUSED|ENOTFOUND|cannot find module/i.test(stderrSummary));
  const likelyNotSubmitted=Boolean(!diag.usagePresent&&!diag.outputPresent&&!diag.timedOut&&envFail);
  const summary=likelyNotSubmitted
   ?'诊断显示本地启动/环境异常且无输出无用量，大概率未到达模型；核实后可点击下方按钮填入「未提交」并确认结清。'
   :diag.timedOut
    ?'本次调用因超时中断，提供方可能已实际处理并计费，请先核对提供方会话或账单后再填写实际用量。'
    :'请结合以下脱敏诊断与提供方记录核对本次用量。';
  return {
   available:true,
   exitCode:Number.isInteger(diag.exitCode)?diag.exitCode:null,
   timedOut:Boolean(diag.timedOut),
   durationMs:Number.isSafeInteger(diag.durationMs)?diag.durationMs:null,
   error:typeof diag.error==='string'?diag.error:null,
   usagePresent:Boolean(diag.usagePresent),
   outputPresent:Boolean(diag.outputPresent),
   stderrSummary,
   recommendation:{likelyNotSubmitted,summary}
  };
 }catch{return empty}
}
function buildPricingCatalog(){
 try{
  const raw=JSON.parse(fs.readFileSync(path.join(__dirname,'model-registry.json'),'utf8'));
  const byPool={};
  for(const [familyId,entry] of Object.entries(raw?.families||{})){
   if(entry?.status!=='active'||!entry.pool||!entry.costPer1M)continue;
   const input=entry.costPer1M.input,output=entry.costPer1M.output,cacheRead=entry.costPer1M.cacheRead??null;
   if(!Number.isFinite(input)||!Number.isFinite(output))continue;
   const blended8020=Math.round((0.8*input+0.2*output)*10000)/10000;
   (byPool[entry.pool]??=[]).push({familyId,slot:entry.slot??null,vendor:entry.vendor??null,input,output,cacheRead,blended8020});
  }
  for(const list of Object.values(byPool))list.sort((a,b)=>a.blended8020-b.blended8020);
  return byPool;
 }catch{return {}}
}
const PRICING_CATALOG=buildPricingCatalog();
const FEEDBACK_ERROR_MESSAGES=Object.freeze({
 STALE_PREVIEW:'报告已变化，请重新生成预览并审阅。',
 INVALID_OUT_DIR:'请使用 Git 工作区和账本以外的独立导出目录。',
 LEDGER_MISSING:'未找到本地账本目录，不会自动创建空目录。',
 LEDGER_CORRUPT:'账本损坏或哈希链核验失败，已中止导出，请先核对恢复。',
 INVALID_WINDOW:'无效时间窗口参数。',
 INVALID_BASELINE_MODEL:'无效旗舰对照基准模型。',
 INVALID_FORMAT:'无效导出格式。',
 FEEDBACK_SENSITIVE_LEAK:'敏感信息兜底扫描未通过，已拒绝落盘。',
 OUTPUT_TARGET_EXISTS:'目标导出文件已存在，已拒绝覆盖。',
 OPTIN_COUNTERS_CORRUPT:'纯规划模式计数器文件异常，已拒绝读取或写入。',
 INVALID_OPTIN_OP:'无效纯规划模式统计操作。'
});
function feedbackErr(err){
 const msg=FEEDBACK_ERROR_MESSAGES[err?.code]||'脱敏反馈导出失败，请检查参数与数据目录。';
 const out=Error(msg);
 out.statusCode=400;
 if(err?.code)out.feedbackCode=err.code;
 return out;
}
function bearerOf(header){
 return typeof header==='string'&&header.startsWith('Bearer ')?header.slice(7):'';
}
async function readJsonBody(req,maxBytes=48000){
 const data=[];let size=0;
 for await(const chunk of req){
  if((size+=chunk.length)>maxBytes)return null;
  data.push(chunk);
 }
 return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(data)));
}
const listen=(server,...args)=>new Promise((resolve,reject)=>{
 server.once('error',reject);
 server.listen(...args,()=>{server.off('error',reject);resolve()});
});
function safeStatus(t){
 const pool=x=>({state:x.state,models:x.models,windows:x.windows,group:x.selectedGroup});
 const extra=Object.fromEntries(A.all().filter(a=>a.quotaMode==='ledger'&&t[a.id]).map(a=>[a.id,{
  state:t[a.id].state,...(a.id==='dsh'?{cliReady:t.dsh.cliReady,loginState:t.dsh.loginState,walletBinding:t.dsh.walletBinding}:a.id==='mcode'?{cliReady:t.mcode.cliReady,loginState:t.mcode.loginState}:{}),models:t[a.id].models,version:t[a.id].version??null,quotaMode:'ledger',capabilities:t[a.id].capabilities
 }]));
 return {at:t.at,codex:pool(t.codex),agy:pool(t.agy),...extra,ds:{state:t.ds.state,cents:t.ds.cents??null,models:t.ds.models}};
}
const {INPUT_LIMITS,suggestedFormats}=require('./reason-catalog.js');
function serializeTaskTree(nodes){
 if(!Array.isArray(nodes))return [];
 return nodes.map(n=>{
  if(Array.isArray(n.children)&&n.children.length){
   return {
    id:n.id,
    leafIndex:null,
    parent:{
     text:n.snapshot?.text??'',
     role:n.snapshot?.roleLabel??'',
     level:n.snapshot?.levelLabel??'',
     format:n.snapshot?.format??'md',
     privacy:n.snapshot?.privacy??'any'
    },
    children:serializeTaskTree(n.children)
   };
  }
  return {id:n.id,leafIndex:n.leafIndex,...(n.preset?.items?.length?{expandable:n.preset.items.length}:{})};
 });
}
function draft(text,s=R.init()){
 if(typeof text!=='string'||text.length>INPUT_LIMITS.maxBriefChars)throw Error('请提供 1–1800 字需求。');
 const labels=R.roleNames(s);s.parts=R.split(text);
 return R.describe(s).map(t=>({text:t.text,role:labels[t.role],level:R.levels[t.level],format:'md',after:[],privacy:'any',...(suggestedFormats(t.text).length?{suggestedFormats:suggestedFormats(t.text)}:{})}));
}
async function start({base=home(),clock=Date.now,profile=process.env.ROUTELAB_PROFILE||undefined,limits=environment(),scan=T.scan,work,
 ledger=openLedger({dir:path.join(base,'ledger')}),mode='live_human_gated',port=process.env.ROUTELAB_PORT}={}){
 if(process.env.ROUTELAB_IN_WORKER)throw Error('子任务不能启动调度服务。');
 if(!RUN_MODES.includes(mode))throw Error('无效运行模式。');
 const listenPort=parsePort(port);
 if(mode==='replay_benchmark'&&(typeof work!=='function'||work===require('./workers.cjs').work))
  throw Error('离线回放模式必须注入合成执行器，禁止触达真实模型。');
 const dir=ensure(path.join(base,'outputs'),true);
 const socketPath=address(base);
 const plans=new Map(),clients=new Set(),runners=new Set(),autoContinuePromises=new Set();
 const initializedHosts=new Set();
 let lastInitializedAt=null,hasReceivedPlan=false;
 const collect=T.collector(async signal=>{
  const t=await scan(signal);
  if(!signal?.aborted&&(!latest||Date.parse(t.at)>=Date.parse(latest.at))){rawLatest=t;latest=safeStatus(t);}
  return t;
 },clock);
 const operatorApprovalToken=randomBytes(32).toString('hex');
 let hostToken=randomBytes(32).toString('hex');
 while(sameSecret(hostToken,operatorApprovalToken))hostToken=randomBytes(32).toString('hex');
 const workflows=require('./workflow-control.cjs').createWorkflowControl({base,limits,profile,ledger,scan:collect.fresh,work,mode,hostToken,operatorApprovalToken});
 let origin,closed=false,latest=null,rawLatest=null;
 // Editing a pending plan (split/unsplit/override/replan) only recomputes assignments, it
 // does not need a brand-new probe. Reuse the snapshot while it is still inside the
 // freshness window; a forced probe takes ~6s because `agy usage --json` alone is slow,
 // which made those buttons feel frozen. An expired snapshot still triggers one read.
 function recentTelemetry(){
  const t=rawLatest,at=t?Date.parse(t.at):NaN,now=clock();
  if(Number.isFinite(at)&&now>=at&&now-at<T.TELEMETRY_FRESH_MS){
   const windows=[...(t.codex?.windows||[]),...(t.agy?.groupWindows||t.agy?.windows||[])];
   if(!T.quotaFreshness(t.at,windows,now).isStale)return Promise.resolve(t);
  }
  return collect();
 }
 function expired(x){
  return !x.starting&&!['round_done','reconciliation_required'].includes(x.job?.roundState)&&x.job?.state!=='running'&&clock()-x.time>ttl;
 }
 function remove(id,x){
  if(isCancellableJob(x.job))x.runner.cancel(id);
  x.runner.forget(id);
  plans.delete(id);
 }
 function shouldAutoContinue(item,job=item?.job){
  return Boolean(!closed&&item&&plans.get(job?.planId)===item&&job?.autoContinue===true&&
   job.roundState==='round_done'&&job.state!=='cancelled'&&!job.decision?.grant&&
   !job.reconciliationRequired&&!job.reconcile?.length&&job.pendingNextRound?.length>0&&
   job.round<job.maxRounds&&!job.exhausted&&item.autoContinueBlockedRound!==job.round);
 }
 function enrichJobView(x,job,budget){
  if(!job)return null;
  let nextRoundBlock=job.nextRoundBlock;
  if(job.roundState==='round_done'){
   const rem=budget.global.remaining;
   if(x.autoContinueBlockedRound===job.round&&x.autoContinueBlockReason){
    nextRoundBlock=x.autoContinueBlockReason;
   }else{
    nextRoundBlock=x.starting?'正在检查额度。':job.round>=job.maxRounds?'已达到轮次上限。':
     rem.calls===0||rem.tokens===0?'共享预算不足，请等待窗口重置或人工调整预算。':null;
    if(!nextRoundBlock){
     const key=JSON.stringify([x.nonce,rawLatest?.at,budget.revision,budget.pools,budget.budgetGroups,Math.floor(clock()/15000)]);
     if(x.roundCheck?.key!==key){
      try{x.roundCheck={key,reason:x.runner.nextRoundBlock(job.planId,rawLatest)}}
      catch{x.roundCheck={key,reason:'请检查模型和计划状态，再刷新额度。'}}
     }
     nextRoundBlock=x.roundCheck.reason;
    }
   }
  }
  const autoContinuing=Boolean(job.autoContinue&&(x.starting||shouldAutoContinue(x,job)));
  const view={...job,...(job.roundState==='round_done'?{nextRoundBlock}:{}),...(autoContinuing?{autoContinuing:true}:{})};
  if(!autoContinuing)delete view.autoContinuing;
  return Object.assign(view,lifecycleView(view,{outputDir:view.outputDir}));
 }
 function triggerAutoContinue(id,item){
  if(item.starting||item.autoContinuePromise)return;
  item.starting=true;
  const recordBlock=reason=>{
   if(closed||plans.get(id)!==item||!item.job)return;
   item.autoContinueBlockedRound=item.job.round;
   item.autoContinueBlockReason=reason;
   const notice='自动续轮已暂停：'+reason;
   if(Array.isArray(item.job.notices)&&!item.job.notices.includes(notice))item.job.notices.push(notice);
   item.job=enrichJobView(item,item.job,ledger.view({resets:rawLatest?resetsOf(rawLatest):{}}));
  };
  const p=(async()=>{
   try{
    const rem=ledger.view({resets:rawLatest?resetsOf(rawLatest):{}}).global.remaining;
    if(rem.calls===0||rem.tokens===0){
     recordBlock('共享预算不足，请等待窗口重置或人工调整预算。');
     return;
    }
    const t=await collect.fresh();
    if(closed||plans.get(id)!==item||!shouldAutoContinue(item))return;
    const nextJob=await item.runner.startRound(id,t,{autoContinue:true});
    item.nonce=randomUUID();item.time=clock();item.roundCheck=null;
    track(id,item,nextJob);
   }catch(err){
    recordBlock(err?.message||'当前无法启动下一轮。');
   }finally{
    item.starting=false;
    item.autoContinuePromise=null;
    autoContinuePromises.delete(p);
   }
  })();
  item.autoContinuePromise=p;
  autoContinuePromises.add(p);
 }
 function track(id,item,job){
  item.job=job;item.autoContinueBlockedRound=null;item.autoContinueBlockReason=null;runners.add(item.runner);
  item.runner.wait().then(()=>{
   if(closed||plans.get(id)!==item)return;
   item.job=item.runner.status(id);
   item.time=clock();
   if(item.job.decision?.grant||item.job.round)item.nonce=randomUUID();
   if(shouldAutoContinue(item))triggerAutoContinue(id,item);
  }).catch(()=>{
   if(!closed&&plans.get(id)===item){
    const stopped={...item.job,state:'interrupted',errorCode:'status_unavailable'};
    item.job=Object.assign(stopped,lifecycleView(stopped,{outputDir:stopped.outputDir}));
   }
  }).finally(()=>runners.delete(item.runner));
 }
 function prune(){
  for(const [id,x] of plans){
   if(expired(x))remove(id,x);
  }
 }
 function createPeer(source){
  let allowed=null,sessionHooks=null,pendingSplit=null,pendingUnsplit=null;
  const runner=executor({dir,clock,diagnosticBase:base,limits,profile,ledger,scan:collect.fresh,work,mode,
   authorize:(id,meta)=>{
    if(closed||!allowed||allowed.id!==id)return false;
    if(Boolean(meta?.continue)!==Boolean(allowed.isContinue))return false;
    const consent=allowed.consent;
    const autoContinue=allowed.autoContinue;
    const item=plans.get(id);
    allowed=null;return {ok:true,consent,recommended:item.recommendedByTask,substitutes:item.substitutes,...(item.limitsOverride?{limits:item.limitsOverride}:{}),...(typeof autoContinue==='boolean'?{autoContinue}:{})};
   }});
  const onPlan=(preview,data)=>{
   const id=preview.planId;
   // Tell the host where the operator page lives (base URL only; the approval token never leaves this process).
   preview.console={url:origin,ttlMinutes:Math.round(ttl/60000)};
   const prev=plans.get(id);
   if(closed||prev?.job)throw Error('已启动，不能修改计划。');
   prune();
   if(!prev&&plans.size>=64)throw Error('实验台计划已满，当前未派单。');
   const owned=[...plans.values()].filter(x=>x.runner===runner&&!x.job);
   if(!prev&&owned.length>=16)plans.delete(owned[0].preview.planId);
   const tasks=data.parts.map(({text,privacy,format})=>({text,privacy:privacy||'any',format}));
   const dispatchAuthorized=(item,consent,isContinue,errMsg,autoContinue)=>{
    allowed={id,consent,isContinue,...(typeof autoContinue==='boolean'?{autoContinue}:{})};
    try{
     const reply=dispatch(request('execute',{planId:id}));
     const job=reply?.result?.structuredContent;
     if(!job||job.state!=='running')throw Error(errMsg);
     track(id,item,job);
     return job;
    }finally{allowed=null}
   };
   let recommendedByTask;
   if(prev&&pendingSplit&&pendingSplit.planId===id){
    const {taskNum,count}=pendingSplit,delta=count-1;
    pendingSplit=null;
    recommendedByTask={};
    for(const t of preview.items){
     const freshRec={poolId:t.final?.assignedPool??null,poolName:t.assigned,modelId:t.routing?.model??null,slot:t.routing?.v2?.slot??null,effort:t.routing?.effort??null};
     if(t.task>=taskNum&&t.task<taskNum+count){
      recommendedByTask[t.task]=freshRec;
     }else{
      const oldIdx=t.task<taskNum?t.task:t.task-delta;
      recommendedByTask[t.task]=prev.recommendedByTask?.[oldIdx]??freshRec;
     }
    }
   }else if(prev&&pendingUnsplit&&pendingUnsplit.planId===id){
    const {taskNum,removedCount}=pendingUnsplit,delta=removedCount-1;
    pendingUnsplit=null;
    recommendedByTask={};
    for(const t of preview.items){
     const freshRec={poolId:t.final?.assignedPool??null,poolName:t.assigned,modelId:t.routing?.model??null,slot:t.routing?.v2?.slot??null,effort:t.routing?.effort??null};
     if(t.task===taskNum){
      recommendedByTask[t.task]=freshRec;
     }else{
      const oldIdx=t.task<taskNum?t.task:t.task+delta;
      recommendedByTask[t.task]=prev.recommendedByTask?.[oldIdx]??freshRec;
     }
    }
   }else{
    recommendedByTask=prev?.recommendedByTask??Object.fromEntries(preview.items.map(t=>[t.task,{
     poolId:t.final?.assignedPool??null,
     poolName:t.assigned,
     modelId:t.routing?.model??null,
     slot:t.routing?.v2?.slot??null,
     effort:t.routing?.effort??null
    }]));
   }
   const taskTree=Array.isArray(data.taskTree)&&data.taskTree.length
    ?serializeTaskTree(data.taskTree)
    :data.parts.map((_,i)=>({id:'n'+(i+1),leafIndex:i+1}));
   const overrides=Object.fromEntries(data.parts.map((part,i)=>part.userOverride?[i+1,{poolId:part.userOverride.poolId,modelId:part.userOverride.modelId,...(part.userOverride.effort?{effort:part.userOverride.effort}:{})}]:null).filter(Boolean));
   plans.set(id,{source,preview,tasks,taskTree,runner,time:clock(),nonce:randomUUID(),recommendedByTask,overrides,substitutes:prev?.substitutes??[],limitsOverride:prev?.limitsOverride??null,
    replan:async()=>{
     const telemetry=await recentTelemetry();
     if(closed||plans.get(id)?.preview!==preview||plans.get(id)?.job)throw Error('计划状态已变化。');
     const answer=dispatch(request('replan',{planId:id}),telemetry);
     if(!answer?.result?.structuredContent)throw Error('原会话无法复算，请重新规划。');
     return answer.result.structuredContent;
    },
    overrideTaskModel:async(taskNum,override)=>{
     if(closed||plans.get(id)?.preview!==preview||plans.get(id)?.job)throw Error('计划状态已变化。');
     if(!sessionHooks?.setTaskOverride?.(id,taskNum,override))throw Error('无法更新该任务的模型选择。');
     const telemetry=await recentTelemetry();
     if(closed||plans.get(id)?.job)throw Error('计划状态已变化。');
     const answer=dispatch(request('replan',{planId:id}),telemetry);
     if(!answer?.result?.structuredContent)throw Error('无法按新模型重新规划，请刷新后重试。');
     return answer.result.structuredContent;
    },
    splitTask:async(taskNum,subTasks,sequential)=>{
     if(closed||plans.get(id)?.preview!==preview||plans.get(id)?.job)throw Error('计划状态已变化。');
     const res=sessionHooks.splitTask(id,taskNum,subTasks??null,Boolean(sequential));
     pendingSplit={planId:id,taskNum,count:res.count};
     try{
      const telemetry=await recentTelemetry();
      if(closed||plans.get(id)?.job)throw Error('计划状态已变化。');
      const answer=dispatch(request('replan',{planId:id}),telemetry);
      if(!answer?.result?.structuredContent)throw Error('拆分后无法按调度算法重排，请刷新后重试。');
      return {preview:answer.result.structuredContent,count:res.count,splitNodeId:res.splitNodeId,childIds:res.childIds};
     }finally{pendingSplit=null}
    },
    unsplitTask:async(nodeId)=>{
     if(closed||plans.get(id)?.preview!==preview||plans.get(id)?.job)throw Error('计划状态已变化。');
     const res=sessionHooks.unsplitTask(id,nodeId);
     pendingUnsplit={planId:id,taskNum:res.taskNum,removedCount:res.removedCount};
     try{
      const telemetry=await recentTelemetry();
      if(closed||plans.get(id)?.job)throw Error('计划状态已变化。');
      const answer=dispatch(request('replan',{planId:id}),telemetry);
      if(!answer?.result?.structuredContent)throw Error('回退后无法按调度算法重排，请刷新后重试。');
      return {preview:answer.result.structuredContent,restoredNodeId:res.restoredNodeId,taskNum:res.taskNum,removedCount:res.removedCount};
     }finally{pendingUnsplit=null}
    },
    run:async(consentOptions,autoContinue=false)=>{
    if(closed||plans.get(id)?.preview!==preview)throw Error('计划已过期');
    const expected=preview.decision?.grant;
    if(!expected&&consentOptions!=null)throw Error('当前计划无可放行的风险。');
    return dispatchAuthorized(plans.get(id),expected?strictGrant(consentOptions,expected):null,false,'无法启动，请检查是否已有任务运行。',autoContinue);
   },
    decide:async(consentOptions,autoContinue)=>{
    const item=plans.get(id);
    if(closed||!item?.job||!['confirmation_required','budget_stop'].includes(item.job.state)||!item.job.decision?.grant)
     throw Error('当前计划不在等待确认状态。');
    return dispatchAuthorized(item,strictGrant(consentOptions,item.job.decision.grant),true,'无法继续执行，请检查状态。',autoContinue);
   }});
  };
  const flow=source==='harness'?workflows.peer():null;
  // A peer reuses its executor. Older terminal views belong to the plan record.
  function terminal(id){
   const x=plans.get(id);
   if(x?.runner===runner&&x.job&&!isCancellableJob(x.job)&&!expired(x))return structuredClone(x.job);
  }
  const scopedRunner={...runner,
   hasJob:id=>Boolean(terminal(id)||runner.hasJob(id)),
   pendingStatus:id=>{
    const x=plans.get(id);
    if(!x||x.runner!==runner||x.job||expired(x))return null;
    const p=x.preview;
    return {planId:id,state:p?.exhausted?'exhausted':'awaiting_confirmation',executed:false,limits:p.limits,targets:p.targets,
     ...(p.console?{console:p.console}:{}),...(p.userAction?{userAction:p.userAction}:{}),
     ...(p.decision?{decision:p.decision}:{}),...(p.exhausted?{exhausted:p.exhausted}:{}),
     ...(p.question?{question:p.question}:{}),expiresAt:x.time+ttl,...lifecycleView(null,{plan:p})};
   },
   status:id=>{
    const job=terminal(id)??runner.status(id);
    const x=plans.get(id);
    if(x?.runner===runner)return enrichJobView(x,job,ledger.view({resets:rawLatest?resetsOf(rawLatest):{}}));
    return job;
   },
   wait:()=>{
    const activeAuto=[...plans.values()].find(x=>x.runner===runner&&x.autoContinuePromise)?.autoContinuePromise;
    return activeAuto?activeAuto.then(()=>runner.wait()):runner.wait();
   },
   cancel:id=>terminal(id)??runner.cancel(id)
  };
  const core=session({runner:scopedRunner,live:true,strict:true,profile,onPlan,clock,
   onSessionReady:hooks=>{sessionHooks=hooks},
   workflow:flow?.call,workflowBound:flow?.bound,
   onInitialized(){if(flow){initializedHosts.add(dispatch);lastInitializedAt=new Date(clock()).toISOString()}},
   received(){if(flow)hasReceivedPlan=true}
  });
  function dispatch(message,telemetry){
   if(message?.jsonrpc!=='2.0'||(typeof message.id!=='string'&&!Number.isSafeInteger(message.id)))return core(message,telemetry);
   const tool=message.method==='tools/call'?message.params:null;
   if(flow?.bound())return core(message,telemetry);
   if(tool&&['routelab_execute','routelab_replan','routelab_progress','routelab_cancel'].includes(tool.name)){
    const id=tool.arguments?.planId,item=plans.get(id);
    if(!item||item.runner!==runner||expired(item))
     return {jsonrpc:'2.0',id:message.id,error:{code:-32602,message:'计划不属于本会话或已过期，请停止执行。'}};
   }
   if(tool?.name==='routelab_cancel'&&Object.keys(tool.arguments||{}).length===1){
    const id=tool.arguments.planId;
    if(!plans.get(id).job){
     plans.delete(id);
     const value={planId:id,state:'cancelled',executed:false};
     return {jsonrpc:'2.0',id:message.id,result:{structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]}};
    }
    const reply=core(message,telemetry);
    const job=reply?.result?.structuredContent;
    if(job?.state==='cancelled')plans.get(id).job=job;
    return reply;
   }
   return core(message,telemetry);
  }
  dispatch.adopt=id=>{
   const recovered=runner.adopt(id);
   if(!recovered)return;
   const {parts,job,recommended}=recovered;
   sessionHooks.adopt(id,parts);
   const labels=R.roleNames(B.resources(profile?{profile}:{demo:true}).s);
   const items=parts.map((p,i)=>{
    const r=recommended[i+1]??{};
    return {task:i+1,role:labels[p.role],level:R.levels[p.level],after:p.after,assigned:r.poolName??'未分配',
     routing:{model:r.modelId??null,notes:[]},tokens:p.constraintIR?.estimatedTokens??0,final:{assignedPool:r.poolId??null}};
   });
   onPlan({planId:id,items,targets:files(parts),manifest:manifest(parts),admission:{},limits:runner.limits,
    execution:{mode:'controlled',next:'recovered'}},{parts});
   const item=plans.get(id);
   item.job=job;item.recommendedByTask=recommended;
  };
  dispatch.disconnect=()=>{initializedHosts.delete(dispatch);if(!closed)flow?.disconnect()};
  return dispatch;
 }
 function request(name,args){return {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'routelab_'+name,arguments:args}}}
 const init={jsonrpc:'2.0',id:0,method:'initialize',params:{protocolVersion:'2025-11-25'}};
 const local=createPeer('local');local(init);
 const demo=session({demo:true});demo(init);
 const ipc=net.createServer(socket=>{
  if(clients.size>=32||closed)return socket.destroy();
  clients.add(socket);socket.on('close',()=>clients.delete(socket));
  socket.on('error',()=>socket.destroy());
  const dispatch=createPeer('harness');
  socket.once('close',()=>{try{dispatch.disconnect()}catch{console.error('[RouteLab] workflow · check local state')}});
  let queued=0;
  const receive=queue(dispatch,collect,response=>{
   if(!socket.destroyed)socket.write(JSON.stringify(response)+'\n');
  });
  frames(socket,line=>{
   if(++queued>32)return socket.destroy();
   Promise.resolve(receive(line)).finally(()=>queued--);
  },()=>socket.destroy());
 });
 async function action(body){
  prune();
  if(!body||typeof body!=='object'||Array.isArray(body))throw Error('无效操作');
  const {action,id,nonce}=body;
  if(action==='state'){
   const budget=ledger.view({resets:rawLatest?resetsOf(rawLatest):{}});
   const list=[...plans.values()].map(x=>{
    let job=x.job?.state==='running'?x.runner.status(x.preview.planId):x.job;
    job=enrichJobView(x,job,budget);
    return {source:x.source,preview:x.preview,tasks:x.tasks,taskTree:x.taskTree||[],nonce:x.nonce,created:x.time,job,
     ...(!x.job?{expiresAt:x.time+ttl}:{}),
     recommended:x.recommendedByTask||{},overrides:x.overrides||{},...lifecycleView(job,{plan:x.preview,outputDir:job?.outputDir})};
   });
   const adapters=A.all().filter(a=>!a.legacy).map(({id,name,quotaMode,cli})=>({id,name,quotaMode,cli}));
   const configured=profile?B.resources({profile}):null;
   const pools=require('./pool-status.cjs').buildPoolStatusSnapshot({telemetry:rawLatest,ledgerView:budget,profile:configured?.s,limits,profileCents:configured?.s.pools.ds.cash,nowMs:clock()});
   const hostActivity={activeConnections:initializedHosts.size,lastInitializedAt,hasReceivedPlan};
   return {schemaVersion:2,pools,hostActivity,dataDir:base,formatBundles:require('./execution.cjs').formatBundles,
    pricingCatalog:PRICING_CATALOG,fxUsdToCny:FX_USD_TO_CNY,poolCapOverrides:ledger.getPoolTokenCaps?.()??{},
    runtimeMode:{kind:mode==='replay_benchmark'?'replay_benchmark':'live_gateway',nonHumanVerified:mode==='replay_benchmark'},localDetected:Boolean(rawLatest?.local?.length),runMode:mode,non_human_verified:mode==='replay_benchmark',workflows:workflows.list(),dir,limits,formats:require('./execution.cjs').formats,budget,latest,list,adapters,names:{...A.names(),stop:'暂停'},roles:R.roleNames(B.resources(profile?{profile}:{demo:true}).s)};
  }
  if(action==='set_pool_cap'){
   if(Object.keys(body).some(k=>!['action','pool','tokens'].includes(k)))throw Error('无效池量参数。');
   const {pool,tokens}=body;
   if(typeof pool!=='string'||A.isForbiddenKey(pool)||A.get(pool)?.quotaMode!=='ledger')
    throw Error('仅支持为本地账本型 Agent 自定义 Token 池量。');
   if(tokens!==null&&(!Number.isSafeInteger(tokens)||tokens<1000||tokens>1e9))
    throw Error('Token 池量须为 1,000 至 1,000,000,000 的整数，或 null 恢复默认。');
   if(typeof ledger.setPoolTokenCap!=='function')throw Error('当前账本不支持自定义 Token 池量。');
   return ledger.setPoolTokenCap(pool,tokens);
  }
  if(['workflow_inspect','workflow_confirm','workflow_cancel'].includes(action))
   return workflows.operator(body,{token:operatorApprovalToken,role:'operator'});
  if(action==='recover')return {recovered:ledger.recover()};
  if(action==='inspect_call_diagnostic'){
   if(Object.keys(body).some(k=>k!=='action'&&k!=='callId')||typeof body.callId!=='string')
    throw Error('无效诊断查询参数。');
   const pending=ledger.view({resets:rawLatest?resetsOf(rawLatest):{}}).pending;
   if(!pending.some(r=>r.id===body.callId))throw Error('未找到该笔待核对调用。');
   return readCallDiagnostic(base,body.callId);
  }
  if(action==='reconcile_ledger_call'){
   if(Object.keys(body).some(k=>!['action','callId','state','tokens','apiCents','ledgerRevision'].includes(k))||
      typeof body.callId!=='string'||!Number.isSafeInteger(body.ledgerRevision)||!['confirmed','not_submitted'].includes(body.state))
    throw Error('请核对账本调用编号、版本号与结清状态。');
   const view=ledger.view({resets:rawLatest?resetsOf(rawLatest):{}});
   if(view.revision!==body.ledgerRevision)throw Error('账本状态已变更，请刷新后重新核对。');
   const row=view.pending.find(r=>r.id===body.callId&&r.state==='unknown');
   if(!row)throw Error('未找到这笔待核对记录，可能已结清。');
   if([...plans.values()].some(x=>x.job?.reconcile?.some(a=>a.callId===body.callId)))
    throw Error('请在该计划卡片上核对这笔用量。');
   const paid=body.state==='confirmed';
   if(paid?(!Number.isSafeInteger(body.tokens)||body.tokens<=0||body.tokens>1e12):(body.tokens??0)!==0)
    throw Error('请填写已核对的正整数 Token 数。');
   if(paid&&row.pool==='ds'?(!Number.isSafeInteger(body.apiCents)||body.apiCents<0||body.apiCents>1e12):(body.apiCents??0)!==0)
    throw Error('请核对这笔 API 费用并填写实际金额（分）。');
   ledger.settle(body.callId,body.state,body.tokens??0,body.apiCents??0,true);
   return {ok:true,budget:ledger.view({resets:rawLatest?resetsOf(rawLatest):{}})};
  }
  if(action==='feedback_plan_stats'){
   if(Object.keys(body).some(k=>k!=='action'&&k!=='op'))throw Error('无效纯规划统计参数。');
   const op=body.op===undefined?'status':body.op;
   if(typeof op!=='string'||!['status','on','off','reset'].includes(op))throw Error('无效纯规划统计操作。');
   const FE=require('./feedback-export.cjs');
   try{
    return FE.managePlanOnlyOptIn({op,filePath:path.join(base,FE.OPTIN_FILENAME)});
   }catch(err){throw feedbackErr(err)}
  }
  if(action==='export_feedback_preview'||action==='export_feedback_save'){
   const isSave=action==='export_feedback_save';
   const allowed=new Set(['action','window','baselineModel','localDetails']);
   if(isSave)for(const k of ['format','previewDigest','reviewed'])allowed.add(k);
   if(Object.keys(body).some(k=>!allowed.has(k)))throw Error('无效反馈导出参数。');
   const windowMode=body.window===undefined?'all':body.window;
   const baselineModel=body.baselineModel===''?null:(body.baselineModel??null);
   const localDetails=body.localDetails===undefined?false:body.localDetails;
   if(typeof windowMode!=='string'||typeof localDetails!=='boolean'||
      (baselineModel!==null&&(typeof baselineModel!=='string'||!localDetails)))throw Error('无效反馈导出参数。');
   const FE=require('./feedback-export.cjs');
   const options={ledgerDir:ledger?.dir||path.join(base,'ledger'),optInFile:path.join(base,FE.OPTIN_FILENAME),
    window:windowMode,baselineModel,localDetails};
   if(isSave){
    if(body.reviewed!==true)throw Error('请先人工审阅预览并勾选确认。');
    if(typeof body.previewDigest!=='string'||!/^[a-f0-9]{64}$/.test(body.previewDigest))
     throw Error('缺少有效的预览摘要，请重新生成预览。');
    const batchName=new Date().toISOString().replace(/[-:.]/g,'')+'-'+randomBytes(4).toString('hex');
    const outDir=path.join(base,'feedback-exports',batchName);
    let saved;
    try{
     saved=FE.exportFeedbackToDir({...options,outDir,format:body.format,expectedDigest:body.previewDigest});
    }catch(err){throw feedbackErr(err)}
    return {
     ok:true,status:'exported',exportSubdir:'feedback-exports/'+batchName,
     written:saved.written,jsonSha256:saved.jsonSha256,mdSha256:saved.mdSha256
    };
   }
   let preview;
   try{
    if(!FE.ALLOWED_WINDOWS.includes(windowMode))throw Object.assign(Error(),{code:'INVALID_WINDOW'});
    if(baselineModel&&!FE.BUNDLED_PRICING.allowedFrontierBaselines.includes(baselineModel))throw Object.assign(Error(),{code:'INVALID_BASELINE_MODEL'});
    const feedbackState=FE.inspectFeedbackState(options);
    if(feedbackState==='ledger_corrupted')throw Object.assign(Error(),{code:'LEDGER_CORRUPT'});
    if(feedbackState!=='has_receipts'){
     const planStats=FE.managePlanOnlyOptIn({op:'status',filePath:options.optInFile});
     return {ok:true,status:feedbackState,feedbackState,planStats,canSave:false,
      message:feedbackState==='plan_only_stats'?'仅有纯规划统计，暂无执行回执。':'尚无执行回执。首次受控执行后可预览和导出反馈。'};
    }
    preview=FE.exportFeedbackToDir(options);
   }catch(err){throw feedbackErr(err)}
   return {
    ok:true,status:'preview',feedbackState:'has_receipts',canSave:true,previewDigest:preview.previewDigest,window:windowMode,baselineModel,localDetails,
    jsonSha256:createHash('sha256').update(preview.jsonText,'utf8').digest('hex'),
    mdSha256:createHash('sha256').update(preview.mdText,'utf8').digest('hex'),
    report:preview.report,jsonText:preview.jsonText,mdText:preview.mdText,
    availableBaselines:[...FE.BUNDLED_PRICING.allowedFrontierBaselines]
   };
  }
  if(action==='scan'){await collect(true);return latest}
  if(action==='draft')return draft(body.text,profile?B.resources({profile}).s:R.init());
  if(action==='plan'||action==='demo'){
   const preview=action==='demo';
   const substitutes=Q.choices(body.substitutes);
   const t=preview?null:await collect(true);
   if(!Array.isArray(body.tasks))throw Error('请检查任务列表。');
   const tasks=body.tasks.map(input=>{
    if(!preview)return input;
    const {format,...task}=input;return task;
   });
   const response=(preview?demo:local)(request('plan',{tasks}),t);
   if(!response?.result?.structuredContent)throw Error(response?.result?.content?.[0]?.text||'计划无效。');
   if(!preview)plans.get(response.result.structuredContent.planId).substitutes=substitutes;
   return response.result.structuredContent;
  }
  const item=plans.get(id);
  if(!item||!nonce||nonce!==item.nonce)throw Error('计划已变更，请重新核对。');
  if(item.starting)throw Error('正在检查下一轮，请勿重复操作。');
  if(action==='start_round'){
   if(Object.keys(body).some(k=>!['action','id','nonce'].includes(k))||!item.job?.canStartNextRound)
    throw Error('须先结束本轮、核对未知用量并确认轮次上限。');
   item.starting=true;
   try{
    const t=await collect.fresh();
    if(closed||plans.get(id)!==item||nonce!==item.nonce)throw Error('计划已变化。');
    const job=await item.runner.startRound(id,t);
    item.nonce=randomUUID();item.time=clock();item.roundCheck=null;item.autoContinueBlockedRound=null;item.autoContinueBlockReason=null;track(id,item,job);
    return job;
   }finally{item.starting=false}
  }
  if(action==='reconcile_call'){
   if(Object.keys(body).some(k=>!['action','id','nonce','callId','state','tokens','apiCents'].includes(k))||
      typeof body.callId!=='string'||!body.callId.startsWith(id+':')||item.job?.roundState!=='reconciliation_required')
    throw Error('请核对本计划的调用编号与用量。');
   item.job=item.runner.reconcile(id,body);item.nonce=randomUUID();item.time=clock();item.roundCheck=null;item.autoContinueBlockedRound=null;item.autoContinueBlockReason=null;
   return item.job;
  }
  if(action==='replan'&&!item.job)return item.replan();
  if(action==='override_task_model'){
   if(Object.keys(body).some(k=>!['action','id','nonce','task','override'].includes(k)))throw Error('无效模型切换参数。');
   const taskNum=body.task,override=body.override;
   if(!Number.isInteger(taskNum)||taskNum<1||taskNum>item.tasks.length)throw Error('无效任务编号。');
   let normalized=null;
   if(override!==null){
    if(!override||typeof override!=='object'||Array.isArray(override)||
       !Object.hasOwn(override,'poolId')||!Object.hasOwn(override,'modelId')||
       Object.keys(override).some(k=>k!=='poolId'&&k!=='modelId'&&k!=='effort'))
     throw Error('无效模型覆盖参数。');
    const {poolId,modelId,effort}=override;
    if(typeof poolId!=='string'||A.isForbiddenKey(poolId)||!A.validPoolId(poolId)||!A.has(poolId))
     throw Error('无效池编号。');
    if(typeof modelId!=='string'||A.isForbiddenKey(modelId)||!MODEL_OVERRIDE_RE.test(modelId))
     throw Error('无效模型编号。');
    if(effort!==undefined&&effort!==null){
     if(typeof effort!=='string'||!EFFORT_OVERRIDE_VALUES.has(effort))throw Error('无效思维深度。');
     normalized={poolId,modelId,effort};
    }else normalized={poolId,modelId};
   }
   if(item.job){
    item.job=item.runner.overrideDeferred(id,taskNum,normalized);
    if(normalized)item.overrides[taskNum]=normalized;else delete item.overrides[taskNum];
    item.nonce=randomUUID();item.time=clock();item.roundCheck=null;item.autoContinueBlockedRound=null;item.autoContinueBlockReason=null;
    return {ok:true,preview:item.preview,job:item.job};
   }
   const preview=await item.overrideTaskModel(taskNum,normalized);
   return {ok:true,preview};
  }
  if(action==='renew_plan'){
   if(Object.keys(body).some(k=>!['action','id','nonce'].includes(k)))throw Error('无效续期参数。');
   if(item.job)throw Error('已启动的计划无需续期。');
   item.time=clock();item.nonce=randomUUID();
   return {ok:true,expiresAt:item.time+ttl,nonce:item.nonce};
  }
  if(action==='update_plan_limits'){
   if(Object.keys(body).some(k=>!['action','id','nonce','limits'].includes(k)))throw Error('无效上限调整参数。');
   if(item.job?.state==='running')throw Error('执行进行中，暂不能调整上限。');
   if(!body.limits||typeof body.limits!=='object'||Array.isArray(body.limits))throw Error('无效执行上限。');
   if(item.job){
    item.job=item.runner.updateLimits(id,body.limits);
    item.preview.limits={...item.job.limits};
    item.nonce=randomUUID();item.time=clock();item.roundCheck=null;item.autoContinueBlockedRound=null;item.autoContinueBlockReason=null;
    return {ok:true,preview:item.preview,job:item.job};
   }
   const next=policy({...item.preview.limits,...body.limits});
   item.limitsOverride=next;
   item.preview.limits=next;
   item.nonce=randomUUID();item.time=clock();
   return {ok:true,preview:item.preview,job:null};
  }
  if(action==='split_task'){
   if(Object.keys(body).some(k=>!['action','id','nonce','task','subTasks','sequential'].includes(k)))throw Error('无效任务拆分参数。');
   if(item.job)throw Error('执行已启动，不能细分任务。');
   const taskNum=body.task,rawSub=body.subTasks,sequential=body.sequential===undefined?false:body.sequential;
   if(!Number.isInteger(taskNum)||taskNum<1||taskNum>item.tasks.length)throw Error('无效任务编号。');
   if(typeof sequential!=='boolean')throw Error('无效顺序依赖参数。');
   let cleaned=null;
   if(rawSub!==undefined&&rawSub!==null){
    if(!Array.isArray(rawSub)||rawSub.length<2)throw Error('请至少拆分为 2 个子任务。');
    const allowedSubKeys=new Set(['text','role','level','format','privacy']);
    cleaned=rawSub.map(sub=>{
     if(!sub||typeof sub!=='object'||Array.isArray(sub)||Object.keys(sub).some(k=>!allowedSubKeys.has(k)))
      throw Error('子任务字段无效。');
     return sub;
    });
   }
   const result=await item.splitTask(taskNum,cleaned,sequential);
   return {ok:true,count:result.count,splitNodeId:result.splitNodeId,childIds:result.childIds,preview:result.preview};
  }
  if(action==='unsplit_task'){
   if(Object.keys(body).some(k=>!['action','id','nonce','nodeId'].includes(k)))throw Error('无效回退拆分参数。');
   if(item.job)throw Error('执行已启动，不能回退拆分。');
   const nodeId=body.nodeId;
   if(typeof nodeId!=='string'||!/^n\d+$/.test(nodeId))throw Error('无效任务节点编号。');
   const result=await item.unsplitTask(nodeId);
   return {ok:true,restoredNodeId:result.restoredNodeId,taskNum:result.taskNum,removedCount:result.removedCount,preview:result.preview};
  }
   if(action==='dismiss'&&item.job?.state!=='running'){
    if(item.job?.reconcile?.length||item.job?.roundState==='reconciliation_required')
     throw Error('该计划仍有待核对用量，请先核对并结清后再撤下。');
    if(item.job)item.runner.dismiss(id);
    remove(id,item);return {removed:true};
   }
   if(action==='cancel'&&isCancellableJob(item.job))return item.job=item.runner.cancel(id);
   if(['confirm','decide'].includes(action)&&Object.keys(body).some(k=>!['action','id','nonce','consent','consentOptions','autoContinue'].includes(k)))
    throw Error('无效确认参数。');
   if(['confirm','decide'].includes(action)&&body.autoContinue!==undefined&&typeof body.autoContinue!=='boolean')
    throw Error('无效自动续轮参数。');
  if(action==='confirm'&&!item.job&&['await_confirmation','ask_user_confirmation'].includes(item.preview.execution.next)&&body.consent===true){
   return item.run(body.consentOptions,body.autoContinue===true);
  }
  if(action==='decide'&&item.job&&['confirmation_required','budget_stop'].includes(item.job.state)&&item.job.decision?.grant&&body.consent===true){
   return item.decide(body.consentOptions,body.autoContinue);
  }
  throw Error('状态不允许该操作。');
 }
 const assets=new Map([
  ['/',['local.html','text/html']],
  ['/reason-catalog.js',['reason-catalog.js','text/javascript']],
  ['/local.js',['local.js','text/javascript']],
  ['/local.css',['local.css','text/css']],
  ['/icons/codex.svg',['icons/codex.svg','image/svg+xml']],
  ['/icons/agy.svg',['icons/agy.svg','image/svg+xml']],
  ['/icons/agyPartner.svg',['icons/agyPartner.svg','image/svg+xml']],
  ['/icons/dsh.svg',['icons/dsh.svg','image/svg+xml']],
  ['/icons/mcode.svg',['icons/mcode.svg','image/svg+xml']],
  ['/icons/qoder.svg',['icons/qoder.svg','image/svg+xml']],
  ['/icons/opencode.svg',['icons/opencode.svg','image/svg+xml']]
 ]);
 const web=http.createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  const respond=(status,obj)=>{
   res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
   res.end(JSON.stringify(obj));
  };
  try{
   if(closed||'http://'+req.headers.host!==origin)return respond(403,{error:'无效来源'});
   if(req.method==='GET'&&assets.has(req.url)){
    const [file,mime]=assets.get(req.url);
    res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'});
    return res.end(fs.readFileSync(path.join(__dirname,file)));
   }
   if(req.url==='/host'){
    if(req.method!=='POST'||req.headers['content-type']!=='application/json')
     return respond(403,{error:'仅允许持有有效 hostToken 的宿主访问该端点。',code:'HOST_AUTH_REQUIRED'});
    const token=bearerOf(req.headers.authorization);
    if(!token||sameSecret(token,operatorApprovalToken)||!sameSecret(token,hostToken))
     return respond(403,{error:'仅允许持有有效 hostToken 的宿主访问该端点。',code:'HOST_AUTH_REQUIRED'});
    const body=await readJsonBody(req);
    if(body===null)return respond(413,{error:'请求过大'});
    if(!body||typeof body!=='object'||Array.isArray(body))return respond(400,{error:'无效宿主请求。'});
    if(HOST_FORBIDDEN_ACTIONS.has(body.action))
     return respond(403,{error:'宿主凭证不具备人工审批权限。',code:'HOST_APPROVAL_FORBIDDEN'});
    if(body.action==='status'&&Object.keys(body).length===1)
     return respond(200,{runMode:mode,non_human_verified:mode==='replay_benchmark',workflows:workflows.hostStatus()});
    return respond(400,{error:'不支持的宿主查询动作。'});
   }
   if(req.url!=='/operator'||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json')
    return respond(403,{error:'请从本机启动窗口打开带 # 授权码的完整实验台地址（可在启动窗口按 O 重新打开）。',code:'OPERATOR_AUTH_REQUIRED'});
   const token=bearerOf(req.headers.authorization);
   if(token&&sameSecret(token,hostToken))
    return respond(403,{error:'宿主凭证禁止调用人工审批端点。',code:'HOST_TOKEN_FORBIDDEN'});
   if(!sameSecret(token,operatorApprovalToken))
    return respond(403,{error:'请从本机启动窗口打开带 # 授权码的完整实验台地址（可在启动窗口按 O 重新打开）。',code:'OPERATOR_AUTH_REQUIRED'});
   const body=await readJsonBody(req);
   if(body===null)return respond(413,{error:'请求过大'});
   const result=await action(body);
   respond(200,result);
  }catch(e){
   if(e?.statusCode===403)return respond(403,{error:e.message,...(e.code?{code:e.code}:{})});
   if(e?.feedbackCode)return respond(400,{error:e.message,code:e.feedbackCode});
   respond(400,{error:e.code||e instanceof SyntaxError?'本地操作失败，检查输入或数据目录。':e.message});
  }
 });
 web.requestTimeout=15000;
 try{await listen(ipc,socketPath);await listen(web,listenPort,'127.0.0.1')}
 catch(e){if(ipc.listening)ipc.close();throw e}
 origin='http://127.0.0.1:'+web.address().port;
 // Acquire the exclusive IPC endpoint before inspecting interrupted work.
 const checkpoints=fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isDirectory()&&
  /^[a-f0-9-]{36}$/.test(e.name)&&fs.existsSync(path.join(dir,e.name,'job-state.json')));
 if(checkpoints.length){
  try{ledger.recover()}catch{console.error('[RouteLab] 账本恢复失败，待人工检查。')}
  for(const entry of checkpoints){
   try{
    const peer=createPeer('recovered');peer(init);peer.adopt(entry.name);
   }catch{console.error('[RouteLab] 无法恢复计划 '+entry.name.slice(0,8)+'，请核对状态和账本。')}
  }
 }
 async function close(){
  closed=true;
  for(const c of clients)c.destroy();
  web.closeAllConnections();
  const closing=[ipc,web].map(s=>new Promise(resolve=>s.close(resolve)));
  for(const r of runners){r.close();closing.push(r.wait())}
  closing.push(...autoContinuePromises);
  closing.push(workflows.close());
  await Promise.all(closing);
 }
 return {origin,operatorUrl:origin+'/#'+operatorApprovalToken,hostToken,mode,close};
}
function launcher(service,{input=process.stdin,signals=process,platform=process.platform,open=openOperator,log=console.log,
 autoOpen=process.argv.includes('--open')}={}){
 const tty=!!input.isTTY&&typeof input.setRawMode==='function';
 let closing;
 function reopen(){
  if(closing)return;
  if(platform!=='win32'){log('此系统未启用自动打开。请使用受支持的 Windows 启动器，或按 Ctrl+C 退出。');return}
  const failed=()=>log(tty?'无法打开浏览器。请检查默认浏览器，按 O 重试。':'无法打开浏览器。请检查默认浏览器并在交互终端重新启动。');
  try{open(service.operatorUrl,err=>{if(err)failed()})}catch{failed()}
 }
 function key(chunk){
  const text=String(chunk);
  if(text.includes('\u0003'))return stop();
  if(/[Oo]/.test(text))reopen();
 }
 function stop(){
  if(closing)return closing;
  signals.off('SIGINT',stop);signals.off('SIGTERM',stop);
  if(tty){input.off('data',key);try{input.setRawMode(false)}finally{input.pause()}}
  closing=Promise.resolve().then(()=>service.close()).catch(()=>{log('停止时发生异常，请核对本机状态。');process.exitCode=1});
  return closing;
 }
 signals.once('SIGINT',stop);signals.once('SIGTERM',stop);
 if(tty){input.setRawMode(true);input.on('data',key);input.resume()}
 log('RouteLab · Node '+process.version+' (ABI '+process.versions.modules+')'+(service.origin?' · '+service.origin:'')+' · 保持窗口运行，Ctrl+C 安全停止。'+(tty&&platform==='win32'?'按 O 重新打开操作页。':''));
 if(autoOpen||tty)reopen();
 return {stop,reopen};
}
if(require.main===module){
 const portIdx=process.argv.indexOf('--port');
 const portArg=portIdx>=0?process.argv[portIdx+1]:undefined;
 start(portArg!==undefined?{port:portArg}:{}).then(service=>launcher(service)).catch(e=>{
  console.error(e.code==='EADDRINUSE'?'端口或此数据目录已有实验台。请查看原窗口并按 O 打开页面。':'实验台无法启动，请运行 node cli.cjs --doctor 核对目录和配置。');
  process.exitCode=1;
 });
}
module.exports={start,draft,launcher};
