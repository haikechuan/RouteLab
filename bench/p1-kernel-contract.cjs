'use strict';
// Task 1.1 regression tests: orchestrator-agnostic L1 three-hook routing kernel contract.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {openLedger}=require('../ledger.cjs');
const K=require('../routing-kernel.cjs');
const B=require('../bridge.cjs');
const W=require('../workflow.cjs');
const key=()=>randomUUID()+':1:1';

function testNoWorkflowStageNamesInKernel(){
 const src=fs.readFileSync(path.resolve(__dirname,'../routing-kernel.cjs'),'utf8');
 assert.equal(/\bP[1-4]\b/.test(src),false,'routing-kernel.cjs must not contain hardcoded P1-P4');
 assert.equal(/plan_review|awaiting_draft|awaiting_approval|awaiting_evidence/.test(src),false);
}

function testStandaloneClosedLoop(root){
 const dir=path.join(root,'loop');
 const ledger=openLedger({dir,env:{ROUTELAB_POOL_CALLS:'10',ROUTELAB_POOL_TOKENS:'500000'},
  poolGroups:{dsh:'grp-main'},budgetGroups:{'grp-main':{maxCalls:10,maxTokens:500000}}});
 const kernel=B.createKernel({ledger});
 const simCands=[{poolId:'dsh',adapterId:'dsh',budgetGroupId:'grp-main',model:'deepseek-flash',ability:90,availableEfforts:['off','low','high']}];

 // 0) Default live mode without verified snapshot MUST HOLD_AND_ESCALATE (never fabricate candidates).
 const liveNoSnap=B.adviseTask(kernel,{role:'proposal',difficulty:'medium',criticality:'normal',runId:'live-neg'},
  {workflowBudget:{calls:10,tokens:200000}});
 assert.equal(liveNoSnap.decision,'HOLD_AND_ESCALATE');
 assert.equal(liveNoSnap.selection,null);

 // 1) Mock orchestrator calls advise -> reserve -> submit -> settle(confirmed) -> recordQualityFeedback.
 const call1=key();
 const plan1=B.adviseTask(kernel,{role:'proposal',difficulty:'medium',criticality:'normal',runId:'mock-1',meta:{traceId:'t-1'}},
  {mode:'offline_sim',candidates:simCands,workflowBudget:{calls:10,tokens:200000},budgetView:{mode:'explicit_stages',remainingMandatoryStages:[{role:'review',count:1}]}});
 assert.equal(plan1.decision,'ALLOW');
 assert.equal(plan1.meta.traceId,'t-1');
 assert(K.ROLES.includes('proposal'));
 assert(plan1.selection.reasoningEffort);
 assert(plan1.selection.maxOutputTokens>0);

 const res1=kernel.reserve(call1,plan1);
 assert.equal(res1.ok,true);assert.equal(res1.code,'RESERVED');
 assert.equal(kernel.reserve(call1,plan1).code,'DUPLICATE_CALL_ID');
 kernel.submit(call1);
 const set1=kernel.settle(call1,{state:'confirmed',usage:{input:2000,output:5000,total:7000},usageSource:'official_receipt'});
 assert.equal(set1.ok,true);assert.equal(set1.learned,true);assert.equal(set1.state,'confirmed');
 const set1Dup=kernel.settle(call1,{state:'confirmed',usage:{input:2000,output:5000,total:7000},usageSource:'official_receipt'});
 assert.equal(set1Dup.duplicate,true);assert.equal(set1Dup.code,'DUPLICATE_CALL_ID');
 const fb1=kernel.recordQualityFeedback(call1,{passed:true,blockerCount:0});
 assert.equal(fb1.recorded,true);assert.equal(fb1.action,'accept');

 // 2) manual_estimated settles conservatively without learning.
 const call2=key();
 const plan2=kernel.advise({role:'review',difficulty:'low',runId:'mock-1'},{mode:'offline_sim',candidates:simCands,workflowBudget:{calls:8,tokens:150000}});
 assert.equal(kernel.reserve(call2,plan2).ok,true);
 kernel.submit(call2);
 const memBefore=ledger.view().memory;
 const set2=kernel.settle(call2,{state:'manual_estimated',tokens:12000});
 assert.equal(set2.ok,true);assert.equal(set2.state,'manual_estimated');
 assert.equal(set2.usageSource,'manual_estimate');assert.equal(set2.learned,false);
 assert.deepEqual(ledger.view().memory,memBefore);

 // 3) CLI exitCode === 0 without usage MUST settle as unknown_frozen (never confirmed).
 const call3=key();
 const plan3=kernel.advise({role:'implementation',difficulty:'medium',preferredPool:'dsh',runId:'mock-1'},{mode:'offline_sim',candidates:simCands,workflowBudget:{calls:6,tokens:120000}});
 assert.equal(plan3.selection.budgetGroupId,'grp-main');
 assert.equal(kernel.reserve(call3,plan3).ok,true);
 kernel.submit(call3);
 const set3=kernel.settle(call3,{state:'confirmed',exitCode:0,content:'',usage:null});
 assert.equal(set3.ok,true);assert.equal(set3.state,'unknown_frozen');
 assert.equal(set3.usageSource,'unknown');assert.equal(set3.learned,false);
 assert.equal(ledger.view().budgetGroups['grp-main'].frozen,true);

 // 4) Forbidden keys rejected cleanly.
 assert.throws(()=>kernel.advise({role:'__proto__'}));
 assert.throws(()=>kernel.advise({role:'general',meta:JSON.parse('{"__proto__":1}')}));
 assert.throws(()=>kernel.recordQualityFeedback(call1,{passed:true,failureType:'quality_rejected'}));
 assert.throws(()=>kernel.recordQualityFeedback(call1,{passed:false,failureType:'none'}));

 // 5) L2 mapping helpers live in workflow.cjs, not in L1.
 assert.equal(W.phaseToRole('proposals'),'proposal');
 assert.equal(W.phaseToRole('plan_review'),'review');
 assert.equal(W.phaseToRole('implementation'),'implementation');
 assert.equal(W.phaseToRole('acceptance'),'acceptance');
 assert.equal(W.remainingStagesForPhase('plan_review').length,2);
}

function main(){
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-p1-contract-'));
 try{
  testNoWorkflowStageNamesInKernel();
  testStandaloneClosedLoop(root);
  console.log('P1-1.1 · L1 three-hook contract, standalone closed loop, exitCode=0 guard and zero P1-P4 passed.');
 }finally{
  fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
 }
}
main();
