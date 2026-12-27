'use strict';
const fs=require('node:fs');
const {executable}=require('./probes.cjs');
const R=require('./router.js');

function discover(dirs){
 return Object.keys(R.catalog).filter(k=>executable(R.catalog[k].cli,dirs));
}
const validate=R.validateProfile;
function resources({profile,demo=false,found,telemetry,strict}={}){
 if(process.env.ROUTELAB_MODEL_PROFILE){
  const K=require('./routing-kernel.cjs');
  const resolved=require('node:path').resolve(process.env.ROUTELAB_MODEL_PROFILE);
  if(K.getModelProfileStatus().source!==resolved)K.applyConfiguredModelProfile(resolved,{explicit:true});
 }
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
function roleId(s,part){return (s.roleIds||R.defaultRoles)[part.role]}
function checkRoles(s,parts){
 for(const part of parts){
  const id=roleId(s,part);
  if(!id||part.roleKey!==undefined&&part.roleKey!==id)throw Error('角色已删除或顺序已改变，请重新创建计划。');
 }
}
function advise({parts,question=''},opts,loaded=resources(opts)){
 const {s,source}=loaded;
 checkRoles(s,parts);
 s.parts=parts;
 const prepared=opts?.runner?.prepare(s,{profileCents:loaded.profileCents});
 const p=R.plan(s);
 if(!opts?.runner&&!opts?.demo&&!opts?.isReplan&&opts?.recordPlanStats!==false&&!process.env.ROUTELAB_IN_WORKER){
  try{
   const optInPath=require('node:path').join(require('./ledger.cjs').home(),'feedback-optin-counters.json');
   if(fs.existsSync(optInPath)){
    require('./feedback-export.cjs').recordPlanOnlyStats({
     items:p.rows.map(t=>({poolId:t.id,roleId:roleId(s,t),levelKey:t.level})),
     paused:p.paused,review:p.review
    },{filePath:optInPath});
   }
  }catch{} // Optional local counters must never interrupt planning.
 }
 const evalOut=opts?.runner?.evaluate?opts.runner.evaluate(s,p,prepared,opts.planId):null;
 const bandFor=t=>t.estimateBand??(t.id==='stop'&&evalOut?.decision?.task===t.index+1?evalOut.decision.estimateBand:null);
 const board=opts?.preview?.({...s,question},source,opts.planId);
 const nextStep=!opts?.runner?'stop':question?'clarify':evalOut?.hardExhausted?'exhausted':
  evalOut?.decision?'ask_user_confirmation':p.paused===p.rows.length?'refresh_or_stop':'await_confirmation';
 const instruction=opts?.runner
  ?(evalOut?.hardExhausted?evalOut.hardExhausted.message+' 请通知使用者充值或更换可用池，禁止绕过 RouteLab 执行。':
    evalOut?.decision?evalOut.decision.prompt+' 等待使用者明确答复并在本机确认后执行，禁止自行代替确认。':
    '仅通过 routelab_execute 派单。等待独立批准。不可用、出错或取消时停止，不得改用命令或 API 直调。')
  :'当前仅规划。请停止并提示接入受控入口。禁止用终端、外部 Agent 或 API 代为派单。';
 return {
  ...(board?{board}:{}),
  ...(s.telemetry?{observedAt:s.telemetry.at,resources:s.resourceNotes}:{}),
  execution:{mode:opts?.runner?'controlled':'plan_only',directAgentCalls:false,next:nextStep,instruction},
  ...(evalOut?.decision?{decision:evalOut.decision}:{}),
  ...(evalOut?.hardExhausted?{exhausted:evalOut.hardExhausted}:{}),
  ...(evalOut?.notices?.length?{notices:evalOut.notices}:{}),
  ...(evalOut?.rechargeReminder?{rechargeReminder:true}:{}),
  source,simulation:true,executed:false,project:R.levels[p.project],question,
  candidates:R.all(s).filter(k=>s.pools[k].enabled).map(k=>R.name(s,k)),
  items:p.rows.map(t=>({task:t.index+1,roleId:roleId(s,t),role:R.roleNames(s)[t.role],routing:(s.telemetry&&t.id!=='stop'?require('./execution.cjs').recommendRouteV2(s,t.id,t,s.telemetry,{mode:s.mode,taskMeta:{text:parts[t.index]?.text||'',role:roleId(s,t)}}):R.recommend(s,t,{automatic:!!opts?.runner})),level:R.levels[t.level],
   after:parts[t.index].after||[],initial:R.name(s,t.position),assigned:R.name(s,t.id),
   tokens:bandFor(t)?.expected??t.n,...(opts?.runner?{reservedTokens:t.reservedTokens,...(bandFor(t)?{estimateBand:bandFor(t)}:{})}:{}),estimated:true,reason:t.reason,review:t.review})),
  ...(opts?.runner?{admission:{...s.executionBudget,shared:prepared.shared,
   nextTask:(p.rows.find(t=>t.id!=='stop'&&!parts[t.index].after?.length)?.index??-1)+1||null,
   reservedApiCents:p.rows.reduce((n,t)=>n+(t.id==='ds'?p.quotes[t.index].ds.hold:0),0)}}:{}),
  paused:p.paused,review:p.review,apiCents:p.cash,unit:'CNY fen'
 };
}
// Internal, read-only preview. Scopes are supplied by the operator, never MCP arguments.
function previewWorkflow(ledger,{workflowId,workflowLimits},nodes,resets,opts){
 const WF=require('./workflow.cjs');
 const shared=ledger.view({workflowId,workflowLimits,resets});
 const projection=WF.estimate(nodes,shared);
 const {workflow,global}=shared;
 const fits=({calls,expected})=>!workflow.unknown&&calls<=Math.min(workflow.remaining.calls,global.remaining.calls??Infinity)&&
  expected<=Math.min(workflow.remaining.tokens,global.remaining.tokens??Infinity);
 const budgetLookahead=WF.lookaheadWorkflowBudget(
  {phase:opts?.phase??'proposals',level:opts?.level??'normal',allowPartialPhases:Boolean(opts?.partialPhaseOnly)},
  shared,
  {allowPartialPhases:Boolean(opts?.partialPhaseOnly)}
 );
 const out={workflow,global,...projection,firstFits:fits(projection.first),fullFits:fits(projection.full),
  budgetLookahead,minFirstPassCalls:budgetLookahead.minCalls,tokenRange:budgetLookahead.tokens,
  shortfall:budgetLookahead.shortfall,options:budgetLookahead.options,lookahead:budgetLookahead,executed:false};
 if(opts?.budgetView){
  const kernel=createKernel({ledger});
  out.lookahead=kernel.advise(
   opts.taskProfile??{role:'review',difficulty:'medium',criticality:'normal'},
   {workflowId,workflowLimits,resets,budgetView:opts.budgetView}
  );
 }
 return out;
}
// Host-facing data deliberately excludes the operator challenge and risk
// grants. Only a local authenticated inspection can obtain those.
function workflowView(s,workflow,{busy,stopping,preview,result}){
 const stage=s.state;
 const waiting=stage==='ready'&&preview?.batchId;
 const blocked=stage==='ready'&&(preview&&!waiting?preview.state:
  result&&['interrupted','reconciliation_required','replan_required','expired','paused','budget_stop','privacy_stop'].includes(result.state)?result.state:null);
 const state=busy?(stopping?'stopping':stage==='running'?'running':'checking'):waiting?preview.state:blocked||stage;
 const operator=['awaiting_approval','awaiting_verification','awaiting_handoff'].includes(state)||!!waiting;
 const next=busy?'status':operator?'wait_for_operator':({
  expired:'preview',replan_required:'preview',ready:'preview',awaiting_draft:'draft',awaiting_evidence:'evidence',awaiting_sources:'sources',
  completed:'host_handoff'
 })[state]??'stop';
 return {workflowId:s.workflowId,revision:s.revision,phase:s.phase,state,next,version:s.version,
  round:require('./workflow.cjs').roundOf(s),workflow,level:s.level,privacy:s.privacy,zeroDependencies:s.zeroDependencies,
  artifacts:s.artifacts.map(({phase,round,slot,pool,sha256})=>({phase,round,slot,pool,sha256})),reviews:s.reviews,
  ...(preview?{preview:{state:preview.state,reason:preview.reason,planId:preview.planId,
   ...(preview.decision?{decision:preview.decision}:{}),
   ...(preview.lookahead?{lookahead:preview.lookahead}:{}),
   ...(preview.shortfall?{shortfall:preview.shortfall}:{}),
   ...(preview.options?.length?{options:preview.options}:{}),
   ...(preview.collaborationType?{collaborationType:preview.collaborationType}:{}),
   ...(preview.routingReason?{routingReason:preview.routingReason}:{}),
   ...(preview.schedulingRationale?{schedulingRationale:preview.schedulingRationale}:{}),
   ...(preview.incrementalContext?{incrementalContext:preview.incrementalContext}:{}),
   ...(preview.timeoutSeconds&&preview.timeoutSeconds<180?{timeoutHint:'长任务建议超时 ≥ 300 秒'}:{}),
   assignments:preview.assignments,prompts:preview.decisions?.map(d=>d.prompt),timeoutSeconds:preview.timeoutSeconds}}:{}),
  ...(result?{last:{state:result.state,planId:result.planId,receipts:result.receipts,tokens:result.tokens,
   unaccountedCalls:result.unaccountedCalls}}:{})};
}
function createKernel(opts){return require('./routing-kernel.cjs').createRoutingKernel(opts)}
function adviseTask(kernel,taskProfile,budgetContext){return kernel.advise(taskProfile,budgetContext)}
module.exports={workflowView,discover,resources,validate,advise,checkRoles,previewWorkflow,createKernel,adviseTask};
