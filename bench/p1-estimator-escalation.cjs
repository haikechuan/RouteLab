'use strict';
// Task 1.3 regression tests: 5D clean-sample EWMA storage/estimation, runD online MAPE,
// 3 deterministic quality-preserving escalation rules, and alias pool effort resolution.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {openLedger}=require('../ledger.cjs');
const {createRoutingKernel,estimateCost5D}=require('../routing-kernel.cjs');
const R=require('../router.js');
const key=()=>randomUUID()+':1:1';

function testSmallSampleSmoothnessAndEffort(){
 // Cold start (0 samples) -> fallbackLevel 4, zero NaN.
 const coldLow=estimateCost5D({memory5d:{},adapterId:'dsh',model:'deepseek-flash',role:'review',difficulty:'medium',reasoningEffort:'low'});
 const coldHigh=estimateCost5D({memory5d:{},adapterId:'dsh',model:'deepseek-flash',role:'review',difficulty:'medium',reasoningEffort:'high'});
 assert.equal(coldLow.fallbackLevel,4);
 assert.equal(coldLow.samples,0);
 assert(Number.isFinite(coldLow.tokens)&&coldLow.tokens>0);
 assert(coldHigh.outputTokens>coldLow.outputTokens,'high effort must predict higher output than low effort');

 // 4-level smooth fallback: exact 5D (L1) > 4D (L2) > 3D (L3) > prior (L4).
 const l1=estimateCost5D({
  memory5d:{'dsh|deepseek-flash|review|medium|low':{samples:3,ewmaInput:3200,ewmaOutput:8000,ewmaTotal:11200}},
  adapterId:'dsh',model:'deepseek-flash',role:'review',difficulty:'medium',reasoningEffort:'low'
 });
 assert.equal(l1.fallbackLevel,1);
 assert.equal(l1.weight,0.5);

 const l2=estimateCost5D({
  memory5d:{'dsh|*|review|medium|low':{samples:5,ewmaInput:3300,ewmaOutput:8500,ewmaTotal:11800}},
  adapterId:'dsh',model:'other-model',role:'review',difficulty:'medium',reasoningEffort:'low'
 });
 assert.equal(l2.fallbackLevel,2);
 assert.equal(l2.weight,0.5);

 const l3=estimateCost5D({
  memory5d:{'dsh|*|review|*|low':{samples:7,ewmaInput:3400,ewmaOutput:9000,ewmaTotal:12400}},
  adapterId:'dsh',model:'other-model',role:'review',difficulty:'high',reasoningEffort:'low'
 });
 assert.equal(l3.fallbackLevel,3);
 assert.equal(l3.weight,0.35);

 // Smooth monotonic blend across sample counts 1, 2, 3, 5, 10 (no jitter or division by zero).
 let prevOut=coldLow.outputTokens;
 for(const n of [1,2,3,5,10]){
  const e=estimateCost5D({
   memory5d:{'dsh|deepseek-flash|review|medium|low':{samples:n,ewmaInput:3200,ewmaOutput:20000,ewmaTotal:23200}},
   adapterId:'dsh',model:'deepseek-flash',role:'review',difficulty:'medium',reasoningEffort:'low'
  });
  assert(e.outputTokens>=prevOut);
  prevOut=e.outputTokens;
 }
}

function test5DCleanSamplePurityAndRunDMAPE(root){
 const dir=path.join(root,'rund-mape');
 const ledger=openLedger({dir,env:{ROUTELAB_POOL_CALLS:'20',ROUTELAB_POOL_TOKENS:'500000'}});
 const kernel=createRoutingKernel({ledger});

 // Exact 6 confirmed runD calls (from runD/logs/transport-*-settled.json).
 const runD=[
  {pool:'dsh',adapterId:'dsh',role:'proposal',effort:'low',baselineEst:18258,input:2562,output:18631,total:21193},
  {pool:'dsh',adapterId:'dsh',role:'proposal',effort:'low',baselineEst:18258,input:2560,output:38898,total:41458},
  {pool:'dsh',adapterId:'dsh',role:'review',effort:'low',baselineEst:15115,input:3232,output:4562,total:7794},
  {pool:'dsh',adapterId:'dsh',role:'review',effort:'low',baselineEst:15112,input:3231,output:12937,total:16168},
  {pool:'dsh',adapterId:'dsh',role:'review',effort:'low',baselineEst:16168,input:4098,output:19278,total:23376},
  {pool:'dsh',adapterId:'dsh',role:'review',effort:'low',baselineEst:16079,input:4099,output:8281,total:12380}
 ];

 let baseApeSum=0,newApeSum=0,floor=1000;
 for(const step of runD){
  const plan=kernel.advise(
   {role:step.role,difficulty:'medium',criticality:'normal',reasoningEffort:step.effort,preferredPool:step.pool,runId:'mape-run'},
   {candidates:[{poolId:step.pool,adapterId:step.adapterId,budgetGroupId:'grp',model:'deepseek-flash',ability:87,startupTokens:2400}],
    workflowBudget:{calls:20,tokens:500000}}
  );
  const est=plan.budgetBreakdown.currentStepEstimate.tokens;
  baseApeSum+=Math.abs(step.baselineEst-step.total)/step.total;
  newApeSum+=Math.abs(est-step.total)/step.total;
  const k=key();
  assert.equal(ledger.reserve({
   id:k,pool:step.pool,tokens:Math.max(step.total,floor),estimate:1000,
   model:'deepseek-flash',role:step.role,difficulty:'medium',reasoningEffort:step.effort
  }),'reserved');
  ledger.submit(k,{id:step.pool});
  ledger.settleCall(k,{state:'confirmed',tokens:step.total,inputTokens:step.input,outputTokens:step.output,usageSource:'official_receipt'});
  floor=Math.max(floor,step.total);
 }
 const baselineMape=baseApeSum/runD.length;
 const newMape=newApeSum/runD.length;
 assert(newMape<baselineMape,`Expected 5D MAPE (${(newMape*100).toFixed(2)}%) < baseline (${(baselineMape*100).toFixed(2)}%)`);

 // Ensure manual_estimate and unknown NEVER pollute memory5d.
 const mem5dBefore=ledger.view().memory5d;
 const km=key();
 assert.equal(ledger.reserve({id:km,pool:'dsh',tokens:50000,estimate:1000,
  model:'deepseek-flash',role:'review',difficulty:'medium',reasoningEffort:'low'}),'reserved');
 ledger.submit(km,{id:'dsh'});
 ledger.settleCall(km,{state:'confirmed',tokens:99000,inputTokens:5000,output:94000,usageSource:'manual_estimate'});
 assert.deepEqual(ledger.view().memory5d,mem5dBefore);

 console.log(`P1-1.3 · runD 6-call online MAPE: baseline=${(baselineMape*100).toFixed(2)}% -> v0.9.1=${(newMape*100).toFixed(2)}%`);
}

function testDeterministicEscalationRules(){
 const kernel=createRoutingKernel();
 const cands=[{poolId:'codex',adapterId:'codex',budgetGroupId:'codex',model:'gpt-sol',ability:96,availableEfforts:['low','medium','high']}];

 // Rule 1: blocking criticality locks high tier even with ample calls.
 const r1=kernel.advise({role:'implementation',difficulty:'low',criticality:'blocking',runId:'esc-1'},
  {candidates:cands,workflowBudget:{calls:10,tokens:200000}});
 assert.equal(r1.selection.reasoningEffort,'high');
 assert.equal(r1.routingPolicy.lockedReason,'blocking_criticality');

 // Rule 2: zero rework call margin forbids low-tier trial and picks high tier directly.
 const r2=kernel.advise({role:'review',difficulty:'low',criticality:'normal',runId:'esc-2'},
  {candidates:cands,workflowBudget:{calls:2,tokens:200000},
   budgetView:{mode:'explicit_stages',remainingMandatoryStages:[{role:'acceptance',count:1}]}});
 assert.equal(r2.budgetBreakdown.reworkAllowance.calls,0);
 assert.equal(r2.selection.reasoningEffort,'high');
 assert.equal(r2.routingPolicy.lockedReason,'zero_rework_call_margin');

 // Rule 3: non-blocking task with rework margin starts at low; single failure escalates & locks for run+role.
 const r3a=kernel.advise({role:'general',difficulty:'medium',criticality:'normal',runId:'esc-3'},
  {candidates:cands,workflowBudget:{calls:5,tokens:200000}});
 assert.equal(r3a.selection.reasoningEffort,'low');
 const fb=kernel.recordQualityFeedback(key(),{passed:false,failureType:'quality_rejected',blockerCount:1,runId:'esc-3',role:'general'});
 assert.equal(fb.escalate,true);
 assert.equal(fb.lockedEffort,'high');
 const r3b=kernel.advise({role:'general',difficulty:'low',criticality:'normal',runId:'esc-3'},
  {candidates:cands,workflowBudget:{calls:5,tokens:200000}});
 assert.equal(r3b.selection.reasoningEffort,'high');
 assert.equal(r3b.routingPolicy.lockedReason,'escalated_after_quality_failure');
}

function testAliasPoolEffortResolution(){
 const s=R.init();
 s.pools.dsh2={kind:'subscription',quotaMode:'ledger',adapterId:'dsh',enabled:true,models:['deepseek-flash'],left:100,week:100,minutes:300,weekMinutes:10080,monthly:false,month:100,monthMinutes:10080,used:0};
 s.telemetry={dsh:{state:'ok',models:['deepseek-flash']}};
 const rec=R.recommend(s,{id:'dsh2',level:'normal'},{automatic:true});
 assert.equal(rec.executor,'dsh');
 assert.equal(rec.effort,'low');
}

function main(){
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-p1-est-'));
 try{
  testSmallSampleSmoothnessAndEffort();
  test5DCleanSamplePurityAndRunDMAPE(root);
  testDeterministicEscalationRules();
  testAliasPoolEffortResolution();
  console.log('P1-1.3 · 5D EWMA estimator, clean-sample purity, 3 escalation rules and alias effort passed.');
 }finally{
  fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
 }
}
main();
