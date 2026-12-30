'use strict';
// Operator-owned quick plans only. A checkpoint is never an execution grant.
const fs=require('node:fs'),path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const {validPlanId,rootOf}=require('./approve.cjs');
const R=require('./router.js'),A=require('./adapters.cjs');
const {INPUT_LIMITS}=require('./reason-catalog.js');
const ledgerPool=id=>id==='ds'||A.get(id)?.quotaMode==='ledger';
const familyKey=(pool,family)=>pool+'::'+family;
const pending=s=>['pending','deferred','reconcile_pending'].includes(s.status);
const time=clock=>new Date(clock()).toISOString();
const EFFORT_OVERRIDE_VALUES=new Set(['off','low','medium','high','xhigh','max','ultra']);
const reasons={
 quota_pool_exhausted:'可在实验台调整池量、切换模型或等待额度恢复。',
 quota_subscription_exhausted:'请切换订阅池或等待窗口重置。',
 reconcile_pending:'请先核对本次用量。',
 dependency_blocked:'等待前序任务完成。',
 no_alternative_model:'上次尝试后无合规替代模型；请刷新额度或为该任务切换模型后开始下一轮。',
 timeout_retryable:'本轮执行超时，可调整超时上限或换用更快模型后重试。',
 skipped_same_model:'同一模型本轮已耗尽，请切换模型或等待额度恢复。',
 round_budget:'本轮调用或 Token 预算已用完，可在确认后开始下一轮或调整上限。',
 cancelled:'本轮已取消，可在需要时重新开始下一轮。',
 interrupted:'执行意外中断，请检查状态后重试。',
 artifact_changed:'原产物已变更，待重做（旧文件会保留为 .previous- 前缀）。'
};
const rejectLabels={
 below_min_pass:'预计通过率未达要求',
 pending_evaluation:'新模型待评估',
 insufficient_budget:'预算不足',
 insufficient_window_quota:'窗口额度不足',
 budget_group_frozen:'共享预算组已冻结',
 quota_exhausted:'额度已耗尽',
 no_eligible_v2_candidate:'没有符合要求的模型',
 no_monotonic_jump_candidate:'无满足跃迁门槛的升级候选',
 non_quality_failure_format:'格式错误（非质量失败）',
 non_quality_failure_truncated:'输出截断（非质量失败）',
 non_quality_failure_protocol:'协议错误（非质量失败）',
 missing_json_strict:'缺少严格 JSON 输出能力',
 missing_vision:'缺少视觉能力',
 context_window_exceeded:'上下文超限',
 output_window_exceeded:'输出超限',
 canary_low_risk_only:'试运行模型仅接受低风险任务',
 below_min_ability:'能力未达要求',
 privacy_stop:'仅限本地处理',
 blocked:'上次用量待核对',
 wallet_empty:'账户余额已耗尽',
 group_exhausted:'共享预算组已耗尽',
 unverified:'登录状态未确认',
 login_required:'需先登录',
 native_module_mismatch:'原生模块 ABI 不兼容',
 stale:'读数已过期'
};
const errorLabels={
 format_error:'格式/语法异常',
 invalid_output:'输出无效',
 truncation:'输出截断',
 quality_failure:'质量未达标',
 protocol_error:'协议异常',
 timeout:'执行超时',
 worker_failed:'执行失败',
 empty_output:'空输出',
 missing_usage:'缺少用量回执',
 quota_exhausted:'额度耗尽',
 provider_limit:'限流'
};
function buildPendingHint(s){
 if(s.frozenByTask){
  return '同预算组因任务 '+s.frozenByTask+' 用量待核对暂时冻结，先核对并结清即可恢复。';
 }
 const parts=[];
 if(s.reasonCode==='no_alternative_model'&&s.lastError){
  const errText=errorLabels[s.lastError.errorCategory||s.lastError.state]||s.lastError.state||'执行异常';
  const modelText=s.lastError.model||'当前模型';
  parts.push('上次尝试（'+modelText+'）因'+errText+'失败，重试时无合规替代模型；请刷新额度或重新选择模型后开始下一轮。');
 }else if(reasons[s.reasonCode]){
  parts.push(reasons[s.reasonCode]);
 }
 if(Array.isArray(s.rejections)&&s.rejections.length){
  const first=s.rejections[0];
  const label=rejectLabels[first.reason]||first.reason;
  parts.push('首要拒因：'+(first.modelId||first.poolId)+' · '+label);
 }else if(s.dispatchReason&&rejectLabels[s.dispatchReason]){
  parts.push('选路原因：'+rejectLabels[s.dispatchReason]);
 }
 return parts.length?parts.join(' '):null;
}
function updatePending(job){
 job.pendingNextRound=Object.entries(job.taskStates).filter(([,s])=>pending(s)).map(([n,s])=>({
  task:Number(n),reasonCode:s.reasonCode||'round_budget',pool:s.pool??null,model:s.model??null,
  hint:buildPendingHint(s),
  ...(s.lastError?{lastError:s.lastError}:{}),
  ...(s.dispatchReason?{dispatchReason:s.dispatchReason}:{}),
  ...(Array.isArray(s.rejections)&&s.rejections.length?{rejections:s.rejections.slice(0,8)}:{}),
  ...(s.frozenByTask?{frozenByTask:s.frozenByTask}:{}),
  ...(s.frozenByCallId?{frozenByCallId:s.frozenByCallId}:{})
 }));
}
function init(job,parts,p,clock){
 Object.assign(job,{round:1,maxRounds:p.maxRounds,roundState:'running',startedAt:time(clock),rounds:[],
  reconcile:[],pendingNextRound:[],taskStates:Object.fromEntries(parts.map((_,i)=>[i+1,{status:'pending',attempt:0}]))});
}
function reset(job,clock){
 for(const s of Object.values(job.taskStates)){
  if(!pending(s))continue;
  s.status='pending';delete s.reasonCode;
 }
 Object.assign(job,{state:'running',round:job.round+1,roundState:'running',startedAt:time(clock),
  pendingNextRound:[],tokens:0,estimatedCents:0,receipts:[],notices:[],decisions:[],rechargeReminder:false,
  initialScanMs:null,reconciliationRequired:false});
 for(const k of ['decision','exhausted','errorCode','nextRoundBlock','stage'])delete job[k];
}
function record(job,rec){
 const state={attempt:rec.attempt,status:'running',pool:rec.pool,model:rec.model,effort:rec.effort,
  familyId:rec.v2?.familyId,callId:rec.callId,usageStatus:rec.usageStatus,tokens:rec.usage?.total??null};
 if(rec.artifacts)state.artifacts=rec.artifacts;
 if(rec.state==='written')state.status='done';
 else if(job.taskStates[rec.task]?.replaceInvalid)state.replaceInvalid=true;
 job.taskStates[rec.task]=state;
 return state;
}
function defer(job,parts,n,reasonCode,extra={}){
 const s=job.taskStates[n];
 if(!s||!['running','pending'].includes(s.status))return;
 Object.assign(s,extra,{status:reasonCode==='reconcile_pending'?'reconcile_pending':'deferred',reasonCode});
 for(let j=0;j<parts.length;j++){
  if(parts[j].after?.includes(n))defer(job,parts,j+1,'dependency_blocked');
 }
 updatePending(job);
}
function fail(job,parts,n,reasonCode){
 const state=job.taskStates[n];
 if(!state||state.status==='failed'||state.status==='done')return;
 Object.assign(state,{status:'failed',reasonCode});
 for(const [i,part] of parts.entries())if(part.after?.includes(n))fail(job,parts,i+1,'dependency_failed');
 updatePending(job);
}
function summarize(job,clock){
 updatePending(job);
 const summary={round:job.round,startedAt:job.startedAt,endedAt:time(clock),calls:job.receipts.length,
  tokens:job.tokens,done:job.receipts.filter(r=>r.state==='written').map(r=>r.task),
  deferred:structuredClone(job.pendingNextRound)};
 if(job.rounds.at(-1)?.round===job.round)job.rounds.pop();
 job.rounds.push(summary);
 job.reconciliationRequired=Boolean(job.reconcile.length);
 if(job.reconciliationRequired){
  job.roundState='reconciliation_required';
  if(job.state!=='cancelled')job.state='reconciliation_required';
 }else if(job.pendingNextRound.length){
  job.roundState='round_done';
  if(job.state!=='cancelled')job.state='round_done';
 }else if(Object.values(job.taskStates).every(s=>s.status==='done')){
  job.state=job.roundState='completed';
 }else{
  job.roundState='stopped';
  if(job.state==='running')job.state='paused';
 }
}
function finish(job,parts,clock){
 if(job.decision?.grant)return;
 const rec=job.receipts.at(-1);
 if(rec&&job.taskStates[rec.task]?.status==='running'){
  const s=record(job,rec);
  if(rec.usageStatus==='unknown'&&rec.callId){
   if(!job.reconcile.some(x=>x.callId===rec.callId))
    job.reconcile.push({task:rec.task,callId:rec.callId,pool:rec.pool,tokens:rec.reservedTokens});
   defer(job,parts,rec.task,'reconcile_pending');
  }else if(['cancelled','interrupted'].includes(job.state))defer(job,parts,rec.task,job.state);
  else if(['budget_stop','shared_budget_stop'].includes(job.state))defer(job,parts,rec.task,'round_budget');
  else if(s.status!=='done')Object.assign(s,{status:'failed',reasonCode:job.state});
 }
 const reason=['cancelled','interrupted'].includes(job.state)?job.state:'round_budget';
 const resumable=['round_done','reconciliation_required','budget_stop','shared_budget_stop','cancelled','interrupted'].includes(job.state);
 for(const [n,s] of Object.entries(job.taskStates)){
  if(s.status!=='pending')continue;
  if(resumable)defer(job,parts,+n,reason);
  else Object.assign(s,{status:'failed',reasonCode:job.decision?.reason??job.state});
 }
 summarize(job,clock);
}
function checkDir(root,id){
 validPlanId(id);
 const dir=path.join(root,id);
 if(rootOf(root)!==root||rootOf(dir)!==dir)throw Error('计划目录已改变。');
 return dir;
}
function sanitizeDecisions(list){
 if(!Array.isArray(list))return [];
 return list.slice(-40).map(e=>{
  if(!e||typeof e!=='object')return null;
  if(e.action==='user_consent')return {at:e.at,action:'user_consent',accepted:e.accepted??null};
  if(e.action==='operator_limits_updated')return {at:e.at,action:'operator_limits_updated',before:e.before??null,after:e.after??null};
  if(e.action==='auto_continue')return {at:e.at,action:'auto_continue',round:Number.isSafeInteger(e.round)?e.round:null};
  const changes=Array.isArray(e.changes)?e.changes.slice(0,12).map(c=>({task:c.task,from:c.from,to:c.to,reason:c.reason})):[];
  return {at:e.at,assigned:e.assigned??null,changes};
 }).filter(Boolean);
}
function save(ctx,job,extra={}){
 if(!job.round)return;
 const {root,parts,clock,mode}=ctx,out=checkDir(root,job.planId);
 const tmp=path.join(out,'.job-state-'+randomUUID()+'.tmp');
 // Never persist approval challenges, worker payloads, diagnostics or session credentials.
 const receipts=job.receipts.map(({task,attempt,callId,pool,model,effort,state,usageStatus,reservedTokens,artifacts})=>
  ({task,attempt,callId,pool,model,effort,state,usageStatus,reservedTokens,artifacts}));
 const data={schemaVersion:1,mode,planId:job.planId,round:job.round,maxRounds:job.maxRounds,apiCentsSpent:ctx.cost,
  startedAt:job.startedAt,roundState:job.roundState,state:job.state,limits:job.limits,
  ...(extra.dismissed===true?{dismissed:true}:{}),
  ...(job.autoContinue?{autoContinue:true}:{}),
  tasks:parts.map(({preset,...task})=>task),recommended:ctx.recommended,substitutes:ctx.substitutes,
  taskStates:job.taskStates,rounds:job.rounds,reconcile:job.reconcile,receipts,
  decisions:sanitizeDecisions(job.decisions),
  pendingNextRound:job.pendingNextRound,updatedAt:time(clock)};
 fs.writeFileSync(tmp,JSON.stringify(data),{mode:0o600,flag:'wx',flush:true});
 try{fs.renameSync(tmp,path.join(out,'job-state.json'))}
 catch(e){fs.unlinkSync(tmp);throw e}
}
function dismiss(ctx,job){
 save(ctx,job,{dismissed:true});
}
function regular(file,max){
 const st=fs.lstatSync(file,{throwIfNoEntry:false});
 if(!st)return false;
 if(!st.isFile()||st.nlink!==1||st.size>max)throw Error('恢复文件类型或大小异常。');
 return true;
}
function readArtifacts(out,names,evidence){
 const many=names.length>1,dir=many?path.join(out,path.dirname(names[0])):out;
 if(!fs.lstatSync(dir,{throwIfNoEntry:false}))return null;
 if(rootOf(dir)!==dir)throw Error('产物目录已改变。');
 if(!Array.isArray(evidence)||evidence.length!==names.length)return null;
 const data={};
 for(const [i,name] of names.entries()){
  const file=path.join(out,name);
  if(!regular(file,2**20)||name!==evidence[i].file)return null;
  const body=fs.readFileSync(file);
  if(createHash('sha256').update(body).digest('hex')!==evidence[i].sha256)return null;
  data[path.basename(name)]=body.toString('utf8');
 }
 return many?JSON.stringify(data):data[names[0]];
}
// Move a previously published, now invalid result only when the replacement has passed validation.
function keepPrevious(out,target,names){
 const file=path.join(out,target);
 if(!fs.lstatSync(file,{throwIfNoEntry:false}))return;
 if(names.length>1){
  if(rootOf(file)!==file||fs.readdirSync(file).some(n=>!names.includes(target+'/'+n)))
   throw Error('原产物目录已变化，请人工检查。');
  for(const name of names)regular(path.join(out,name),2**20);
 }else regular(file,2**20);
 fs.renameSync(file,path.join(out,'.previous-'+randomUUID()+'-'+target));
}
function checkChoice(o){
 if(!o||typeof o!=='object'||Array.isArray(o))throw Error('无效替代模型。');
 const keys=Object.keys(o);
 if(keys.some(k=>k!=='poolId'&&k!=='modelId'&&k!=='effort')||typeof o.poolId!=='string'||
  !A.has(o.poolId)||!R.slug(o.modelId))throw Error('无效替代模型。');
 if(o.effort!==undefined&&o.effort!==null){
  if(typeof o.effort!=='string'||!EFFORT_OVERRIDE_VALUES.has(o.effort))throw Error('无效思维深度。');
  return {poolId:o.poolId,modelId:o.modelId,effort:o.effort};
 }
 return {poolId:o.poolId,modelId:o.modelId};
}
function choices(list=[]){
 if(!Array.isArray(list)||list.length>12)throw Error('替代模型列表无效。');
 return list.map(checkChoice);
}
function readState(root,id,mode){
 const out=checkDir(root,id),file=path.join(out,'job-state.json');
 if(!regular(file,2**20))return null;
 const data=JSON.parse(fs.readFileSync(file,'utf8'));
 if(data.mode!==mode||data.dismissed===true||data.roundState==='completed'||data.roundState==='stopped')return null;
 if(data.schemaVersion!==1||id!==data.planId||!Array.isArray(data.tasks)||!data.tasks.length||
    data.tasks.length>99||!Number.isInteger(data.maxRounds)||data.maxRounds<1||data.maxRounds>30||
    !Number.isInteger(data.round)||data.round<1||data.round>data.maxRounds||!Array.isArray(data.rounds)||
    !['round_done','running','reconciliation_required'].includes(data.roundState))throw Error('计划状态无效。');
 R.topology(data.tasks);
 for(const [i,p] of data.tasks.entries()){
  if(typeof p.text!=='string'||!p.text.trim()||p.text.length>INPUT_LIMITS.maxTaskChars||
   !Object.hasOwn(R.levels,p.level)||!Number.isInteger(p.role)||!Array.isArray(p.after)||
   !['any','local_only'].includes(p.privacy??'any')||!data.taskStates[i+1])throw Error('恢复任务无效。');
  const ir=p.constraintIR;
  if(ir&&(ir.irVersion!==1||ir.privacy!==(p.privacy??'any')||ir.role!==p.role||ir.declaredLevel!==p.level||
    JSON.stringify(ir.dependencies)!==JSON.stringify(p.after)))throw Error('任务约束与检查点不符。');
  if(p.userOverride)checkChoice(p.userOverride);
 }
 data.substitutes=choices(data.substitutes);
 return data;
}
// Reconcile every attempt against the journal, including the crash window between
// reserve() and checkpointing. Only exact manifest names may be read as dependencies.
function restore(data,ctx,ledger,manifest,limits){
 const {parts,out,clock}=ctx;
 const calls=ledger.planCalls(data.planId);
 if(calls.some(r=>['reserved','submitted'].includes(r.state)))throw Error('原执行器仍在运行，暂不能恢复。');
 const records=new Map(calls.map(r=>[r.id,r]));
 const job={planId:data.planId,state:data.state,limits,targets:ctx.targets,round:data.round,rounds:data.rounds,
  maxRounds:Math.min(limits.maxRounds,data.maxRounds),startedAt:data.startedAt,roundState:data.roundState,
  receipts:[],tokens:0,estimatedCents:0,executed:false,completed:[],decisions:sanitizeDecisions(data.decisions),notices:[],reconcile:[],taskStates:{}};
 const receipts=new Map((data.receipts??[]).map(r=>[r.callId,r]));
 for(const r of calls){
  const [,n,a]=r.id.split(':').map(Number);
  if(n>parts.length)throw Error('调用与任务数量不符。');
  const s=data.taskStates[n];
  if(r.state==='unknown')job.reconcile.push({callId:r.id,task:n,pool:r.pool,tokens:r.tokens,apiCents:r.apiCents});
  if(r.pool==='ds'&&r.state==='confirmed')ctx.cost+=r.apiCents;
  if(a>s.attempt)receipts.set(r.id,{callId:r.id,task:n,attempt:a,model:r.model,state:'interrupted'});
  const rec=receipts.get(r.id);
  if(!rec)continue;
  const paid=r.state==='confirmed';
  job.receipts.push({...rec,task:n,attempt:a,pool:r.pool,usageStatus:r.state,usageSource:r.usageSource,
   usage:paid?{total:r.tokens}:null,durationMs:null});
  if(paid){job.tokens+=r.tokens;job.estimatedCents+=r.apiCents}
 }
 if(Number.isSafeInteger(data.apiCentsSpent))ctx.cost=Math.max(ctx.cost,data.apiCentsSpent);
 const names=manifest(parts);
 for(const i of parts.keys()){
  const n=i+1,old=data.taskStates[n];
  const attempt=Math.max(0,...calls.filter(r=>r.id.startsWith(data.planId+':'+n+':')).map(r=>Number(r.id.split(':')[2])));
  if(!Number.isSafeInteger(old.attempt)||old.attempt<0||old.attempt>attempt)throw Error('调用记录与队列不匹配。');
  const call=records.get(data.planId+':'+n+':'+attempt);
  const s=job.taskStates[n]={...old,attempt};
  if(call)Object.assign(s,{pool:call.pool,callId:call.id,usageStatus:call.state,
   tokens:call.state==='confirmed'?call.tokens:null,model:call.model??s.model,familyId:call.familyId??s.familyId});
  if(job.reconcile.some(x=>x.task===n)){
   Object.assign(s,{status:'reconcile_pending',reasonCode:'reconcile_pending'});continue;
  }
  if((old.status==='done'||old.status==='running'&&old.artifacts)&&call?.state==='confirmed'&&old.callId===call.id){
   const body=readArtifacts(out,names[i],old.artifacts);
   if(body!==null){
    ctx.done.set(i,body);s.status='done';job.completed.push(n);
    const rec=job.receipts.find(r=>r.callId===call.id);
    if(rec)rec.state='written';
    continue;
   }
   Object.assign(s,{status:'pending',reasonCode:'artifact_changed',replaceInvalid:true});
  }else if(old.status==='done')throw Error('产物缺少已确认的回执。');
  else if(old.status==='reconcile_pending')Object.assign(s,{status:'pending',reasonCode:'reconciled'});
  else if(old.status==='running'||old.status==='pending'&&data.roundState==='running'||attempt>old.attempt)
   Object.assign(s,{status:'deferred',reasonCode:'interrupted'});
  else if(!['pending','deferred','failed'].includes(old.status))throw Error('任务状态无效。');
 }
 job.executed=job.completed.length>0;
 const endedAt=job.rounds.at(-1)?.round===job.round?job.rounds.at(-1).endedAt:null;
 summarize(job,clock);
 if(endedAt)job.rounds.at(-1).endedAt=endedAt;
 return job;
}
function reconcile(ctx,job,ledger,{callId,state,tokens,apiCents}){
 const row=job.reconcile.find(r=>r.callId===callId);
 if(!row||job.roundState!=='reconciliation_required'||!['confirmed','not_submitted'].includes(state))
  throw Error('本计划没有这笔待核对用量。');
 const paid=state==='confirmed';
 if(paid?(!Number.isSafeInteger(tokens)||tokens<=0||tokens>1e12):(tokens??0)!==0)throw Error('请填写已核对的正整数 Token 数。');
 if(paid&&row.pool==='ds'?(!Number.isSafeInteger(apiCents)||apiCents<0||apiCents>1e12):(apiCents??0)!==0)
  throw Error('请核对这笔 API 费用并填写实际金额（分）。');
 if(!ledger.planCalls(job.planId).some(r=>r.id===callId&&r.state==='unknown'))throw Error('用量已变化，请刷新。');
 ledger.settle(callId,state,tokens??0,apiCents??0,true);
 const rec=job.receipts.find(r=>r.callId===callId);
 if(rec)Object.assign(rec,{usageStatus:state,usage:paid?{total:tokens}:null,usageSource:paid?'manual_estimate':null});
 if(paid){job.tokens+=tokens;job.estimatedCents+=apiCents??0;ctx.cost+=apiCents??0}
 const s=job.taskStates[row.task];
 Object.assign(s,{status:'pending',reasonCode:'reconciled',usageStatus:state,tokens:tokens??0});
 job.reconcile=job.reconcile.filter(r=>r.callId!==callId);
 job.reconciliationRequired=job.reconcile.length>0;
 job.state=job.roundState=job.reconciliationRequired?'reconciliation_required':'round_done';
 job.rounds.at(-1).tokens=job.tokens;
 updatePending(job);
 job.notices=job.reconciliationRequired?['尚有用量待核对。']:['用量已核对，未完成任务可在下一轮重试。'];
 save(ctx,job);
}
module.exports={ledgerPool,familyKey,init,reset,record,defer,fail,finish,save,dismiss,readState,restore,keepPrevious,reconcile,choices,checkChoice,rejectLabels,errorLabels};
