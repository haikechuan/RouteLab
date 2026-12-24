'use strict';
// Task 2.5: Automated Go / No-Go verifier covering v4 Section 2.5 checklist.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const root=path.resolve(__dirname,'..');
const A=require('../adapters.cjs');
const {openLedger}=require('../ledger.cjs');
const K=require('../routing-kernel.cjs');
const {writeIsolatedCandidate}=require('../workflow-store.cjs');
const {runComparison}=require('./replay-compare.cjs');
const {workflowView}=require('../bridge.cjs');

function main(){
 // 1. Zero external dependencies.
 const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
 assert.deepEqual(pkg.dependencies||{},{},'dependencies must remain empty');

 // 2. L1 kernel static check: zero hardcoded P1-P4 or L2 phase strings.
 const kernelSrc=fs.readFileSync(path.join(root,'routing-kernel.cjs'),'utf8');
 assert.equal(/\bP[1-4]\b/.test(kernelSrc),false,'L1 must not hardcode P1-P4');
 assert.equal(/plan_review|awaiting_draft|awaiting_approval|awaiting_evidence/.test(kernelSrc),false);

 // 3. Runtime files contain zero auto-approve helpers.
 const runtimeFiles=fs.readdirSync(root).filter(f=>/\.(?:js|cjs)$/.test(f)&&f!=='router.js');
 for(const f of runtimeFiles){
  const src=fs.readFileSync(path.join(root,f),'utf8');
  assert.equal(/\b(?:operatorConfirm|autoApprove)\b/.test(src),false,`auto-approve marker found in ${f}`);
 }

 // 4. Special-key defense across adapters, ledger, kernel, and workflow-store.
 const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-gonogo-'));
 try{
  for(const bad of ['__proto__','constructor','prototype']){
   assert.throws(()=>A.identityOf(bad));
   assert.throws(()=>openLedger({dir:path.join(tmp,'bad-'+bad),poolGroups:{[bad]:'grp'},env:{}}));
   assert.throws(()=>K.createRoutingKernel().advise({role:bad}));
   assert.throws(()=>writeIsolatedCandidate({base:tmp,runId:bad,stepId:'s1',filename:'a.js',content:'1'}));
  }

  // 5. unknown_frozen freezes budget group and denies silent retry.
  const ledger=openLedger({dir:path.join(tmp,'freeze'),env:{},
   poolGroups:{dsh:'acct-dsh',dsh2:'acct-dsh'},
   budgetGroups:{'acct-dsh':{maxCalls:4,maxTokens:100000}}});
  const callId=randomUUID()+':1:1';
  assert.equal(ledger.reserve({id:callId,pool:'dsh',tokens:5000}),'reserved');
  ledger.submit(callId,{id:'dsh'});
  assert.equal(ledger.settleCall(callId,{state:'unknown_frozen'}).code,'SETTLED');
  assert.equal(ledger.view().budgetGroups['acct-dsh'].frozen,true);
  assert.equal(ledger.reserveCall({id:randomUUID()+':1:1',pool:'dsh',tokens:1000}).code,'BUDGET_GROUP_FROZEN');

  // 6. Lightweight observability hints in workflowView never leak operator fields.
  const wv=workflowView(
   {workflowId:randomUUID(),revision:1,phase:'proposals',state:'ready',version:0,reviewRound:0,executionRound:0,
    level:'normal',privacy:'any',zeroDependencies:true,artifacts:[],reviews:[]},
   {limits:{calls:10,tokens:160000},remaining:{calls:10,tokens:160000},spent:{calls:0,tokens:0},held:{calls:0,tokens:0},unknown:0},
   {busy:false,stopping:false,preview:{state:'awaiting_confirmation',planId:randomUUID(),batchId:randomUUID(),
    collaborationType:'same_group_multi_window',routingReason:'rerouted_independent_budget_group',timeoutSeconds:90,assignments:[],decisions:[]}}
  );
  assert.equal(wv.preview.collaborationType,'same_group_multi_window');
  assert.equal(wv.preview.routingReason,'rerouted_independent_budget_group');
  assert.match(wv.preview.timeoutHint,/300/);
  assert(!/\"(?:nonce|ticket|consents|grant|batchId|operatorUrl|decisionId)\":/.test(JSON.stringify(wv)));

  // 7. Replay benchmark headline Go/No-Go invariants.
  const cmp=runComparison();
  assert(cmp.v091.completionRate>cmp.baseline.completionRate);
  assert(cmp.v091.totalTokens<cmp.baseline.totalTokens);
  assert(cmp.v091.sunkTokens<cmp.baseline.sunkTokens);
  assert(cmp.v091.mapePct<cmp.baseline.mapePct);
  assert.equal(cmp.v091.goldenDefectCatchRate,1);
  assert.equal(cmp.v091.earlyStopHitRate,1);
  assert.equal(cmp.v091.earlyStopFalsePositiveRate,0);
  assert.equal(cmp.v091.sharedQuotaPreventionRate,1);

  console.log('Go/No-Go · zero deps, zero L1 P1-P4, zero auto-approve, special-key & freeze guards, observability hints and replay invariants passed.');
 }finally{
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});
 }
}
main();
