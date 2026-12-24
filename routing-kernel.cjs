'use strict';
// Orchestrator-agnostic L1 routing and budget scheduling kernel.
// Exposes the three standard hooks: advise / reserve+submit+settle / recordQualityFeedback.
// Contains zero workflow-specific stage names. Zero external dependencies.
const fs=require('node:fs'),path=require('node:path');
const defaultAdapters=require('./adapters.cjs');

const ROLES=Object.freeze(['proposal','review','implementation','acceptance','general']);
const DIFFICULTIES=Object.freeze(['low','medium','high']);
const CRITICALITIES=Object.freeze(['normal','high','blocking']);
const ADMISSION_DECISIONS=Object.freeze(['ALLOW','DEGRADE_OR_REROUTE','HOLD_AND_ESCALATE']);
const BUDGET_VIEW_MODES=Object.freeze(['explicit_stages','envelope_watermark']);
const FAILURE_TYPES=Object.freeze(['none','output_truncated','schema_invalid','quality_rejected']);
const PARAM_DELIVERY_MODES=Object.freeze(['native_param','prompt_guard']);
const ESCALATION_OPTIONS=Object.freeze(['wait_quota_reset','switch_budget_group','expand_budget']);
const REASONING_EFFORTS=Object.freeze(['off','low','medium','high','xhigh']);
const SETTLE_STATES=Object.freeze(['confirmed','manual_estimated','unknown_frozen','unknown','not_submitted','released']);

const BASE_ROLE_PRIORS=Object.freeze({
 proposal:Object.freeze({input:2600,output:14000}),
 review:Object.freeze({input:3400,output:6000}),
 implementation:Object.freeze({input:3800,output:8500}),
 acceptance:Object.freeze({input:4200,output:5500}),
 general:Object.freeze({input:2400,output:6000})
});
const EFFORT_OUTPUT_MULTIPLIER=Object.freeze({off:0.55,low:1.0,medium:1.55,high:2.25,xhigh:2.8});
const DIFFICULTY_MULTIPLIER=Object.freeze({
 low:Object.freeze({input:0.75,output:0.6}),
 medium:Object.freeze({input:1.0,output:1.0}),
 high:Object.freeze({input:1.3,output:1.55})
});
const ROLE_ABILITY_INDEX=Object.freeze({
 proposal:3,review:4,implementation:2,acceptance:4,general:2
});
const ROLE_OUTPUT_CONTRACTS=Object.freeze({
 proposal:Object.freeze({type:'object',required:['summary','architecture','risks','verification'],additionalProperties:false,maxProseChars:2000}),
 review:Object.freeze({type:'object',required:['kind','subject','checks','externals','findings'],additionalProperties:false,maxProseChars:1600}),
 implementation:Object.freeze({type:'object',required:['content'],additionalProperties:false,maxProseChars:24000}),
 acceptance:Object.freeze({type:'object',required:['kind','subject','checks','externals','findings'],additionalProperties:false,maxProseChars:1600}),
 general:Object.freeze({type:'object',required:['content'],additionalProperties:false,maxProseChars:4000})
});
function assembleIncrementalContext({baseRequest='',openDefects=[],keyDiff='',anchors=[],previousFullHistory=''}={}){
 if(typeof baseRequest!=='string'||typeof keyDiff!=='string'||typeof previousFullHistory!=='string')
  throw codedError('无效上下文文本','INVALID_CONTEXT');
 if(!Array.isArray(openDefects)||!Array.isArray(anchors))
  throw codedError('无效缺陷或锚点列表','INVALID_CONTEXT');
 const retained=openDefects.filter(d=>{
  if(!d||typeof d!=='object')return false;
  const sev=d.severity??d.level??'blocker';
  const status=d.status??'open';
  return status!=='closed'&&(sev==='blocker'||sev==='required');
 }).map(d=>({
  ...(d.id!==undefined?{id:d.id}:{}),
  severity:d.severity??d.level??'blocker',
  location:d.location??'',
  summary:d.summary??d.candidate??d.message??''
 }));
 const packet={request:baseRequest,openDefects:retained,keyDiff,anchors};
 const text=JSON.stringify(packet);
 const baselineText=JSON.stringify({request:baseRequest,previousFullHistory,defects:openDefects,keyDiff,anchors});
 const baselineBytes=Buffer.byteLength(baselineText,'utf8');
 const incrementalBytes=Buffer.byteLength(text,'utf8');
 const baselineTokens=Math.ceil(baselineBytes/3);
 const incrementalTokens=Math.ceil(incrementalBytes/3);
 const savedTokens=Math.max(0,baselineTokens-incrementalTokens);
 const reductionRatio=baselineTokens>0?Math.round((savedTokens/baselineTokens)*10000)/10000:0;
 return {packet,text,stats:{baselineBytes,incrementalBytes,baselineTokens,incrementalTokens,savedTokens,reductionRatio}};
}
const DEFAULT_WATERMARK_RATIO=0.30;

function codedError(message,code){
 const err=Error(message);err.code=code;return err;
}
function isSafeNonNegInt(n,max=1e12){
 return Number.isSafeInteger(n)&&n>=0&&n<=max;
}
function isValidRatio(v){
 return typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1;
}
function assertNoForbiddenKeys(obj,adapters=defaultAdapters){
 if(!obj||typeof obj!=='object')return;
 if(Array.isArray(obj)){
  for(const item of obj)assertNoForbiddenKeys(item,adapters);
  return;
 }
 for(const k of Object.keys(obj)){
  if(adapters.isForbiddenKey(k))throw codedError('检测到非法键名: '+k,'FORBIDDEN_KEY');
  const val=obj[k];
  if(val&&typeof val==='object')assertNoForbiddenKeys(val,adapters);
 }
}
function defaultEffortFor(difficulty){
 return difficulty==='high'?'medium':'low';
}
function resolveSupportedEffort(target,availableEfforts){
 if(!Array.isArray(availableEfforts)||!availableEfforts.length)return target;
 if(availableEfforts.includes(target))return target;
 const order=['off','low','medium','high','xhigh'];
 const idx=order.indexOf(target);
 if(idx<0)return availableEfforts[0];
 for(let i=idx;i<order.length;i++)if(availableEfforts.includes(order[i]))return order[i];
 for(let i=idx-1;i>=0;i--)if(availableEfforts.includes(order[i]))return order[i];
 return availableEfforts[0];
}
function defaultParamDelivery(adapter){
 const caps=adapter?.paramCapabilities;
 const re=caps?.reasoningEffort??(adapter?.efforts?'native_param':'prompt_guard');
 const mo=caps?.maxOutputTokens??'prompt_guard';
 return {mode:re==='native_param'?'native_param':'prompt_guard',reasoningEffort:re,maxOutputTokens:mo};
}
function computeOutputCeiling({role='general',difficulty='medium',reasoningEffort='low',estimatedOutputTokens=6000,bumpFactor=1}={}){
 if(!ROLES.includes(role))throw codedError('无效任务角色','INVALID_ROLE');
 if(!DIFFICULTIES.includes(difficulty))throw codedError('无效任务难度','INVALID_DIFFICULTY');
 if(!REASONING_EFFORTS.includes(reasoningEffort))throw codedError('无效推理档位','INVALID_EFFORT');
 if(!Number.isFinite(bumpFactor)||bumpFactor<1||bumpFactor>8)throw codedError('无效输出缓冲系数','INVALID_RATIO');
 const est=isSafeNonNegInt(estimatedOutputTokens)&&estimatedOutputTokens>0?estimatedOutputTokens:6000;
 const mult={off:1.5,low:1.8,medium:2.1,high:2.4,xhigh:2.6}[reasoningEffort]??2.0;
 const floor=(role==='proposal'||role==='implementation')?8192:4096;
 return Math.min(65536,Math.max(floor,Math.ceil(est*mult*bumpFactor)));
}
function estimateBaseline({role='general',difficulty='medium',reasoningEffort='low',dependencyTokens=0,startupTokens=2400}={}){
 const base=BASE_ROLE_PRIORS[role]??BASE_ROLE_PRIORS.general;
 const diffMult=DIFFICULTY_MULTIPLIER[difficulty]??DIFFICULTY_MULTIPLIER.medium;
 const effMult=EFFORT_OUTPUT_MULTIPLIER[reasoningEffort]??1.0;
 const start=isSafeNonNegInt(startupTokens)?startupTokens:2400;
 const dep=isSafeNonNegInt(dependencyTokens)?dependencyTokens:0;
 const inputTokens=Math.round(Math.max(base.input,start)*diffMult.input)+dep;
 const outputTokens=Math.round(base.output*diffMult.output*effMult);
 return {inputTokens,outputTokens,tokens:inputTokens+outputTokens,priorInput:inputTokens,priorOutput:outputTokens};
}
function readMemory5DEntry(memory5d,key){
 if(!memory5d)return undefined;
 if(memory5d instanceof Map)return memory5d.get(key);
 if(typeof memory5d==='object'&&Object.hasOwn(memory5d,key))return memory5d[key];
 return undefined;
}
function estimateCost5D({memory5d=null,adapterId='dsh',model='default',role='general',difficulty='medium',reasoningEffort='low',dependencyTokens=0,startupTokens=2400}={}){
 const prior=estimateBaseline({role,difficulty,reasoningEffort,dependencyTokens,startupTokens});
 const keys=[
  {level:1,key:[adapterId,model,role,difficulty,reasoningEffort].join('|'),cap:0.85,k:3},
  {level:2,key:[adapterId,'*',role,difficulty,reasoningEffort].join('|'),cap:0.55,k:5},
  {level:3,key:[adapterId,'*',role,'*',reasoningEffort].join('|'),cap:0.35,k:7}
 ];
 let stat=null,fallbackLevel=4,weight=0;
 for(const item of keys){
  const found=readMemory5DEntry(memory5d,item.key);
  if(found&&found.samples>0){
   stat=found;
   fallbackLevel=item.level;
   weight=Math.min(item.cap,found.samples/(found.samples+item.k));
   break;
  }
 }
 if(!stat){
  return {
   inputTokens:prior.inputTokens,
   outputTokens:prior.outputTokens,
   tokens:prior.tokens,
   priorInput:prior.inputTokens,
   priorOutput:prior.outputTokens,
   fallbackLevel:4,
   samples:0,
   weight:0
  };
 }
 const inputTokens=Math.max(dependencyTokens,Math.round((1-weight)*prior.inputTokens+weight*stat.ewmaInput));
 const outputTokens=Math.max(100,Math.round((1-weight)*prior.outputTokens+weight*stat.ewmaOutput));
 return {
  inputTokens,
  outputTokens,
  tokens:inputTokens+outputTokens,
  priorInput:prior.inputTokens,
  priorOutput:prior.outputTokens,
  fallbackLevel,
  samples:stat.samples,
  weight:Math.round(weight*10000)/10000
 };
}
function tightest(a,b){
 if(a===null||a===undefined)return b===undefined?null:b;
 if(b===null||b===undefined)return a;
 return Math.min(a,b);
}
function validateTaskProfile(taskProfile,adapters){
 if(!taskProfile||typeof taskProfile!=='object'||Array.isArray(taskProfile))
  throw codedError('无效任务画像','INVALID_TASK_PROFILE');
 assertNoForbiddenKeys(taskProfile,adapters);
 const {
  role,
  difficulty='medium',
  criticality='normal',
  dependencyTokens=0,
  excludePools=[],
  preferredPool=null,
  minAbility=0,
  runId='default',
  meta=null
 }=taskProfile;
 if(!ROLES.includes(role))throw codedError('无效任务角色','INVALID_ROLE');
 if(!DIFFICULTIES.includes(difficulty))throw codedError('无效任务难度','INVALID_DIFFICULTY');
 if(!CRITICALITIES.includes(criticality))throw codedError('无效任务关键等级','INVALID_CRITICALITY');
 if(!isSafeNonNegInt(dependencyTokens))throw codedError('无效依赖 Token 数','INVALID_SAFE_INTEGER');
 if(!Array.isArray(excludePools)||excludePools.some(p=>typeof p!=='string'||adapters.isForbiddenKey(p)))
  throw codedError('无效排除池列表','INVALID_EXCLUDE_POOLS');
 if(preferredPool!==null&&(typeof preferredPool!=='string'||adapters.isForbiddenKey(preferredPool)))
  throw codedError('无效首选池','FORBIDDEN_KEY');
 if(!isSafeNonNegInt(minAbility,100))throw codedError('无效最低能力门槛','INVALID_SAFE_INTEGER');
 if(typeof runId!=='string'||!runId.trim()||runId.length>128||adapters.isForbiddenKey(runId))
  throw codedError('无效运行编号','INVALID_RUN_ID');
 if(meta!==null&&(typeof meta!=='object'||Array.isArray(meta)))
  throw codedError('无效扩展元数据','INVALID_META');
 return {
  role,difficulty,criticality,dependencyTokens,
  excludePools:new Set(excludePools),
  preferredPool,minAbility,runId,
  meta:meta?structuredClone(meta):{}
 };
}

function createRoutingKernel({ledger=null,adapters=defaultAdapters,clock=Date.now}={}){
 const callRegistry=new Map();
 const feedbackLog=new Map();
 const roleLocks=new Map(); // `${runId}\0${role}` -> { reasoningEffort, reason }
 const ceilingBumps=new Map(); // `${runId}\0${role}` -> number
 const truncationCounts=new Map(); // `${runId}\0${role}` -> number
 const effortCaps=new Map(); // `${runId}\0${role}` -> max effort string after repeated truncation
 const decisionTrace=[];

 function lockKey(runId,role){return runId+'\0'+role}
 const abilityStats=new Map(); // `${adapterId}|${model}|${role}` -> { passes, total }
 function abilityKey(adapterId,model,role){
  return [adapterId??'unknown',model??'default',role??'general'].join('|');
 }
 function effectiveAbility(adapterId,model,role,priorAbility){
  const prior=isSafeNonNegInt(priorAbility,100)?priorAbility:85;
  if(adapters.isForbiddenKey(adapterId)||adapters.isForbiddenKey(model)||adapters.isForbiddenKey(role))return prior;
  const stat=abilityStats.get(abilityKey(adapterId,model,role));
  if(!stat||!stat.total)return prior;
  const w=Math.min(0.45,stat.total/(stat.total+4));
  const observed=100*(stat.passes/stat.total);
  return Math.max(0,Math.min(100,Math.round((1-w)*prior+w*observed)));
 }

 function buildCandidates(budgetContext,shared,task){
  const roleAbilityIdx=ROLE_ABILITY_INDEX[task?.role]??ROLE_ABILITY_INDEX.general;
  if(Array.isArray(budgetContext?.candidates)){
   return budgetContext.candidates.map(c=>{
    if(!c||typeof c!=='object'||Array.isArray(c))throw codedError('无效候选资源','INVALID_CANDIDATE');
    assertNoForbiddenKeys(c,adapters);
    const poolId=c.poolId??c.pool;
    const okPool=typeof adapters.validPoolId==='function'?adapters.validPoolId(poolId):adapters.validSlug(poolId);
    if(typeof poolId!=='string'||adapters.isForbiddenKey(poolId)||!okPool)
     throw codedError('无效候选池编号','INVALID_CANDIDATE');
    const adapter=adapters.get(poolId);
    const ident=adapter?adapters.identityOf(poolId,shared?.poolGroups):{
     adapterId:c.adapterId??poolId,
     poolId,
     budgetGroupId:c.budgetGroupId??poolId
    };
    const adapterId=c.adapterId??ident.adapterId;
    const budgetGroupId=c.budgetGroupId??ident.budgetGroupId;
    if(adapters.isForbiddenKey(adapterId)||adapters.isForbiddenKey(budgetGroupId))
     throw codedError('候选身份含非法键名','FORBIDDEN_KEY');
    const availableEfforts=Array.isArray(c.availableEfforts)?[...c.availableEfforts]:
     (Array.isArray(adapter?.efforts)?[...adapter.efforts]:['low','medium','high']);
    const paramDetails=c.paramCapabilities?{
     mode:c.paramCapabilities.reasoningEffort==='native_param'?'native_param':'prompt_guard',
     reasoningEffort:c.paramCapabilities.reasoningEffort??'prompt_guard',
     maxOutputTokens:c.paramCapabilities.maxOutputTokens??'prompt_guard'
    }:defaultParamDelivery(adapter);
    const bg=c.budgetGroup??shared?.budgetGroups?.[budgetGroupId]??null;
    const pw=c.poolWindow??shared?.pools?.[poolId]??null;
    const frozen=!!(c.frozen||bg?.frozen||shared?.blockedGroups?.includes(budgetGroupId)||shared?.blocked?.includes(poolId));
    return {
     adapterId,
     poolId,
     budgetGroupId,
     model:c.model??adapter?.models?.[0]??'default',
     ability:isSafeNonNegInt(c.ability,100)?c.ability:(adapter?.abilities?.[roleAbilityIdx]??85),
     startupTokens:isSafeNonNegInt(c.startupTokens)?c.startupTokens:(adapter?.startupTokens??2400),
     availableEfforts,
     paramDetails,
     remaining:{
      calls:tightest(c.remaining?.calls??pw?.remaining?.calls??null,bg?.remaining?.calls??null),
      tokens:tightest(c.remaining?.tokens??pw?.remaining?.tokens??null,bg?.remaining?.tokens??null)
     },
     frozen
    };
   });
  }
  const list=[];
  for(const a of adapters.all()){
   if(a.legacy||!a.cli||(typeof adapters.isEnabled==='function'&&!adapters.isEnabled(a)))continue;
   const ident=adapters.identityOf(a.id,shared?.poolGroups);
   const bg=shared?.budgetGroups?.[ident.budgetGroupId]??null;
   const pw=shared?.pools?.[a.id]??null;
   const frozen=!!(bg?.frozen||shared?.blockedGroups?.includes(ident.budgetGroupId)||shared?.blocked?.includes(a.id));
   list.push({
    adapterId:ident.adapterId,
    poolId:ident.poolId,
    budgetGroupId:ident.budgetGroupId,
    model:a.models?.[0]??'default',
    ability:a.abilities?.[roleAbilityIdx]??85,
    startupTokens:a.startupTokens??2400,
    availableEfforts:Array.isArray(a.efforts)?[...a.efforts]:['low','medium','high'],
    paramDetails:defaultParamDelivery(a),
    remaining:{
     calls:tightest(pw?.remaining?.calls??null,bg?.remaining?.calls??null),
     tokens:tightest(pw?.remaining?.tokens??null,bg?.remaining?.tokens??null)
    },
    frozen
   });
  }
  return list;
 }

 function resolveShared(budgetContext){
  if(!ledger)return null;
  const viewOpts={};
  if(budgetContext?.resets)viewOpts.resets=budgetContext.resets;
  if(budgetContext?.workflowId!==undefined)viewOpts.workflowId=budgetContext.workflowId;
  if(budgetContext?.workflowLimits!==undefined)viewOpts.workflowLimits=budgetContext.workflowLimits;
  return ledger.view(viewOpts);
 }

 function estimateFor(task,cand,effort,memory5d){
  return estimateCost5D({
   memory5d:memory5d??null,
   adapterId:cand.adapterId,
   model:cand.model,
   role:task.role,
   difficulty:task.difficulty,
   reasoningEffort:effort,
   dependencyTokens:task.dependencyTokens,
   startupTokens:cand.startupTokens
  });
 }

 function resolveAvailable(cand,budgetContext,shared){
  const wfRem=budgetContext?.workflowBudget??shared?.workflow?.remaining??null;
  const globalRem=shared?.global?.remaining??null;
  return {
   calls:tightest(tightest(wfRem?.calls??null,globalRem?.calls??null),cand.remaining?.calls??null),
   tokens:tightest(tightest(wfRem?.tokens??null,globalRem?.tokens??null),cand.remaining?.tokens??null)
  };
 }

 function computeReserve(budgetContext){
  const bv=budgetContext?.budgetView;
  if(!bv)return {viewMode:'none',calls:0,tokens:0,watermarkRatio:null};
  assertNoForbiddenKeys(bv,adapters);
  if(!BUDGET_VIEW_MODES.includes(bv.mode))throw codedError('无效预算视野模式','INVALID_BUDGET_VIEW');
  if(bv.mode==='envelope_watermark'){
   const ratio=bv.watermarkRatio??DEFAULT_WATERMARK_RATIO;
   if(!isValidRatio(ratio))throw codedError('无效收尾水线比例','INVALID_RATIO');
   const env=bv.envelope??{calls:null,tokens:null};
   if(env.calls!==null&&env.calls!==undefined&&!isSafeNonNegInt(env.calls))
    throw codedError('无效预算包调用数','INVALID_SAFE_INTEGER');
   if(env.tokens!==null&&env.tokens!==undefined&&!isSafeNonNegInt(env.tokens))
    throw codedError('无效预算包 Token 数','INVALID_SAFE_INTEGER');
   return {
    viewMode:'envelope_watermark',
    calls:env.calls==null?0:Math.ceil(env.calls*ratio),
    tokens:env.tokens==null?0:Math.ceil(env.tokens*ratio),
    watermarkRatio:ratio
   };
  }
  const stages=Array.isArray(bv.remainingMandatoryStages)?bv.remainingMandatoryStages:[];
  let calls=0,tokens=0;
  for(const st of stages){
   if(!st||typeof st!=='object')throw codedError('无效后续阶段声明','INVALID_BUDGET_VIEW');
   assertNoForbiddenKeys(st,adapters);
   if(!ROLES.includes(st.role))throw codedError('无效后续阶段角色','INVALID_ROLE');
   const count=st.count??1;
   if(!isSafeNonNegInt(count)||count===0)throw codedError('无效后续阶段次数','INVALID_SAFE_INTEGER');
   const diff=st.difficulty??'medium';
   const crit=st.criticality??'normal';
   const est=estimateBaseline({
    role:st.role,
    difficulty:diff,
    reasoningEffort:crit==='blocking'?'high':'low'
   });
   calls+=count;
   tokens+=count*(isSafeNonNegInt(st.estimatedTokens)?st.estimatedTokens:est.tokens);
  }
  return {viewMode:'explicit_stages',calls,tokens,watermarkRatio:null};
 }

 function advise(taskProfile,budgetContext={}){
  if(!budgetContext||typeof budgetContext!=='object'||Array.isArray(budgetContext))
   throw codedError('无效预算上下文','INVALID_BUDGET_CONTEXT');
  assertNoForbiddenKeys(budgetContext,adapters);
  const task=validateTaskProfile(taskProfile,adapters);
  const shared=resolveShared(budgetContext);
  const allCandidates=buildCandidates(budgetContext,shared,task);
  const reserve=computeReserve(budgetContext);
  let v2Pick=null;
  if(budgetContext.routingSnapshot&&typeof budgetContext.routingSnapshot==='object'){
   const R=require('./router.js');
   const v2Res=R.solveWaveV2([{
    text:task.meta?.text||'',
    role:task.role,
    difficulty:task.difficulty,
    criticality:task.criticality,
    blocking:task.criticality==='blocking',
    highRisk:Boolean(task.meta?.highRisk),
    excludePools:[...task.excludePools],
    preferredPool:task.preferredPool||undefined
   }],budgetContext.routingSnapshot,{mode:budgetContext.mode||'balanced',anchorPolicy:budgetContext.anchorPolicy});
   v2Pick=v2Res.assignments?.[0]||null;
  }
  const eligible=allCandidates
   .filter(c=>!task.excludePools.has(c.poolId)&&!c.frozen&&c.ability>=task.minAbility)
   .sort((a,b)=>{
    if(v2Pick){
     const aMatch=a.poolId===v2Pick.poolId&&a.model===v2Pick.modelId?1:0;
     const bMatch=b.poolId===v2Pick.poolId&&b.model===v2Pick.modelId?1:0;
     if(aMatch!==bMatch)return bMatch-aMatch;
     const aPool=a.poolId===v2Pick.poolId?1:0;
     const bPool=b.poolId===v2Pick.poolId?1:0;
     if(aPool!==bPool)return bPool-aPool;
    }
    if(task.preferredPool){
     if(a.poolId===task.preferredPool&&b.poolId!==task.preferredPool)return -1;
     if(b.poolId===task.preferredPool&&a.poolId!==task.preferredPool)return 1;
    }
    return b.ability-a.ability;
   });

  if(!eligible.length){
   const anyFrozen=allCandidates.some(c=>c.frozen);
   const record={
    decision:'HOLD_AND_ESCALATE',
    reason:anyFrozen?'all_candidate_groups_frozen':'no_eligible_candidate',
    selection:null,
    budgetBreakdown:{
     viewMode:reserve.viewMode,
     available:{calls:0,tokens:0},
     currentStepEstimate:{calls:1,tokens:0,inputTokens:0,outputTokens:0},
     mandatoryFutureReserve:{calls:reserve.calls,tokens:reserve.tokens},
     reworkAllowance:{calls:-(1+reserve.calls),tokens:-reserve.tokens},
     completionFeasible:false,
     watermarkRatio:reserve.watermarkRatio,
     bottleneck:anyFrozen?'frozen':'calls'
    },
    stopOptions:[...ESCALATION_OPTIONS],
    routingPolicy:{lockedReason:null,escalated:false,effortSource:'none'},
    meta:task.meta
   };
   decisionTrace.push({at:clock(),role:task.role,decision:record.decision,reason:record.reason});
   return record;
  }

  const primary=eligible[0];
  const lock=roleLocks.get(lockKey(task.runId,task.role))??null;
  const bump=ceilingBumps.get(lockKey(task.runId,task.role))??1;
  const memory5d=budgetContext.memory5d??shared?.memory5d??null;
  const requestedEffort=taskProfile.reasoningEffort&&REASONING_EFFORTS.includes(taskProfile.reasoningEffort)
   ?taskProfile.reasoningEffort:(v2Pick&&REASONING_EFFORTS.includes(v2Pick.effort)?v2Pick.effort:defaultEffortFor(task.difficulty));

  // Deterministic quality-preserving escalation rules (no fragile cost/p division):
  // 1) blocking criticality locks high tier.
  // 2) zero rework call margin forbids low-tier trial-and-error and picks high tier directly.
  // 3) prior failure in this run+role locks upgraded tier.
  const primaryAvailable=resolveAvailable(primary,budgetContext,shared);
  const primaryReworkCalls=primaryAvailable.calls===null?null:primaryAvailable.calls-1-reserve.calls;
  const zeroReworkMargin=primaryReworkCalls!==null&&primaryReworkCalls===0;

  let targetEffort=requestedEffort;
  let effortSource='default_policy';
  let lockedReason=null;
  let effortLocked=false;
  if(lock){
   targetEffort=lock.reasoningEffort;
   effortSource='quality_lock';
   lockedReason=lock.reason;
   effortLocked=true;
  }else if(task.criticality==='blocking'){
   targetEffort='high';
   effortSource='deterministic_rule_blocking';
   lockedReason='blocking_criticality';
   effortLocked=true;
  }else if(zeroReworkMargin){
   targetEffort='high';
   effortSource='deterministic_rule_tight_calls';
   lockedReason='zero_rework_call_margin';
   effortLocked=true;
  }

  function evaluate(cand,effort){
   const eff=resolveSupportedEffort(effort,cand.availableEfforts);
   const est=estimateFor(task,cand,eff,memory5d);
   const available=resolveAvailable(cand,budgetContext,shared);
   const reworkCalls=available.calls===null?null:available.calls-1-reserve.calls;
   const reworkTokens=available.tokens===null?null:available.tokens-est.tokens-reserve.tokens;
   const callsOk=reworkCalls===null||reworkCalls>=0;
   const tokensOk=reworkTokens===null||reworkTokens>=0;
   const completionFeasible=callsOk&&tokensOk;
   const bottleneck=completionFeasible?null:(!callsOk&&!tokensOk?'both':!callsOk?'calls':'tokens');
   return {cand,effort:eff,est,available,reworkCalls,reworkTokens,callsOk,tokensOk,completionFeasible,bottleneck};
  }

  const maxCap=effortCaps.get(lockKey(task.runId,task.role))??null;
  if(maxCap){
   const effOrder=['off','low','medium','high','xhigh'];
   if(effOrder.indexOf(targetEffort)>effOrder.indexOf(maxCap)){
    targetEffort=maxCap;
    effortSource='truncation_effort_cap';
    lockedReason='capped_after_output_truncation';
    effortLocked=true;
   }
  }
  const primaryEval=evaluate(primary,targetEffort);
  let chosen=primaryEval;
  let decision='ALLOW';
  let reason='feasible_within_budget';

  if(!primaryEval.completionFeasible){
   let recovered=null;
   // 1) Token-only bottleneck on a non-blocking, unlocked task: try downgrading effort on same candidate.
   if(primaryEval.callsOk&&!primaryEval.tokensOk&&!effortLocked){
    const order=['xhigh','high','medium','low','off'];
    const curIdx=order.indexOf(primaryEval.effort);
    for(const nextEff of order.slice(curIdx+1)){
     if(!primary.availableEfforts.includes(nextEff))continue;
     const ev=evaluate(primary,nextEff);
     if(ev.completionFeasible){
      recovered=ev;
      decision='DEGRADE_OR_REROUTE';
      reason='downgraded_effort_for_token_headroom';
      effortSource='token_headroom_downgrade';
      break;
     }
    }
   }
   // 2) Try rerouting to another non-frozen eligible candidate (independent budgetGroupId first).
   if(!recovered&&eligible.length>1){
    const alternates=eligible.slice(1).sort((a,b)=>{
     const aIndep=a.budgetGroupId!==primary.budgetGroupId?1:0;
     const bIndep=b.budgetGroupId!==primary.budgetGroupId?1:0;
     return bIndep-aIndep||b.ability-a.ability;
    });
    for(const alt of alternates){
     const ev=evaluate(alt,targetEffort);
     if(ev.completionFeasible){
      recovered=ev;
      decision='DEGRADE_OR_REROUTE';
      reason=alt.budgetGroupId!==primary.budgetGroupId?'rerouted_independent_budget_group':'rerouted_alternate_pool';
      effortSource=effortLocked?effortSource:'reroute_policy';
      break;
     }
    }
   }
   if(recovered){
    chosen=recovered;
   }else{
    decision='HOLD_AND_ESCALATE';
    reason='insufficient_'+primaryEval.bottleneck+'_headroom';
   }
  }

  const {cand,effort:chosenEffort,est,available,reworkCalls,reworkTokens,completionFeasible,bottleneck}=chosen;
  const maxOutputTokens=computeOutputCeiling({
   role:task.role,difficulty:task.difficulty,reasoningEffort:chosenEffort,
   estimatedOutputTokens:est.outputTokens,bumpFactor:bump
  });
  const budgetBreakdown={
   viewMode:reserve.viewMode,
   available,
   currentStepEstimate:{
    calls:1,tokens:est.tokens,inputTokens:est.inputTokens,outputTokens:est.outputTokens,
    fallbackLevel:est.fallbackLevel,samples:est.samples,weight:est.weight
   },
   mandatoryFutureReserve:{calls:reserve.calls,tokens:reserve.tokens},
   reworkAllowance:{calls:reworkCalls,tokens:reworkTokens},
   completionFeasible,
   watermarkRatio:reserve.watermarkRatio,
   bottleneck
  };
  const record={
   decision,
   reason,
   selection:{
    adapterId:cand.adapterId,
    poolId:cand.poolId,
    budgetGroupId:cand.budgetGroupId,
    model:cand.model,
    reasoningEffort:chosenEffort,
    maxOutputTokens,
    paramDelivery:cand.paramDetails.mode,
    paramDetails:{reasoningEffort:cand.paramDetails.reasoningEffort,maxOutputTokens:cand.paramDetails.maxOutputTokens},
    outputContract:ROLE_OUTPUT_CONTRACTS[task.role]??ROLE_OUTPUT_CONTRACTS.general,
    collaborationType:shared?.poolGroups?adapters.collaborationKind(eligible.map(x=>x.poolId),shared.poolGroups):'single_pool'
   },
   budgetBreakdown,
   stopOptions:completionFeasible?[]:[...ESCALATION_OPTIONS],
   routingPolicy:{
    role:task.role,
    lockedReason,
    escalated:!!lock,
    effortSource
   },
   meta:task.meta
  };
  decisionTrace.push({
   at:clock(),role:task.role,poolId:cand.poolId,budgetGroupId:cand.budgetGroupId,
   reasoningEffort:chosenEffort,decision:record.decision,reason:record.reason,
   budgetBreakdown:structuredClone(budgetBreakdown)
  });
  return record;
 }

 function reserve(callId,plan={}){
  if(!ledger)throw codedError('内核未绑定账本','NO_LEDGER');
  if(typeof callId!=='string'||adapters.isForbiddenKey(callId))
   return {ok:false,status:'denied',code:adapters.isForbiddenKey(callId)?'FORBIDDEN_KEY':'INVALID_CALL_ID',callId};
  assertNoForbiddenKeys(plan,adapters);
  const sel=plan.selection??plan;
  const est=plan.budgetBreakdown?.currentStepEstimate??plan;
  const pool=sel.poolId??sel.pool;
  const tokens=plan.tokens??est.tokens;
  if(!isSafeNonNegInt(tokens)||tokens<=0)
   return {ok:false,status:'denied',code:'INVALID_SAFE_INTEGER',callId};
  const req={
   id:callId,
   pool,
   tokens,
   estimate:plan.estimate??tokens,
   apiCents:plan.apiCents??0,
   ...(plan.revision!==undefined?{revision:plan.revision}:{}),
   ...(plan.level!==undefined?{level:plan.level}:{}),
   ...(plan.workflowId!==undefined?{workflowId:plan.workflowId}:{}),
   ...(plan.workflowLimits!==undefined?{workflowLimits:plan.workflowLimits}:{}),
   ...(plan.resets!==undefined?{resets:plan.resets}:{}),
   ...(sel.model?{model:sel.model}:{}),
   ...(plan.role?{role:plan.role}:{}),
   ...(plan.difficulty?{difficulty:plan.difficulty}:{}),
   ...(sel.reasoningEffort?{reasoningEffort:sel.reasoningEffort}:{})
  };
  const res=ledger.reserveCall(req);
  if(res.ok){
   callRegistry.set(callId,{
    callId,
    adapterId:sel.adapterId??pool,
    poolId:pool,
    budgetGroupId:sel.budgetGroupId??pool,
    model:sel.model??null,
    role:plan.role??plan.routingPolicy?.role??null,
    difficulty:plan.difficulty??null,
    reasoningEffort:sel.reasoningEffort??null,
    maxOutputTokens:sel.maxOutputTokens??null,
    runId:plan.runId??'default'
   });
  }
  return {...res,callId};
 }

 function submit(callId,args={}){
  if(!ledger)throw codedError('内核未绑定账本','NO_LEDGER');
  const reg=callRegistry.get(callId);
  const id=args.id??reg?.poolId;
  return ledger.submit(callId,{id,model:args.model??reg?.model,effort:args.effort??reg?.reasoningEffort,task:args.task});
 }

 function settle(callId,receipt={}){
  if(!ledger)throw codedError('内核未绑定账本','NO_LEDGER');
  if(typeof callId!=='string'||adapters.isForbiddenKey(callId))
   return {ok:false,applied:false,duplicate:false,code:adapters.isForbiddenKey(callId)?'FORBIDDEN_KEY':'INVALID_CALL_ID',callId};
  if(!receipt||typeof receipt!=='object'||Array.isArray(receipt))
   throw codedError('无效结算回执','INVALID_RECEIPT');
  assertNoForbiddenKeys(receipt,adapters);
  const stateInput=receipt.state;
  if(!SETTLE_STATES.includes(stateInput))
   return {ok:false,applied:false,duplicate:false,code:'INVALID_SETTLE_STATE',callId};

  // CLI exitCode === 0 alone never confirms billing when usage is missing.
  let effectiveState=stateInput;
  const missingUsage=receipt.usage===null||receipt.usage===undefined;
  const emptyContent=receipt.content!==undefined&&(typeof receipt.content!=='string'||!receipt.content.trim());
  if(effectiveState==='confirmed'&&receipt.exitCode===0&&(missingUsage||(emptyContent&&missingUsage))){
   effectiveState='unknown_frozen';
  }

  let ledgerState,usageSource,tokens=0,apiCents=receipt.apiCents??0,manual=!!receipt.manual;
  if(effectiveState==='confirmed'){
   tokens=receipt.tokens??receipt.usage?.total;
   if(!isSafeNonNegInt(tokens)||tokens<=0)
    return {ok:false,applied:false,duplicate:false,code:'INVALID_SAFE_INTEGER',callId};
   usageSource=receipt.usageSource??'official_receipt';
   if(!['official_receipt','verified_bill'].includes(usageSource))
    return {ok:false,applied:false,duplicate:false,code:'INVALID_USAGE_SOURCE',callId};
   ledgerState='confirmed';
  }else if(effectiveState==='manual_estimated'){
   tokens=receipt.tokens??receipt.usage?.total;
   if(!isSafeNonNegInt(tokens)||tokens<=0)
    return {ok:false,applied:false,duplicate:false,code:'INVALID_SAFE_INTEGER',callId};
   usageSource='manual_estimate';
   ledgerState='confirmed';
  }else if(effectiveState==='unknown_frozen'||effectiveState==='unknown'){
   ledgerState='unknown';
   usageSource='unknown';
   tokens=0;apiCents=0;
  }else{
   ledgerState='not_submitted';
   usageSource=null;
   tokens=0;apiCents=0;
  }

  const inputTokens=receipt.inputTokens??receipt.usage?.input;
  const outputTokens=receipt.outputTokens??receipt.usage?.output;
  const res=ledger.settleCall(callId,{
   state:ledgerState,tokens,apiCents,manual,
   ...(ledgerState==='confirmed'?{usageSource}:{}),
   ...(ledgerState==='confirmed'&&inputTokens!==undefined?{inputTokens}:{}),
   ...(ledgerState==='confirmed'&&outputTokens!==undefined?{outputTokens}:{})
  });
  const learned=res.ok&&!res.duplicate&&ledgerState==='confirmed'&&['official_receipt','verified_bill'].includes(usageSource);
  return {
   ...res,
   callId,
   state:effectiveState==='released'?'not_submitted':effectiveState,
   learned
  };
 }

 function recordQualityFeedback(callId,outcome={}){
  if(typeof callId!=='string'||!callId.trim()||adapters.isForbiddenKey(callId))
   throw codedError('无效调用编号','INVALID_CALL_ID');
  if(!outcome||typeof outcome!=='object'||Array.isArray(outcome))
   throw codedError('无效质量反馈','INVALID_QUALITY_OUTCOME');
  assertNoForbiddenKeys(outcome,adapters);
  const {passed,blockerCount=0}=outcome;
  if(typeof passed!=='boolean')throw codedError('passed 必须为布尔值','INVALID_QUALITY_OUTCOME');
  const failureType=outcome.failureType??(passed?'none':'quality_rejected');
  if(!FAILURE_TYPES.includes(failureType))throw codedError('无效失败类型','INVALID_FAILURE_TYPE');
  if(passed&&failureType!=='none')throw codedError('通过时 failureType 必须为 none','INVALID_QUALITY_OUTCOME');
  if(!passed&&failureType==='none')throw codedError('失败时必须提供 failureType','INVALID_QUALITY_OUTCOME');
  if(!isSafeNonNegInt(blockerCount))throw codedError('blockerCount 必须为安全非负整数','INVALID_SAFE_INTEGER');

  const reg=callRegistry.get(callId)??{};
  const runId=outcome.runId??reg.runId??'default';
  const role=outcome.role??reg.role??'general';
  if(!ROLES.includes(role))throw codedError('无效任务角色','INVALID_ROLE');
  const lk=lockKey(runId,role);
  if(reg.adapterId&&reg.model){
   const ak=abilityKey(reg.adapterId,reg.model,role);
   const prev=abilityStats.get(ak)??{passes:0,total:0};
   abilityStats.set(ak,{passes:prev.passes+(passed?1:0),total:prev.total+1});
  }

  let action='accept',escalate=false,adjustOutputCeiling=false,lockedEffort=null,nextMaxOutputTokens=null;
  if(!passed){
   if(failureType==='output_truncated'){
    const prevBump=ceilingBumps.get(lk)??1;
    const nextBump=Math.min(4,Math.round(prevBump*1.35*100)/100);
    ceilingBumps.set(lk,nextBump);
    const truncCount=(truncationCounts.get(lk)??0)+1;
    truncationCounts.set(lk,truncCount);
    const curEffort=outcome.reasoningEffort??reg.reasoningEffort??'low';
    const baseCeiling=outcome.maxOutputTokens??reg.maxOutputTokens??6000;
    nextMaxOutputTokens=Math.min(65536,Math.ceil(baseCeiling*1.35));
    // Never escalate reasoningEffort on truncation; widen ceiling first, and if
    // already near cap or repeatedly truncated, step down reasoningEffort by one notch.
    let cappedEffort=null;
    if(truncCount>=2||baseCeiling>=48000){
     const order=['off','low','medium','high','xhigh'];
     const idx=order.indexOf(curEffort);
     if(idx>0){
      cappedEffort=order[idx-1];
      effortCaps.set(lk,cappedEffort);
     }
    }
    adjustOutputCeiling=true;
    escalate=false;
    lockedEffort=cappedEffort;
    action=cappedEffort?'widen_ceiling_and_cap_effort':'widen_output_ceiling';
   }else{
    lockedEffort='high';
    roleLocks.set(lk,{reasoningEffort:lockedEffort,reason:'escalated_after_quality_failure'});
    escalate=true;
    action='escalate_and_lock';
   }
  }
  if(ledger&&typeof ledger.recordQualityFeedback==='function'&&
     typeof outcome.signalSource==='string'&&!Array.isArray(outcome.signalSource)){
   const targetModel=outcome.model??reg.model;
   const targetFamily=outcome.familyId??targetModel;
   if(targetFamily){
    const payload={
     id:callId,
     familyId:outcome.familyId,
     model:targetModel,
     pool:outcome.pool??reg.poolId,
     role,
     ...(outcome.roleGroup!==undefined?{roleGroup:outcome.roleGroup}:{}),
     difficulty:outcome.difficulty??reg.difficulty,
     effort:outcome.reasoningEffort??reg.reasoningEffort,
     passed,
     priorPassProb:Number.isFinite(outcome.priorPassProb)?outcome.priorPassProb:0.85,
     signalSource:outcome.signalSource,
     blockerCount
    };
    if(outcome.strictSignal===true)ledger.recordQualityFeedback(payload);
    else{
     try{ledger.recordQualityFeedback(payload)}catch{}
    }
   }
  }
  const entry={
   recorded:true,callId,runId,role,passed,failureType,blockerCount,
   action,escalate,adjustOutputCeiling,lockedEffort,nextMaxOutputTokens,at:clock()
  };
  feedbackLog.set(callId,entry);
  return entry;
 }

 return Object.freeze({
  advise,
  reserve,
  submit,
  settle,
  recordQualityFeedback,
  effectiveAbility,
  abilityStats:()=>Object.fromEntries(abilityStats),
  history:()=>structuredClone(decisionTrace),
  feedback:callId=>feedbackLog.get(callId)??null
 });
}

function loadModelProfile(filePath=process.env.ROUTELAB_MODEL_PROFILE||path.join(__dirname,'model-profiles.json')){
 if(!filePath||typeof filePath!=='string'||!fs.existsSync(filePath))return null;
 const parsed=JSON.parse(fs.readFileSync(filePath,'utf8'));
 assertNoForbiddenKeys(parsed,defaultAdapters);
 return parsed;
}

function loadModelRegistry(filePath){
 return require('./model-filter.cjs').loadModelRegistry(filePath);
}

module.exports={
 createRoutingKernel,loadModelProfile,loadModelRegistry,
 ROLES,DIFFICULTIES,CRITICALITIES,ADMISSION_DECISIONS,BUDGET_VIEW_MODES,
 FAILURE_TYPES,PARAM_DELIVERY_MODES,ESCALATION_OPTIONS,REASONING_EFFORTS,SETTLE_STATES,
 computeOutputCeiling,estimateBaseline,estimateCost5D,
 ROLE_OUTPUT_CONTRACTS,assembleIncrementalContext
};
