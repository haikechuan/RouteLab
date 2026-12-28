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
