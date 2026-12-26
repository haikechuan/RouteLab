'use strict';
// Task 1.2 regression tests: dual-dimension dual-horizon lookahead budget reservation and 3-state admission control.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {openLedger}=require('../ledger.cjs');
const {createRoutingKernel,ESCALATION_OPTIONS}=require('../routing-kernel.cjs');
const {previewWorkflow}=require('../bridge.cjs');
const key=()=>randomUUID()+':1:1';

function testSyntheticCallsBottleneckStop(root){
 // Synthetic case with ample token budget, only 1 effective call left in shared group,
 // while 2 mandatory future stages (implementation + acceptance) remain.
 const dir=path.join(root,'synthetic-calls');
 const ledger=openLedger({dir,env:{ROUTELAB_POOL_CALLS:'4',ROUTELAB_POOL_TOKENS:'500000'},
  poolGroups:{dsh:'acct-dsh'},budgetGroups:{'acct-dsh':{maxCalls:4,maxTokens:200000}}});
 let floor=10000;
 for(const {total:actual} of require('./synthetic-usage.cjs').slice(0,3)){
  const k=key();
  assert.equal(ledger.reserve({id:k,pool:'dsh',tokens:floor,estimate:10000}),'reserved');
  ledger.submit(k,{id:'dsh'});ledger.settle(k,'confirmed',actual);
  floor=Math.max(floor,actual);
 }
 const kernel=createRoutingKernel({ledger});
 const res=kernel.advise(
  {role:'review',difficulty:'medium',criticality:'normal',preferredPool:'dsh',runId:'synthetic-replay'},
  {
   mode:'offline_sim',candidates:[{poolId:'dsh',adapterId:'dsh',budgetGroupId:'acct-dsh',model:'deepseek-flash',ability:87}],
   workflowBudget:{calls:7,tokens:90000},
   budgetView:{
    mode:'explicit_stages',
    remainingMandatoryStages:[{role:'implementation',count:1},{role:'acceptance',count:1}]
   }
  }
 );
 assert.equal(res.decision,'HOLD_AND_ESCALATE');
 assert.equal(res.budgetBreakdown.completionFeasible,false);
 assert.equal(res.budgetBreakdown.bottleneck,'calls');
 assert.equal(res.budgetBreakdown.available.calls,1);
 assert.equal(res.budgetBreakdown.mandatoryFutureReserve.calls,2);
 assert.equal(res.budgetBreakdown.reworkAllowance.calls,-2);
 assert.deepEqual(res.stopOptions,ESCALATION_OPTIONS);
 assert.equal(kernel.history().length,1);
 assert.equal(kernel.history()[0].budgetBreakdown.bottleneck,'calls');
}

function testCrossGroupRerouteRecovery(root){
 const dir=path.join(root,'reroute');
 const ledger=openLedger({dir,env:{ROUTELAB_POOL_CALLS:'10',ROUTELAB_POOL_TOKENS:'500000'},
  poolGroups:{dsh:'acct-dsh',codex:'acct-codex'},
  budgetGroups:{'acct-dsh':{maxCalls:1,maxTokens:200000},'acct-codex':{maxCalls:5,maxTokens:200000}}});
 const kernel=createRoutingKernel({ledger});
 const res=kernel.advise(
  {role:'review',difficulty:'medium',criticality:'normal',runId:'rr-1'},
  {
   mode:'offline_sim',candidates:[
    {poolId:'dsh',adapterId:'dsh',budgetGroupId:'acct-dsh',model:'deepseek-flash',ability:90},
    {poolId:'codex',adapterId:'codex',budgetGroupId:'acct-codex',model:'gpt-sol',ability:88}
   ],
   workflowBudget:{calls:5,tokens:150000},
   budgetView:{
    mode:'explicit_stages',
    remainingMandatoryStages:[{role:'implementation',count:1},{role:'acceptance',count:1}]
   }
  }
 );
 assert.equal(res.decision,'DEGRADE_OR_REROUTE');
 assert.equal(res.reason,'rerouted_independent_budget_group');
 assert.equal(res.selection.poolId,'codex');
 assert.equal(res.selection.budgetGroupId,'acct-codex');
 assert.equal(res.budgetBreakdown.completionFeasible,true);
}

function testTokenBottleneckEffortDowngrade(root){
 const dir=path.join(root,'downgrade');
 const ledger=openLedger({dir,env:{ROUTELAB_POOL_CALLS:'10',ROUTELAB_POOL_TOKENS:'500000'}});
 const kernel=createRoutingKernel({ledger});
 // At high effort (16900) + future reserve (6900) = 23800 > 18000.
 // At medium effort (12700) + future reserve (6900) = 19600 > 18000.
 // At low effort (9400) + future reserve (6900) = 16300 <= 18000.
 const res=kernel.advise(
  {role:'review',difficulty:'medium',criticality:'normal',reasoningEffort:'high',runId:'dg-1'},
  {
   mode:'offline_sim',candidates:[{poolId:'codex',adapterId:'codex',budgetGroupId:'codex',model:'gpt-sol',ability:96,startupTokens:2400,availableEfforts:['low','medium','high']}],
   workflowBudget:{calls:6,tokens:18000},
   budgetView:{
    mode:'explicit_stages',
    remainingMandatoryStages:[{role:'general',difficulty:'low',count:1,estimatedTokens:6900}]
   }
  }
 );
 assert.equal(res.decision,'DEGRADE_OR_REROUTE');
 assert.equal(res.reason,'downgraded_effort_for_token_headroom');
 assert.equal(res.selection.reasoningEffort,'low');
 assert.equal(res.budgetBreakdown.completionFeasible,true);
 assert(res.budgetBreakdown.reworkAllowance.tokens>=0);
}

function testEnvelopeWatermarkAndNullDims(root){
 const dir=path.join(root,'watermark');
 const ledger=openLedger({dir,env:{ROUTELAB_POOL_CALLS:'10',ROUTELAB_POOL_TOKENS:'500000'}});
 const kernel=createRoutingKernel({ledger});
 // Total envelope 10 calls / 100000 tokens, watermark 30% -> reserve 3 calls / 30000 tokens.
 const ok=kernel.advise(
  {role:'general',difficulty:'low',runId:'wm-1'},
  {
   mode:'offline_sim',candidates:[{poolId:'dsh',adapterId:'dsh',budgetGroupId:'dsh',model:'deepseek-flash',ability:90,startupTokens:2400}],
   workflowBudget:{calls:4,tokens:50000},
   budgetView:{mode:'envelope_watermark',envelope:{calls:10,tokens:100000},watermarkRatio:0.30}
  }
 );
 assert.equal(ok.decision,'ALLOW');
 assert.equal(ok.budgetBreakdown.viewMode,'envelope_watermark');
 assert.equal(ok.budgetBreakdown.mandatoryFutureReserve.calls,3);
 assert.equal(ok.budgetBreakdown.mandatoryFutureReserve.tokens,30000);
 assert.equal(ok.budgetBreakdown.reworkAllowance.calls,0);

 // Tight watermark on calls triggers HOLD_AND_ESCALATE.
 const stop=kernel.advise(
  {role:'general',difficulty:'low',runId:'wm-1'},
  {
   mode:'offline_sim',candidates:[{poolId:'dsh',adapterId:'dsh',budgetGroupId:'dsh',model:'deepseek-flash',ability:90,startupTokens:2400}],
   workflowBudget:{calls:3,tokens:50000},
   budgetView:{mode:'envelope_watermark',envelope:{calls:10,tokens:100000},watermarkRatio:0.30}
  }
 );
 assert.equal(stop.decision,'HOLD_AND_ESCALATE');
 assert.equal(stop.budgetBreakdown.bottleneck,'calls');

 // Nullable unbounded dimension still respects tighter finite pool cap when bound to ledger,
 // and stays null when both workflow and pool caps are unbounded.
 const boundedByPool=kernel.advise(
  {role:'general',difficulty:'low',runId:'wm-2'},
  {
   mode:'offline_sim',candidates:[{poolId:'dsh',adapterId:'dsh',budgetGroupId:'dsh',model:'deepseek-flash',ability:90,startupTokens:2400}],
   workflowBudget:{calls:null,tokens:50000},
   budgetView:{mode:'envelope_watermark',envelope:{calls:null,tokens:100000},watermarkRatio:0.25}
  }
 );
 assert.equal(boundedByPool.decision,'ALLOW');
 assert.equal(boundedByPool.budgetBreakdown.reworkAllowance.calls,9);
 const unboundedKernel=createRoutingKernel();
 const unboundedCalls=unboundedKernel.advise(
  {role:'general',difficulty:'low',runId:'wm-2'},
  {
   mode:'offline_sim',candidates:[{poolId:'dsh',adapterId:'dsh',budgetGroupId:'dsh',model:'deepseek-flash',ability:90,startupTokens:2400}],
   workflowBudget:{calls:null,tokens:50000},
   budgetView:{mode:'envelope_watermark',envelope:{calls:null,tokens:100000},watermarkRatio:0.25}
  }
 );
 assert.equal(unboundedCalls.decision,'ALLOW');
 assert.equal(unboundedCalls.budgetBreakdown.reworkAllowance.calls,null);

 // Invalid watermarkRatio rejected.
 for(const bad of [-0.1,1.2,NaN,Infinity,'0.3']){
  assert.throws(()=>kernel.advise(
   {role:'general'},
   {budgetView:{mode:'envelope_watermark',envelope:{calls:10,tokens:10000},watermarkRatio:bad}}
  ));
 }

 // previewWorkflow optional lookahead preserves all existing fields.
 const wfId=randomUUID();
 const pw=previewWorkflow(ledger,{workflowId:wfId,workflowLimits:{calls:6,tokens:100000}},
  [{phase:'proposals',pool:'dsh',level:'normal',estimate:15000}],undefined,
  {budgetView:{mode:'explicit_stages',remainingMandatoryStages:[{role:'acceptance',count:1}]}});
 assert.equal(pw.executed,false);
 assert(pw.lookahead&&pw.lookahead.budgetBreakdown.viewMode==='explicit_stages');
}

function testAllGroupsFrozen(root){
 const dir=path.join(root,'frozen');
 const ledger=openLedger({dir,env:{},poolGroups:{dsh:'acct-dsh'},budgetGroups:{'acct-dsh':{maxCalls:4,maxTokens:100000}}});
 const k=key();
 ledger.reserve({id:k,pool:'dsh',tokens:5000});ledger.submit(k,{id:'dsh'});ledger.settle(k,'unknown');
 const kernel=createRoutingKernel({ledger});
 const res=kernel.advise(
  {role:'review',difficulty:'medium'},
  {mode:'offline_sim',candidates:[{poolId:'dsh',adapterId:'dsh',budgetGroupId:'acct-dsh',model:'deepseek-flash',ability:87}]}
 );
 assert.equal(res.decision,'HOLD_AND_ESCALATE');
 assert.equal(res.budgetBreakdown.bottleneck,'frozen');
 assert.equal(res.selection,null);
 assert.deepEqual(res.stopOptions,ESCALATION_OPTIONS);
}

function main(){
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-p1-lookahead-'));
 try{
  testSyntheticCallsBottleneckStop(root);
  testCrossGroupRerouteRecovery(root);
  testTokenBottleneckEffortDowngrade(root);
  testEnvelopeWatermarkAndNullDims(root);
  testAllGroupsFrozen(root);
  console.log('P1-1.2 · dual-dimension dual-horizon lookahead, synthetic early stop, reroute, downgrade and frozen handling passed.');
 }finally{
  fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
 }
}
main();
