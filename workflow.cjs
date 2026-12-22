'use strict';
// No worker or host permissions in the reducer. The operator owns the ID,
// ceiling and phase changes. All calls to this reducer are local, not RPCs.
const {validPlanId}=require('./approve.cjs');
const {checkWorkflow,taskBand}=require('./ledger.cjs');
const A=require('./adapters.cjs');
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
  fields(e,'type','workflowId','workflowLimits','requestHash');
  requireState(e.type==='create'&&digest(e.requestHash));
  checkWorkflow(e);
  return {workflowId:e.workflowId,workflowLimits:{...e.workflowLimits},requestHash:e.requestHash,revision:1,phase:'proposals',state:'ready',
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
    s.phase='acceptance';s.state='ready';
   }else s.state='awaiting_verdict';
   break;
  }
  case 'draft':
   fields(e,'type','sha256','file');
   requireState(at('awaiting_draft')&&digest(e.sha256)&&e.file===e.sha256+'.txt'&&s.reviewRound<MAX_ROUNDS);
   s.planHash=e.sha256;s.version++;s.reviewRound++;
   s.artifacts.push({phase:'draft',round:s.reviewRound,sha256:e.sha256,file:e.file});
   s.phase='plan_review';s.state='ready';
   break;
  case 'verdict': {
   fields(e,'type','planId','verdict','reportHash');
   requireState(at('awaiting_verdict')&&e.planId===s.plans.at(-1)&&['pass','reject','pending'].includes(e.verdict)&&digest(e.reportHash));
   s.reviews.push({phase:s.phase,round:roundOf(s),planId:e.planId,verdict:e.verdict,reportHash:e.reportHash});
   if(e.verdict==='pending'){s.state='paused';break}
   const design=s.phase==='plan_review';
   if(e.verdict==='pass')s.state=design?'awaiting_approval':'awaiting_handoff';
   else if(roundOf(s)>=MAX_ROUNDS)s.state='round_limit';
   else if(design)s.state='awaiting_draft';
   else{s.phase='implementation';s.executionRound++;s.state='ready'}
   break;
  }
  case 'approve':
   fields(e,'type','version','planHash');
   requireState(at('awaiting_approval')&&e.version===s.version&&e.planHash===s.planHash);
   s.approvedHash=s.planHash;s.phase='implementation';s.executionRound=1;s.state='ready';
   break;
  case 'handoff':
   fields(e,'type','evidenceHash');
   requireState(at('awaiting_handoff')&&digest(e.evidenceHash));
   s.evidenceHash=e.evidenceHash;s.state='completed';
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
 for(const {phase,pool,level,estimate,dependencyTokens=0} of nodes){
  requireState(phases.includes(phase)&&A.has(pool)&&!A.get(pool).legacy&&['easy','normal','hard'].includes(level)&&
   Number.isSafeInteger(estimate)&&estimate>0&&Number.isSafeInteger(dependencyTokens)&&dependencyTokens>=0);
  const band=taskBand(shared.memory,pool,level,estimate,shared.floors[pool]?.[estimate]??0,dependencyTokens);
  const stage=stages[phase]??={low:0,expected:0,high:0,calls:0};
  for(const k of Object.keys(first)){
   const n=k==='calls'?1:band[k];
   first[k]+=n;stage[k]+=n;full[k]+=n*(phase==='proposals'?1:MAX_ROUNDS);
  }
 }
 return {stages,first,full};
}
module.exports={transition,estimate,roundOf,MAX_ROUNDS};
