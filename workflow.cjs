'use strict';
// No worker or host permissions in the reducer. The operator owns the ID,
// ceiling and phase changes. All calls to this reducer are local, not RPCs.
const {validPlanId}=require('./approve.cjs');
const {checkWorkflow,taskBand}=require('./ledger.cjs');
const A=require('./adapters.cjs');
const quality=require('./quality.cjs');
const MAX_ROUNDS=2;
const phases=['proposals','plan_review','implementation','acceptance'];
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
function requireState(ok){
 if(!ok)throw Error('工作流状态、版本或输入不匹配。');
}
function fields(x,...names){
 requireState(x&&typeof x==='object'&&!Array.isArray(x)&&Object.keys(x).length===names.length&&names.every(k=>Object.hasOwn(x,k)));
}
function roundOf(s){
 return s.phase==='plan_review'?s.reviewRound:s.phase==='proposals'?1:s.executionRound;
}
function transition(state,event){
 const e=event;
 if(!state){
  fields(e,'type','workflowId','workflowLimits','requestHash',...['level','privacy','highRisk','zeroDependencies','allowPartialPhases'].filter(k=>Object.hasOwn(e,k)));
  requireState((e.level===undefined||['easy','normal','hard'].includes(e.level))&&
   (e.privacy===undefined||['local_only','any'].includes(e.privacy))&&
   (e.highRisk===undefined||typeof e.highRisk==='boolean')&&
   (e.zeroDependencies===undefined||typeof e.zeroDependencies==='boolean')&&
   (e.allowPartialPhases===undefined||typeof e.allowPartialPhases==='boolean'));
  requireState(e.type==='create'&&digest(e.requestHash));
  checkWorkflow(e);
  return {workflowId:e.workflowId,workflowLimits:{...e.workflowLimits},requestHash:e.requestHash,revision:1,
   level:e.level??'normal',privacy:e.privacy??'any',highRisk:e.highRisk??false,zeroDependencies:e.zeroDependencies??false,
   allowPartialPhases:e.allowPartialPhases??false,phase:'proposals',state:'ready',
   version:0,reviewRound:0,executionRound:0,plans:[],artifacts:[],reviews:[],authors:[]};
 }
 const s=structuredClone(state);
 s.revision++;
 const at=(...states)=>states.includes(s.state);
 requireState(!at('completed','cancelled','interrupted','reconciliation_required'));
 switch(e.type){
  case 'begin':
   fields(e,'type','phase','planId','inputHash');
   validPlanId(e.planId);
   requireState(at('ready')&&e.phase===s.phase&&digest(e.inputHash)&&!s.plans.includes(e.planId));
   if(s.phase==='implementation')requireState(s.approvedHash===s.planHash);
   s.plans.push(e.planId);
   s.inputHash=e.inputHash;
   s.state='running';
   break;
  case 'finish':
  case 'stop': {
   const stop=e.type==='stop';
   fields(e,'type','planId','artifacts',...(stop?['reason']:[]));
   requireState(at('running')&&e.planId===s.plans.at(-1)&&Array.isArray(e.artifacts));
   const count=e.artifacts.length,paired=['proposals','plan_review'].includes(s.phase);
   const width=paired?2:s.phase==='implementation'?6:1;
   requireState(count<=width&&(stop||count>0&&(!paired||count===2)));
   const pools=new Set(),slots=new Set();
   for(const x of e.artifacts){
    fields(x,'slot','pool','sha256','file');
    requireState(Number.isInteger(x.slot)&&x.slot>=1&&x.slot<=width&&!slots.has(x.slot)&&
     A.has(x.pool)&&!A.get(x.pool).legacy&&digest(x.sha256)&&x.file===x.sha256+'.txt');
    requireState(!paired||!pools.has(x.pool));
    pools.add(x.pool);slots.add(x.slot);
    s.artifacts.push({...x,planId:e.planId,phase:s.phase,round:roundOf(s)});
   }
   if(stop){
    requireState(['cancelled','paused','reconciliation_required','interrupted'].includes(e.reason));
    s.state=e.reason;break;
   }
   if(s.phase==='proposals')s.state='awaiting_draft';
   else if(s.phase==='implementation'){
    s.authors=[...new Set([...s.authors,...pools])];
    s.phase='acceptance';s.state='awaiting_evidence';
   }else s.state='awaiting_verdict';
   break;
  }
  case 'draft':
   fields(e,'type','sha256','planHash');
   requireState((at('awaiting_draft','awaiting_approval')||at('ready')&&s.phase==='implementation'&&!s.authors.length)&&digest(e.sha256)&&digest(e.planHash)&&s.reviewRound<MAX_ROUNDS);
   s.planHash=e.planHash;s.draftHash=e.sha256;s.version++;s.reviewRound++;
   s.phase='plan_review';s.state='ready';s.executionRound=0;
   delete s.approvedHash;delete s.verifiedHash;
   delete s.sourcesHash;
   break;
  case 'evidence':
   fields(e,'type','sha256','candidateHash');
   requireState(at('awaiting_evidence')&&digest(e.sha256)&&
    s.artifacts.some(x=>x.phase==='implementation'&&x.round===s.executionRound&&x.sha256===e.candidateHash));
   s.evidenceHash=e.sha256;s.state='ready';
   delete s.sourcesHash;
   break;
  case 'sources':
   fields(e,'type','sha256');
   requireState(at('awaiting_sources')&&digest(e.sha256)&&!s.sourcesHash);
   s.sourcesHash=e.sha256;s.state='awaiting_verdict';
   break;
  case 'verdict': {
   fields(e,'type','planId','verdict','reportHash');
   requireState(at('awaiting_verdict')&&e.planId===s.plans.at(-1)&&['pass','reject','pending','verify'].includes(e.verdict)&&digest(e.reportHash));
   s.reviews.push({phase:s.phase,round:roundOf(s),planId:e.planId,verdict:e.verdict,reportHash:e.reportHash});
   if(e.verdict==='pending'){s.state='awaiting_sources';break}
   if(e.verdict==='verify'){s.state='awaiting_verification';break}
   const design=s.phase==='plan_review';
   if(e.verdict==='pass')s.state=design?'awaiting_approval':'awaiting_handoff';
   else if(roundOf(s)>=MAX_ROUNDS)s.state='round_limit';
   else if(design)s.state='awaiting_draft';
   else{s.phase='implementation';s.executionRound++;s.state='ready'}
   break;
  }
  case 'attest':
   fields(e,'type','reportHash');
   requireState(at('awaiting_verification')&&e.reportHash===s.reviews.at(-1)?.reportHash);
   s.verifiedHash=e.reportHash;
   s.state=s.phase==='plan_review'?'awaiting_approval':'awaiting_handoff';
   break;
  case 'approve':
   fields(e,'type','version','planHash');
   requireState(at('awaiting_approval')&&e.version===s.version&&e.planHash===s.planHash);
   s.approvedHash=s.planHash;s.phase='implementation';s.executionRound=1;s.state='ready';
   break;
  case 'handoff':
   fields(e,'type','evidenceHash');
   requireState(at('awaiting_handoff')&&digest(e.evidenceHash));
   s.handoffHash=e.evidenceHash;s.state='completed';
   break;
  case 'expand_budget':
   fields(e,'type','workflowLimits');
   requireState(at('ready')&&s.plans.length===0);
   checkWorkflow({workflowId:s.workflowId,workflowLimits:e.workflowLimits});
   requireState(e.workflowLimits.calls>=s.workflowLimits.calls&&e.workflowLimits.tokens>=s.workflowLimits.tokens&&
    (e.workflowLimits.calls>s.workflowLimits.calls||e.workflowLimits.tokens>s.workflowLimits.tokens));
   s.workflowLimits={...e.workflowLimits};
   break;
  case 'allow_partial_phases':
   fields(e,'type','allowPartialPhases');
   requireState(at('ready')&&typeof e.allowPartialPhases==='boolean');
   s.allowPartialPhases=e.allowPartialPhases;
   break;
  case 'cancel':
   fields(e,'type');requireState(!at('running'));s.state='cancelled';break;
  default:requireState(false);
 }
 return s;
}

// Sum independent cold/warm bands, not an invented probability of rework.
// Required first pass and all allowed rounds are separate scenarios.
function estimate(nodes,shared){
 requireState(Array.isArray(nodes)&&nodes.length>0);
 const first={low:0,expected:0,high:0,calls:0},full={...first},stages={};
 for(const {phase,pool,level,estimate,dependencyTokens=0,model,reasoningEffort} of nodes){
  requireState(phases.includes(phase)&&A.has(pool)&&!A.get(pool).legacy&&['easy','normal','hard'].includes(level)&&
   Number.isSafeInteger(estimate)&&estimate>0&&Number.isSafeInteger(dependencyTokens)&&dependencyTokens>=0);
  const ctx5d=shared?.memory5d?{
   memory5d:shared.memory5d,adapterId:A.identityOf(pool).adapterId,model:model||'*',
   role:phaseToRole(phase),difficulty:LEVEL_DIFF_MAP[level]??'medium',
   reasoningEffort:E.toEffort5D(reasoningEffort,level)
  }:null;
  const band=taskBand(shared.memory,pool,level,estimate,shared.floors[pool]?.[estimate]??0,dependencyTokens,ctx5d);
  const stage=stages[phase]??={low:0,expected:0,high:0,calls:0};
  for(const k of Object.keys(first)){
   const n=k==='calls'?1:band[k];
   first[k]+=n;stage[k]+=n;full[k]+=n*(phase==='proposals'?1:MAX_ROUNDS);
  }
 }
 return {stages,first,full};
}

// A wave is internal to the broker. No approval flags, parent identities,
// worker paths or budget overrides are accepted from a task or MCP caller.
const {randomUUID,createHash}=require('node:crypto');
const R=require('./router.js'),E=require('./execution.cjs'),W=require('./workers.cjs');
const {strictGrant,strictWaveGrant}=require('./approve.cjs');
const sha=value=>createHash('sha256').update(value).digest('hex');
function inputs(s,store,request,format){
 const phase=s.phase;
 requireState(typeof request==='string'&&request.trim()&&sha(request)===s.requestHash);
 const design=phase==='plan_review',code=phase==='implementation';
 const level=s.level||'normal';
 const review=design||phase==='acceptance';
 const materials=[];
 let incrementalContext=null;
 if(phase!=='proposals'){
  const packet=JSON.parse(store.byHash(s.draftHash));
  materials.push({file:'plan.md',content:packet.plan},{file:'repository.txt',content:packet.repository});
  if(design)materials.push({file:'candidates.json',content:JSON.stringify(packet.packages.map(x=>x.id))});
  if(code&&s.executionRound>1){
   const K=require('./routing-kernel.cjs');
   const prior=s.artifacts.find(x=>x.phase==='implementation'&&x.round===s.executionRound-1);
   const feedback=JSON.parse(store.byHash(s.reviews.at(-1).reportHash));
   const priorEvidence=s.evidenceHash?JSON.parse(store.byHash(s.evidenceHash)):null;
   const previousFullHistory=prior?store.content(prior):'';
   const openDefects=(feedback.findings||[]).map(f=>({
    ...(f.rule!==undefined?{rule:f.rule}:{}),
    severity:f.outOfPhase?'suggestion':(f.severity??(f.color==='red'?'blocker':f.color==='yellow_open'?'required':'suggestion')),
    status:'open',
    location:f.location??'',
    summary:[f.candidate,f.covers].filter(Boolean).join(' / ')
   }));
   const anchors=[...new Set((feedback.findings||[]).filter(f=>!f.outOfPhase).map(f=>f.location).filter(Boolean))];
   const inc=K.assembleIncrementalContext({
    baseRequest:request,openDefects,keyDiff:priorEvidence?.diff??'',anchors,previousFullHistory
   });
   materials.push({file:'corrections.json',content:inc.text});
   incrementalContext=inc.stats;
  }
 }
 if(phase==='acceptance'){
  for(const x of s.artifacts.filter(x=>x.phase==='implementation'&&x.round===s.executionRound))
   materials.push({file:'candidate-'+x.slot,content:store.content(x)});
  requireState(materials.length>2);
  const evidence=JSON.parse(store.byHash(s.evidenceHash));
  materials.push({file:'changes.diff',content:evidence.diff},{file:'dependencies.txt',content:evidence.dependencies},
   {file:'tests.json',content:JSON.stringify(evidence.tests)},{file:'externals.json',content:JSON.stringify(evidence.packages.map(x=>x.id))});
 }
 const minimum=R.reviewFloor(level,[request,...materials.map(x=>x.content)].join('\n'),s.highRisk);
 const prompts={
  proposals:['独立提出方案、主要风险与验收方法。','独立提出方案、主要风险与验收方法。'],
  plan_review:['工程落地审查。检查仓库复用、选型与可交付性。','逻辑边界红队。检查反例、故障路径与边界。'],
  implementation:['按已批准的方案交付候选文件。'],
  acceptance:['在新的独立上下文中检查本轮候选产物，标出依赖变化与缺失的测试证据。']
 };
 const branches=prompts[phase].map((prompt,i)=>({
  text:prompt+(review?'\n'+quality.instruction(s,i+1):'')+'\n'+request,riskText:request,role:review?'review':code?'coding':'architecture',
  level:review&&minimum===90?'hard':level,format:code?format:'md',materials,
  highRisk:Boolean(s.highRisk),blocking:(phase==='acceptance'||phase==='implementation')&&(Boolean(s.highRisk)||level==='hard'||(review&&minimum===90))
 }));
 return {branches,review,minimum,...(incrementalContext?{incrementalContext}:{})};
}
function measureQuota(ledger,receipt,before,after,sinceRevision,parallel){
 const {pool,callId:id,familyId,model,usage}=receipt;
 const skip=(reason,contaminated=false)=>({recorded:false,reason,contaminated});
 if(parallel)return skip('not_isolated',true);
 if(!after||!before||!(Date.parse(after.at)>=Date.parse(before.at)))return skip('scan_unavailable');
 if(receipt.usageStatus!=='confirmed'||receipt.state!=='generated'||!usage?.total)return skip('unconfirmed');
 const deltas={};
 for(const [minutes,key] of [[300,'delta5h'],[10080,'delta7d']]){
  const a=before[pool]?.find(w=>w.minutes===minutes);
  const b=after[pool]?.find(w=>w.minutes===minutes);
  if(!a||!b||!Number.isFinite(a.remaining)||!Number.isFinite(b.remaining))continue;
  if(a.group!==b.group||a.reset!==b.reset||b.remaining>a.remaining||
     (Date.parse(a.reset)>Date.parse(before.at)&&Date.parse(a.reset)<=Date.parse(after.at)))return skip('crossed_reset');
  deltas[key]=Math.round((a.remaining-b.remaining)*10000)/10000;
 }
 if(!Object.keys(deltas).length)return skip('no_window_delta');
 if(!Object.values(deltas).some(n=>n>0)&&(usage.total<500||before.at===after.at))return skip('no_measurable_burn');
 const result=ledger.recordQuotaSample({id,pool,familyId,model,tokens:usage.total,...deltas,sinceRevision});
 return {...result,contaminated:result.reason==='not_isolated'};
}
function createWave({store,ledger,scan,work,authorize,profile,limits=E.environment()}){
 const policy=E.policy(limits);
 requireState(typeof scan==='function'&&typeof work==='function');
 let pending,busy=false,lastImplRoute=null;
 async function quote(request,format,signal,{partialPhaseOnly=false}={}){
  const s=store.snapshot();
  requireState(s?.state==='ready'&&['md','txt','js','json','html','css','py'].includes(format));
  if(s.privacy==='local_only')return {state:'privacy_stop'};
  const {branches,review,minimum,incrementalContext}=inputs(s,store,request,format);
  const telemetry=await scan(signal);
  signal.throwIfAborted();
  const scope={workflowId:s.workflowId,workflowLimits:s.workflowLimits};
  const resets=E.resetsOf(telemetry);
  const shared=ledger.view({...scope,resets}),left=shared.workflow.remaining;
  if(shared.workflow.unknown)return {state:'reconciliation_required'};
  const lookahead=lookaheadWorkflowBudget(s,shared,{
   branchCount:branches.length,
   level:s.level||'normal',
   allowPartialPhases:Boolean(s.allowPartialPhases||partialPhaseOnly)
  });
  const calls=Math.min(policy.maxCalls,left.calls,shared.global.remaining.calls??Infinity);
  const tokens=Math.min(policy.stopAfterTokens,left.tokens,shared.global.remaining.tokens??Infinity);
  function noteWaveLimit(){
   lookahead.layers.unshift({budgetLayer:'wave_policy',requiredCalls:branches.length,remainingCalls:policy.maxCalls,
    shortfallCalls:Math.max(0,branches.length-policy.maxCalls),shortfallTokens:Math.max(0,lookahead.stages[0].expected-policy.stopAfterTokens)});
   lookahead.budgetLayer='wave_policy';
   lookahead.feasible=false;
   lookahead.supportedActions=[];
   const gap=lookahead.layers[0];
   lookahead.bottleneck=gap.shortfallCalls?(gap.shortfallTokens?'both':'calls'):'tokens';
   lookahead.shortfall={calls:Math.max(lookahead.shortfall.calls,gap.shortfallCalls),
    tokens:Math.max(lookahead.shortfall.tokens,gap.shortfallTokens)};
  }
  if(policy.maxCalls<branches.length)noteWaveLimit();
  if(calls<branches.length||!tokens){
   const schedulingRationale={rejectedCandidates:[],rerouteReasons:[],budgetBottleneck:lookahead.bottleneck??'calls',lookahead};
   return {state:'budget_stop',decision:'HOLD_AND_ESCALATE',reason:'insufficient_workflow_budget',
    routingReason:'insufficient_workflow_budget',budgetLayer:lookahead.budgetLayer,supportedActions:[],schedulingRationale,
    ...(incrementalContext?{incrementalContext}:{}),
    lookahead,shortfall:lookahead.shortfall,options:lookahead.options};
  }
  if(!lookahead.feasible){
   const blockedState=lookahead.bottleneck==='tokens'?'paused':'budget_stop';
   const schedulingRationale={rejectedCandidates:[],rerouteReasons:[],budgetBottleneck:lookahead.bottleneck,lookahead};
   return {state:blockedState,decision:'HOLD_AND_ESCALATE',reason:'insufficient_workflow_budget',
    routingReason:'insufficient_workflow_budget',budgetLayer:lookahead.budgetLayer,supportedActions:[],schedulingRationale,
    ...(incrementalContext?{incrementalContext}:{}),
    lookahead,shortfall:lookahead.shortfall,options:lookahead.options};
  }
  for(const b of branches){
   for(const mat of b.materials||[]){
    if(mat.file.startsWith('candidate-')||mat.file==='previous.txt'){
     const check=W.checkCandidateBudget(mat.content);
     if(!check.ok){
      const schedulingRationale={rejectedCandidates:[{file:mat.file,reason:W.PAYLOAD_BUDGET_EXCEEDED}],rerouteReasons:[],budgetBottleneck:'tokens',lookahead};
      return {state:'paused',decision:'HOLD_AND_ESCALATE',reason:W.PAYLOAD_BUDGET_EXCEEDED,
       routingReason:W.PAYLOAD_BUDGET_EXCEEDED,schedulingRationale,
       ...(incrementalContext?{incrementalContext}:{}),
       errorCode:W.PAYLOAD_BUDGET_EXCEEDED,payloadBudget:{...check,file:mat.file},lookahead};
     }
    }
   }
   const promptCheck=W.measurePromptBudget({target:'branch.'+b.format,request:b.text,role:b.role,dependencies:b.materials});
   if(!promptCheck.ok){
    const schedulingRationale={rejectedCandidates:[{file:'prompt',reason:W.PAYLOAD_BUDGET_EXCEEDED}],rerouteReasons:[],budgetBottleneck:'tokens',lookahead};
    return {state:'paused',decision:'HOLD_AND_ESCALATE',reason:W.PAYLOAD_BUDGET_EXCEEDED,
     routingReason:W.PAYLOAD_BUDGET_EXCEEDED,schedulingRationale,
     ...(incrementalContext?{incrementalContext}:{}),
     errorCode:W.PAYLOAD_BUDGET_EXCEEDED,
     payloadBudget:{...promptCheck,file:'prompt',maxCandidateBytes:W.MAX_CANDIDATE_FILE_BYTES,
      reservedOverheadBytes:W.REVIEW_OVERHEAD_RESERVE_BYTES},lookahead};
   }
  }
  const acceptance=s.phase==='acceptance';
  const solved=E.solveWorkflowWaveDetailed({profile,ledger,limits:policy,telemetry,branches,shared},
   {calls,tokens,authors:s.authors,review,acceptance,minimum});
  const selected=solved.selected;
  const schedulingRationale={...solved.rationale,lookahead};
  // A forecast only explains a failed solve. It cannot reject a feasible assignment.
  const frozen=!selected&&solved.rationale.frozenCapacity;
  if(frozen){
   const gap=branches.length-frozen.available;
   lookahead.layers.push({budgetLayer:'budget_group',requiredCalls:branches.length,remainingCalls:frozen.available,
    shortfallCalls:gap,shortfallTokens:lookahead.stages[0].perCallTokens*gap});
   lookahead.budgetLayer='budget_group';
  }else if(!selected&&tokens===policy.stopAfterTokens&&tokens<lookahead.stages[0].expected){
   noteWaveLimit();
   schedulingRationale.budgetBottleneck=lookahead.bottleneck;
   return {state:'paused',decision:'HOLD_AND_ESCALATE',reason:'insufficient_workflow_budget',
    routingReason:'insufficient_workflow_budget',budgetLayer:lookahead.budgetLayer,supportedActions:[],schedulingRationale,
    lookahead,shortfall:lookahead.shortfall,options:lookahead.options,...(incrementalContext?{incrementalContext}:{})};
  }
  if(!selected)return {state:'paused',decision:'HOLD_AND_ESCALATE',reason:frozen?'budget_group_frozen':'no_eligible_combination',
   budgetLayer:lookahead.budgetLayer,supportedActions:[],
   routingReason:solved.rationale.routingReason,schedulingRationale,
   ...(incrementalContext?{incrementalContext}:{}),lookahead};
  const assignments=selected.map((x,i)=>{
   const ident=A.identityOf(x.pool,shared.poolGroups);
   return {
    slot:i+1,pool:x.pool,poolId:x.pool,adapterId:x.adapterId??ident.adapterId,
    budgetGroupId:x.budgetGroupId??shared.poolGroups?.[x.pool]??ident.budgetGroupId,
    model:x.route.model,effort:x.route.effort,level:x.level,
    ability:x.ability,minimum:review?minimum:null,expectedTokens:x.expectedTokens,reservedTokens:x.reservedTokens,
    isolation:acceptance&&s.authors.includes(x.pool)?'same_pool_fresh_context':acceptance?'different_pool':'independent',
    inputHash:sha(JSON.stringify(x.task)),risks:x.risks,notices:x.notices
   };
  });
  const collabPools=assignments.length>=2?assignments.map(a=>a.pool):
   (acceptance&&s.authors.length?[...s.authors,assignments[0].pool]:assignments.map(a=>a.pool));
  const collaborationType=A.collaborationKind(collabPools,shared.poolGroups);
  const round=roundOf(s);
  const intent={workflowId:s.workflowId,revision:s.revision,phase:s.phase,version:s.version,round,
   planHash:s.planHash,collaborationType,routingReason:solved.rationale.routingReason,schedulingRationale,
   ...(incrementalContext?{incrementalContext}:{}),
   assignments,limits:shared.workflow.limits,timeoutSeconds:policy.timeoutSeconds,lookahead};
  return {intent,selected,inputHash:sha(JSON.stringify(intent)),scope,resets,revision:shared.revision,before:E.readings(telemetry)};
 }
 async function preview(request,{format='js',signal=new AbortController().signal,partialPhaseOnly=false}={}){
  requireState(!busy);busy=true;pending=null;
  try{
   const q=await quote(request,format,signal,{partialPhaseOnly});
   if(!q.intent){
    if(q.lookahead)q.lookahead.supportedActions=[];
    return {...q,budgetLayer:q.budgetLayer??q.lookahead?.budgetLayer??null,supportedActions:[]};
   }
   const planId=randomUUID(),batchId=randomUUID();
   const decisions=q.intent.assignments.flatMap(x=>x.risks.map(r=>({
    branchId:x.slot,prompt:r.prompt,
    grant:strictGrant({planId,decisionId:randomUUID(),pool:x.pool,kind:r.kind,task:x.slot,
     attempt:1,calls:1,maxTokens:x.reservedTokens,expectedTokens:x.expectedTokens})
   })));
   const plan={...q.intent,planId,batchId,decisions,budgetLayer:q.intent.lookahead.budgetLayer,supportedActions:['terminate'],state:decisions.length?'confirmation_required':'awaiting_confirmation'};
   pending={plan,inputHash:q.inputHash,request,format,partialPhaseOnly,expires:Date.now()+900000};
   return structuredClone(plan);
  }finally{busy=false}
 }
 function recordAcceptance(){
  if(!lastImplRoute||typeof ledger.recordQualityFeedback!=='function')return;
  const next=store.snapshot(),rev=next.reviews.at(-1);
  if(rev?.phase!=='acceptance'||rev.round!==lastImplRoute.round||rev.planId!==next.plans.at(-1))return;
  // A verify verdict requests a human decision. Bind it to the committed
  // attestation for this exact report before learning a positive outcome.
  const attested=rev.verdict==='verify'&&next.verifiedHash===rev.reportHash&&next.state==='awaiting_handoff';
  if(rev.verdict!=='reject'&&!attested)return;
  const report=JSON.parse(store.byHash(rev.reportHash));
  if(report.verdict!==rev.verdict||report.findings?.some(f=>f.rule==='invalid_report'))return;
  const fb=quality.toKernelFeedback(report);
  const {callId,pool,model,familyId,level,effort,priorPassProb}=lastImplRoute;
  ledger.recordQualityFeedback({
   id:callId,pool,model,familyId,role:'implementation',roleGroup:'coding_exec',
   difficulty:level,...(effort?{effort}:{}),passed:attested&&fb.passed,
   priorPassProb,signalSource:'p3_acceptance',blockerCount:fb.blockerCount
  });
  lastImplRoute=null;
 }
 async function run(batchId,{signal=new AbortController().signal}={}){
  requireState(!busy&&pending&&pending.plan.batchId===batchId);
  busy=true;
  const {plan,inputHash,request,format,partialPhaseOnly,expires}=pending;
  const {planId,phase}=plan;
  try{
   signal.throwIfAborted();
   if(Date.now()>=expires){pending=null;return {state:'expired'}}
   const approval=authorize?.(structuredClone(plan));
   if(!approval)return {state:plan.state};
   pending=null;
   strictWaveGrant(approval,plan);
   const sinceRevision=ledger.view().revision;
   const q=await quote(request,format,signal,{partialPhaseOnly});
   if(!q.intent)return q;
   if(q.inputHash!==inputHash||Date.now()>=expires)return {state:'replan_required'};
   signal.throwIfAborted();
   const holds=q.selected.map((x,i)=>({...q.scope,pool:x.pool,id:planId+':'+(i+1)+':1',
    tokens:x.reservedTokens,estimate:x.estimate,level:x.level,dependencyTokens:x.band.dependencyTokens,
    model:x.route.model,familyId:x.route.v2?.familyId,role:phaseToRole(phase),difficulty:LEVEL_DIFF_MAP[x.level]??'medium',
    reasoningEffort:E.toEffort5D(x.route.effort,x.level),
    override:x.risks.some(r=>r.kind==='borderline_budget')?'borderline':undefined,resets:q.resets}));
   const outcome=ledger.reserveWave(holds,q.revision);
   if(outcome!=='reserved')return {state:'replan_required',reason:outcome};
   let running;
   try{
    signal.throwIfAborted();
    running=store.append(plan.revision,{type:'begin',planId,phase,inputHash});
   }finally{
    if(!running)for(const h of holds)ledger.settle(h.id,'not_submitted');
   }
   const receipts=holds.map((h,i)=>({callId:h.id,task:i+1,attempt:1,pool:h.pool,model:h.model,familyId:h.familyId,
    isolation:plan.assignments[i].isolation,estimatedTokens:q.selected[i].expectedTokens,reservedTokens:h.tokens,
    usageStatus:'unknown',state:'running',usage:null,durationMs:null}));
   // No branch can advance the parent. A sibling's failure never detaches an in-flight worker.
   const onDiagnostic=(diag,rec)=>store.saveDiagnostic?.({
    runId:planId,stepId:phase+'-r'+plan.round+'-s'+rec.task,
    diagnostic:{...diag,runId:planId,stepId:phase+'-r'+plan.round+'-s'+rec.task}
   });
   const results=await Promise.allSettled(q.selected.map((x,i)=>
    E.executeBranch({ledger,work,limits:policy,signal,onDiagnostic},x,receipts[i])));
   let after=null;
   if(!signal.aborted){
    try{after=E.readings(await scan(signal))}catch{} // Telemetry loss cannot reverse a settled charge.
   }
   const artifacts=[],isolatedCandidates=[];
   let interrupted=false;
   for(const [i,result] of results.entries()){
    const r=receipts[i];
    if(result.status==='rejected'){
     interrupted=true;r.state='interrupted';
     try{r.usageStatus=ledger.closeInterrupted(r.callId)}catch{r.usageStatus='unknown'}
    }else if(result.value&&!signal.aborted){
     try{
      artifacts.push({slot:i+1,pool:r.pool,...store.save(result.value)});
      if(phase==='implementation'&&typeof store.saveCandidate==='function'){
       isolatedCandidates.push(store.saveCandidate({
        runId:planId,
        stepId:'implementation-r'+plan.round+'-s'+(i+1),
        filename:'candidate.'+format,
        content:result.value
       }));
      }
     }
     catch{interrupted=true;r.state='output_failed'}
    }
   }
   for(const r of receipts){
    r.before=q.before;r.after=after;
    r.quotaSample=measureQuota(ledger,r,q.before,after,sinceRevision,receipts.length>1);
   }
   if(phase==='implementation'&&q.intent.incrementalContext&&holds.length===1&&receipts[0]?.usageStatus==='confirmed'&&typeof ledger.recordReworkCompression==='function'){
    const ic=q.intent.incrementalContext;
    ledger.recordReworkCompression({
     id:holds[0].id,
     round:plan.round,
     baselineBytes:ic.baselineBytes,
     incrementalBytes:ic.incrementalBytes,
     savedBytes:ic.savedBytes,
     baselineTokens:ic.baselineTokens,
     incrementalTokens:ic.incrementalTokens,
     estimatedSavedTokens:ic.estimatedSavedTokens??ic.savedTokens,
     droppedDefects:ic.droppedDefects??0,
     estimator:ic.estimator??'utf8_bytes_div_3_payload_delta'
    });
   }
   const unaccountedCalls=receipts.filter(r=>r.usageStatus==='unknown').length;
   const confirmedTokens=receipts.reduce((n,r)=>n+(r.usage?.total??0),0);
   const reason=unaccountedCalls?'reconciliation_required':signal.aborted?'cancelled':interrupted?'interrupted':
    artifacts.length!==holds.length?'paused':null;
   let next=store.append(running.revision,reason?{type:'stop',planId,artifacts,reason}:{type:'finish',planId,artifacts});
   let roundClosure=null;
   if(next.state==='awaiting_verdict'){
    next=store.grade(next.revision);
    const lastRev=next.reviews.at(-1);
    if(lastRev){
     try{roundClosure=JSON.parse(store.byHash(lastRev.reportHash)).roundClosure??null}catch{}
    }
   }
   if(!reason&&phase==='implementation'&&q.selected.length===1&&holds.length===1){
    const sel=q.selected[0];
    lastImplRoute={
     round:plan.round,
     callId:holds[0].id,
     pool:sel.pool,
     model:sel.route.model,
     familyId:sel.route.v2?.familyId,
     effort:sel.route.effort,
     level:sel.level,
     priorPassProb:Number.isFinite(sel.route.v2?.passProb)?sel.route.v2.passProb:0.85
    };
   }else if(!reason&&phase==='acceptance')recordAcceptance();
   const payloadFail=receipts.find(r=>r.errorCode===W.PAYLOAD_BUDGET_EXCEEDED);
   return {state:next.state,phase:next.phase,planId,receipts,artifacts,
    ...(roundClosure?{roundClosure}:{}),
    ...(isolatedCandidates.length?{isolatedCandidates}:{}),
    ...(payloadFail?{errorCode:W.PAYLOAD_BUDGET_EXCEEDED,reason:W.PAYLOAD_BUDGET_EXCEEDED,payloadBudget:payloadFail.payloadBudget}:{}),
    unaccountedCalls,confirmedTokens,
    tokens:unaccountedCalls?null:confirmedTokens,workflow:ledger.view(q.scope).workflow};
  }finally{busy=false}
 }
 return {preview,run,recordAcceptance};
}
const PHASE_ROLE_MAP=Object.freeze({
 proposals:'proposal',
 plan_review:'review',
 implementation:'implementation',
 acceptance:'acceptance'
});
const LEVEL_DIFF_MAP=Object.freeze({easy:'low',normal:'medium',hard:'high'});
const EFFORT_5D_SET=new Set(['off','low','medium','high','xhigh']);
function phaseToRole(phase){
 return Object.hasOwn(PHASE_ROLE_MAP,phase)?PHASE_ROLE_MAP[phase]:'general';
}
function remainingStagesForPhase(phase){
 if(phase==='proposals')return [{role:'review',count:2},{role:'implementation',count:1,criticality:'blocking'},{role:'acceptance',count:1,criticality:'blocking'}];
 if(phase==='plan_review')return [{role:'implementation',count:1,criticality:'blocking'},{role:'acceptance',count:1,criticality:'blocking'}];
 if(phase==='implementation')return [{role:'acceptance',count:1,criticality:'blocking'}];
 return [];
}
const LOOKAHEAD_OPTIONS=Object.freeze(['expand_budget','terminate','partial_phase_only']);
function lookaheadWorkflowBudget(s,shared,{branchCount,level=s?.level||'normal',allowPartialPhases=Boolean(s?.allowPartialPhases)}={}){
 const K=require('./routing-kernel.cjs');
 const phase=s?.phase||'proposals';
 const currentCalls=Number.isSafeInteger(branchCount)&&branchCount>0
  ?branchCount:(['proposals','plan_review'].includes(phase)?2:1);
 const futureStages=remainingStagesForPhase(phase);
 const futureCalls=futureStages.reduce((n,st)=>n+st.count,0);
 const minCalls=currentCalls+futureCalls;
 const currentCrit=(phase==='implementation'||phase==='acceptance')&&(Boolean(s?.highRisk)||level==='hard')?'blocking':'normal';
 const difficulty=LEVEL_DIFF_MAP[level]??'medium';
 const memory5d=shared?.memory5d??null;
 const rawStages=[
  {phase,role:phaseToRole(phase),count:currentCalls,criticality:currentCrit},
  ...futureStages.map(st=>({role:st.role,count:st.count,criticality:st.criticality??'normal'}))
 ];
 let expected=0;
 const stages=rawStages.map(st=>{
  const effort=st.criticality==='blocking'?'high':'low';
  const est=K.estimateCost5D({memory5d,adapterId:'dsh',model:'*',role:st.role,difficulty,reasoningEffort:effort});
  const stageExpected=st.count*est.tokens;
  expected+=stageExpected;
  return {
   ...st,difficulty,reasoningEffort:effort,perCallTokens:est.tokens,
   low:Math.round(stageExpected*0.65),expected:stageExpected,high:Math.round(stageExpected*1.4)
  };
 });
 const tokens={low:Math.round(expected*0.65),expected,high:Math.round(expected*1.4)};
 const availCalls=Math.min(shared?.workflow?.remaining?.calls??0,shared?.global?.remaining?.calls??Infinity);
 const availTokens=Math.min(shared?.workflow?.remaining?.tokens??0,shared?.global?.remaining?.tokens??Infinity);
 const shortfall={calls:Math.max(0,minCalls-availCalls),tokens:Math.max(0,tokens.expected-availTokens)};
 const callsFeasible=availCalls>=minCalls;
 const tokensFeasible=availTokens>=tokens.expected;
 const feasible=allowPartialPhases?(availCalls>=currentCalls&&availTokens>0):(callsFeasible&&tokensFeasible);
 const layers=[];
 for(const [budgetLayer,left] of [['workflow',shared?.workflow?.remaining],['global',shared?.global?.remaining]]){
  const calls=left?.calls??(budgetLayer==='workflow'?0:Infinity),balance=left?.tokens??(budgetLayer==='workflow'?0:Infinity);
  if(calls<minCalls||balance<tokens.expected)layers.push({budgetLayer,requiredCalls:minCalls,remainingCalls:Number.isFinite(calls)?calls:null,
   shortfallCalls:Math.max(0,minCalls-calls),shortfallTokens:Math.max(0,tokens.expected-balance)});
 }
 const bottleneck=feasible?null:(!callsFeasible&&!tokensFeasible?'both':!callsFeasible?'calls':'tokens');
 return {
  budgetLayer:layers[0]?.budgetLayer??null,layers,supportedActions:feasible?['terminate']:[],
  viewMode:'explicit_stages',phase,currentCalls,futureCalls,minCalls,stages,tokens,
  available:{calls:availCalls,tokens:availTokens},shortfall,feasible,bottleneck,
  allowPartialPhases:Boolean(allowPartialPhases),options:feasible?[]:[...LOOKAHEAD_OPTIONS]
 };
}
module.exports={transition,estimate,roundOf,MAX_ROUNDS,createWave,phaseToRole,remainingStagesForPhase,lookaheadWorkflowBudget};
