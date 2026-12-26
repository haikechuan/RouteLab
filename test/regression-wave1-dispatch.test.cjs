'use strict';
// All scans, worker receipts and mutable registries in this suite are local doubles.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const Q=require('../quality.cjs');

function grade(finding){
 const state={state:'awaiting_verdict',phase:'plan_review',plans:['plan'],draftHash:'draft',
  artifacts:[1,2].map(slot=>({slot,sha256:String(slot),planId:'plan'}))};
 return Q.evaluate(state,key=>{
  if(key==='draft')return JSON.stringify({plan:'write transaction',repository:'fixture',packages:[]});
  const report=Q.reviewSpec(state,Number(key));
  for(const k in report.checks)report.checks[k]='checked fixture '+k;
  if(key==='2')report.findings.push(finding);
  return JSON.stringify(report);
 });
}
test('#03 unsafe_write cannot be downgraded by evidence wording or severity',()=>{
 for(const severity of ['suggestion','required']){
  const report=grade({rule:'unsafe_write',severity,location:'L2',candidate:'rename temp file',covers:'partial write'});
  assert.equal(report.verdict,'reject');
  assert.equal(report.severityCounts.blocker,1);
  assert.equal(report.cards.length,1);
 }
});
test('#03 phase mismatch is separate from actual red cards',()=>{
 const item={rule:'defect',location:'design',candidate:'补交实际单文件',covers:'缺实际源码'};
 const report=grade(item);
 assert.equal(report.verdict,'pass');
 assert.equal(report.outOfPhaseFiltered,1);
 assert.equal(report.cards.length,0);
 assert.equal(grade({...item,rule:'unsafe_write',severity:'suggestion'}).verdict,'reject');
});

const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {randomUUID}=require('node:crypto');
const {openLedger}=require('../ledger.cjs');
const {createRoutingKernel}=require('../routing-kernel.cjs');
const MF=require('../model-filter.cjs');
const R=require('../router.js');
const E=require('../execution.cjs');
const model='gpt-6.2-sol';
const gemini='gemini-4-carbon-high';
const callId=()=>randomUUID()+':1:1';
function fixture(t){
 const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-w1-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
 const options={dir:path.join(dir,'ledger'),env:{ROUTELAB_POOL_CALLS:'20',ROUTELAB_POOL_TOKENS:'500000'}};
 return {dir,ledger:openLedger(options),reopen:()=>openLedger(options)};
}
const windows=(remaining=97)=>[300,10080].map(minutes=>({minutes,remaining,reset:null}));
function scan(codex=[model],agy=[]){
 const sub=models=>({state:models.length?'ok':'missing',models,windows:models.length?windows():[]});
 return {at:new Date().toISOString(),codex:sub(codex),
  agy:{...sub(agy),capabilities:{model:true,structured:true,effort:true}},ds:{state:'noKey',models:[]}};
}
const live=(telemetry=scan(),opts={})=>({mode:'live',routingSnapshot:MF.buildRoutingSnapshot({telemetry,...opts})});
const review={runId:'round-A',role:'review',difficulty:'medium',reasoningEffort:'low'};
const receipt={state:'confirmed',usage:{input:71,output:29,total:100}};
test('#08 L1 four hooks bind workflow spend, 5D memory and run-specific escalation',t=>{
 const {ledger,reopen}=fixture(t),kernel=createRoutingKernel({ledger});
 const scope={workflowId:randomUUID(),workflowLimits:{calls:6,tokens:150000}};
 const ctx={...live(),...scope,candidates:[{poolId:'codex',model}]};
 const plan=kernel.advise(review,ctx),id=callId();
 assert.equal(plan.decision,'ALLOW');
 assert.equal(kernel.reserve(id,plan).ok,true);
 kernel.submit(id);
 assert.equal(kernel.settle(id,receipt).learned,true);
 const view=reopen().view(scope);
 assert.deepEqual(view.workflow.spent,{calls:1,tokens:100});
 const stat=view.memory5d[['codex',model,'review','medium',plan.selection.reasoningEffort].join('|')];
 assert.equal(stat.samples,1);
 assert.equal(stat.ewmaInput,71);
 assert.equal(stat.ewmaOutput,29);
 for(const [k,v] of Object.entries({...scope,runId:review.runId,role:review.role,difficulty:review.difficulty,model,budgetVersion:0}))
  assert.deepEqual(plan[k],v,k);
 kernel.recordQualityFeedback(id,{passed:false});
 assert.equal(kernel.advise(review,ctx).routingPolicy.escalated,true);
 assert.equal(kernel.advise({...review,runId:'default'},ctx).routingPolicy.escalated,false);
});
test('#08 reserve refuses a HOLD without changing the journal',t=>{
 const {ledger}=fixture(t),kernel=createRoutingKernel({ledger});
 const plan=kernel.advise(review,{...live(),workflowBudget:{calls:0,tokens:50000}});
 assert.equal(plan.decision,'HOLD_AND_ESCALATE');
 assert.throws(()=>kernel.reserve(callId(),plan),{code:'HOLD_AND_ESCALATE'});
 assert.equal(ledger.view().revision,0);
});
test('#08 submit cannot substitute the model after the reservation',t=>{
 const {ledger}=fixture(t),kernel=createRoutingKernel({ledger});
 const plan=kernel.advise(review,{...live(),candidates:[{poolId:'codex',model}]}),id=callId();
 assert.equal(kernel.reserve(id,plan).ok,true);
 assert.throws(()=>kernel.submit(id,{model:gemini}),{code:'ROUTE_MISMATCH'});
 assert.equal(ledger.view().revision,1);
});
