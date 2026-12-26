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

test('#05 live L1 has no synthetic candidate, even with a caller-provided list',()=>{
 const kernel=createRoutingKernel();
 for(const ctx of [
  {mode:'live'},live(scan([])),{...live(scan([])),candidates:[{poolId:'codex',model}]},
  {...live(),candidates:[{poolId:'agy',model}]},
  {...live(),candidates:[{poolId:'codex',model:'unknown'}]},
  {...live(),candidates:[{poolId:'codex',model,adapterId:'agy'}]},
  {mode:'offline_sim',candidates:[{poolId:'codex'}]}
 ]){
  const plan=kernel.advise(review,ctx);
  assert.equal(plan.decision,'HOLD_AND_ESCALATE');
  assert.equal(plan.selection,null);
  assert.ok(plan.reason);
 }
 const simulated=kernel.advise(review,{mode:'offline_sim',candidates:[{poolId:'codex',model:'fixture'}]});
 assert.equal(simulated.selection.model,'fixture');
 assert.equal(simulated.mode,'offline_sim');
});
test('#05 live intersection binds the embedded effort and rejects forged snapshot membership',()=>{
 const ctx=live(scan([],[gemini])),kernel=createRoutingKernel();
 const plan=kernel.advise(review,ctx);
 assert.deepEqual(plan.assignment,{poolId:'agy',adapterId:'agy',modelId:gemini,effort:'high'});
 ctx.routingSnapshot.pools.agy.activeFamilies[0].familyId='unregistered';
 assert.equal(kernel.advise(review,ctx).decision,'HOLD_AND_ESCALATE');
});
test('#10 context and vision must coexist on the same candidate',()=>{
 const ctx=live(scan(['gpt-6.1-terra'],[gemini]));
 const task={level:'normal',contextTokens:600000,attachments:['screenshot.png'],allow1MContext:true};
 assert.equal(R.solveWaveV2([task],ctx.routingSnapshot).assignments[0],null);
 assert.equal(createRoutingKernel().advise({...review,meta:task},ctx).decision,'HOLD_AND_ESCALATE');
 const dsh={state:'ok',models:['deepseek-flash'],cliReady:true,loginState:'operator_confirmed',capabilities:{structured:true}};
 const eligible=live({...scan(['gpt-6.1-terra'],[gemini]),dsh});
 assert.equal(R.solveWaveV2([task],eligible.routingSnapshot).assignments[0].modelId,'deepseek-flash');
});
test('#10 AV, privacy, schema, context and vision are hard filters even at high prior',()=>{
 const ctx=live(),kernel=createRoutingKernel();
 for(const requirements of [{requiredSpecialties:['multimodal_av']},{privacy:'local_only'},
  {requiredSpecialties:['json_strict']},{contextTokens:600000,allow1MContext:true},{attachments:['test.png']}]){
  const task={...review,...requirements};
  assert.equal(R.solveWaveV2([task],ctx.routingSnapshot).assignments[0],null,JSON.stringify(requirements));
  assert.equal(kernel.advise(task,ctx).decision,'HOLD_AND_ESCALATE');
 }
});
test('#11 four failed reviews calibrate 90 to 50, survive reopen and fail an 80 gate',t=>{
 const {ledger,reopen}=fixture(t);
 const kernel=createRoutingKernel({ledger}),candidates=[{poolId:'codex',model,ability:90}];
 const ctx={...live(),candidates};
 for(let i=0;i<4;i++){
  const plan=kernel.advise({...review,runId:'sample-'+i},ctx),id=callId();
  assert.equal(kernel.reserve(id,plan).ok,true);
  kernel.submit(id);
  assert.equal(kernel.settle(id,receipt).learned,true);
  kernel.recordQualityFeedback(id,{passed:false});
 }
 for(const k of [kernel,createRoutingKernel({ledger:reopen()})]){
  assert.equal(k.effectiveAbility('codex',model,'review',90),50);
  assert.equal(k.advise({...review,minAbility:80},ctx).decision,'HOLD_AND_ESCALATE');
  const both=live(scan([model],[gemini]));
  const best=k.advise(review,{...both,candidates:[...candidates,{poolId:'agy',model:gemini,ability:85}]});
  assert.equal(best.selection.model,gemini);
 }
});

const {consume}=require('../ledger.cjs');
const {approve,approveContinue}=require('../approve.cjs');
const success={content:'const ok = 1;',usage:receipt.usage};
async function runTask(t,{read=()=>scan(),level='normal',role=1,part={},answer=()=>success,profile,ledger:existing}={}){
 const {dir,ledger}=fixture(t),seen=[],id=randomUUID();
 const runner=E.executor({dir,ledger:existing??ledger,profile,scan:async()=>read(seen.length),work:async args=>{
  assert.equal(consume(args.grant,args),true);
  args.onSubmission(true);
  seen.push({pool:args.id,model:args.model,effort:args.effort,summary:args.task.failureSummary});
  return answer(seen.length);
 }});
 approve(dir,id);
 runner.begin(id,{parts:[{text:'implement a list',format:'js',role,level,after:[],...part}]});
 await runner.wait();
 return {job:runner.status(id),seen,ledger:existing??ledger,async resume(){
  approveContinue(dir,id,runner.status(id).decision.grant);
  runner.begin(id);
  await runner.wait();
  return runner.status(id);
 }};
}
test('#13 AGY Partner at 15% pauses at the 20% guard until an exact grant',async t=>{
 const old=process.env.ROUTELAB_AGY_PARTNER;
 process.env.ROUTELAB_AGY_PARTNER='1';
 t.after(()=>{if(old===undefined)delete process.env.ROUTELAB_AGY_PARTNER;else process.env.ROUTELAB_AGY_PARTNER=old});
 const read=()=>{
  const frame=scan([],['claude-sonnet-5-5-medium']);
  Object.assign(frame.agy,{selectedGroup:'Gemini',groups:['Gemini','Partner'],
   groupWindows:windows(15).map(w=>({...w,group:'Partner'}))});
  return frame;
 };
 const {job,seen,resume}=await runTask(t,{read,level:'easy'});
 assert.equal(job.state,'confirmation_required');
 assert.equal(job.decision.pool,'agyPartner');
 assert.equal(job.decision.kind,'near_redline');
 assert.equal(job.decision.redlinePct,20);
 assert.equal(seen.length,0);
 assert.equal((await resume()).state,'completed');
 assert.equal(seen.length,1);
 assert.equal(seen[0].pool,'agyPartner');
});
