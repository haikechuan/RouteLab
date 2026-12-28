'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {resolveReason,dedupeReasons}=require('../reason-catalog.js'),{fixture,task}=require('./support.cjs');
const W=require('../workflow.cjs');
test('six tasks, four calls, dependencies and privacy',async t=>{
 const f=await fixture(t),h=await f.peer();
 const p=await h('plan',{tasks:[task(),task(),task(),task(),task('依赖',{after:[6]}),task('隐私',{privacy:'local_only'})]});
 assert.deepEqual(p.summary,{total:6,runnableThisRound:4,pausedHard:1,waitingDependency:1});
 assert.deepEqual(p.items[4].final.blockedBy,[6]);assert.equal(p.items[5].assigned,'暂停');
 const cap=await h('plan',{tasks:Array.from({length:6},()=>task())});
 assert.equal(cap.items.filter(t=>t.final.reasonCode==='call_cap_exceeded').length,2);
});
test('budget layers, dedupe and neutral unknown codes',()=>{
 for(const [calls,tokens,bottleneck] of [[1,1e8,'calls'],[100,1,'tokens'],[1,1,'both']]){
  for(const key of ['workflow','global']){
   const shared={workflow:{remaining:{calls:100,tokens:1e8}},global:{remaining:{}}};
   shared[key].remaining={calls,tokens};
   const q=W.lookaheadWorkflowBudget({},shared);
   assert.equal(q.bottleneck,bottleneck);assert.equal(q.budgetLayer,key);assert.deepEqual(q.supportedActions,[]);
   assert.match(resolveReason('insufficient_workflow_budget',q.layers[0]).message,/缺少/);
  }
 }
 const r=resolveReason('budget_group_frozen',{budgetLayer:'budget_group'});
 assert.equal(dedupeReasons([resolveReason(r.code),r]).length,1);
 assert.match(r.message,/共享预算组/);assert.doesNotMatch(resolveReason('other').message,/Token/);
 assert.equal(resolveReason('requires_local_executor').code,'requires_local');
});

test('workflow quote distinguishes a wave ceiling from an unavailable or unrelated group',async t=>{
 const {createHash,randomUUID}=require('node:crypto'),{temp,inventory}=require('./support.cjs');
 const {workflowView}=require('../bridge.cjs'),request='整理说明';
 const s={state:'ready',phase:'proposals',level:'normal',workflowId:randomUUID(),workflowLimits:{calls:10,tokens:160000},
  requestHash:createHash('sha256').update(request).digest('hex'),artifacts:[],reviews:[]};
 const dir=temp(t),ledger=require('../ledger.cjs').openLedger({dir});
 const base=ledger.view({workflowId:s.workflowId,workflowLimits:s.workflowLimits});
 async function preview(limits={},frozen,models=['gemini-4-carbon-medium']){
  const budget=structuredClone(base);
  if(frozen){
   const group=budget.poolGroups[frozen];
   budget.budgetGroups[group].frozen=true;budget.blockedGroups.push(group);budget.blocked.push(frozen);
  }
  const wave=W.createWave({store:{snapshot:()=>s},ledger:{view:()=>budget},scan:async()=>inventory(['gpt-6.2-sol'],models),
   work:()=>assert.fail('preview must not execute a worker'),limits});
  const p=await wave.preview(request),v=workflowView(s,budget.workflow,{preview:p});
  assert.deepEqual(v.supportedActions,v.next==='stop'?[]:['terminate']);
  assert.deepEqual(v.preview.supportedActions,v.supportedActions);
  return p;
 }
 assert.equal((await preview()).assignments.length,2);
 for(const [limits,dim] of [[{maxCalls:1},'calls'],[{stopAfterTokens:1},'tokens']]){
  const p=await preview(limits);
  assert.equal(p.budgetLayer,'wave_policy');assert.equal(p.reason,'insufficient_workflow_budget');
  assert.equal(p.lookahead.bottleneck,dim);assert(p.shortfall[dim]>0);assert.deepEqual(p.lookahead.supportedActions,[]);
 }
 const blocked=await preview({},'codex');
 assert.equal(blocked.reason,'budget_group_frozen');assert.equal(blocked.budgetLayer,'budget_group');
 assert.equal(blocked.lookahead.layers[0].shortfallCalls,1);
 assert.equal((await preview({},'dsh',[])).reason,'no_eligible_combination');
 assert.deepEqual(require('node:fs').readdirSync(dir),[]);
});
