'use strict';
const {rig,frame,response,text}=require('./parallel.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {hash}=require('../workflow-store.cjs'),R=require('../router.js');
const {reviewBody,submitEvidence}=require('./quality.cjs');
const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-isolation-'));
async function test(){
 let report=frame();
 const scan=async()=>structuredClone({...report,at:new Date().toISOString()});
 const r=rig(base,{scan,worker:async({task})=>response(task.target.endsWith('.js')?'const candidate = 1;':reviewBody(task)??'prior opinion')});
 const first=await r.go();
 assert.equal(first.state,'awaiting_draft');
 const draft={plan:'Reviewed requirements',repository:'internal components',packages:[]};
 const send=event=>r.store.append(r.store.snapshot().revision,event);
 r.store.material(3,'draft',draft);
 const second=await r.go();
 assert.equal(second.state,'awaiting_approval');
 const reviews=r.seen.slice(-2);
 assert.notEqual(reviews[0].id,reviews[1].id);
 assert.notEqual(reviews[0].task.request,reviews[1].task.request);
 for(const {task} of reviews){
  assert.equal(task.dependencies[0].content,'Reviewed requirements');
  assert(!JSON.stringify(task).includes('prior opinion'));
 }
 // Synthetic state transitions, not an operator ticket or live execution.
 send({type:'approve',version:1,planHash:hash(draft.plan)});
 report=frame(95,0);
 const third=await r.go();
 assert.equal(third.phase,'acceptance');assert.deepEqual(r.store.snapshot().authors,['codex']);
 submitEvidence(r,third);
 report=frame(95,0,true);
 const alternate=await r.preview();
 assert.equal(alternate.assignments[0].pool,'dsh');
 assert.equal(alternate.assignments[0].isolation,'different_pool');
 assert.equal(alternate.assignments[0].minimum,80);
 report=frame(95,0);
 const same=await r.preview();
 assert.equal(same.assignments[0].isolation,'same_pool_fresh_context');
 await assert.rejects(r.runner.run(alternate.batchId));
 const accepted=await r.runner.run(same.batchId);
 assert.equal(accepted.state,'awaiting_verification');
 assert.equal(accepted.workflow.spent.calls,6);
 const last=JSON.stringify(r.seen.at(-1).task);
 assert(last.includes('const candidate')&&!last.includes('prior opinion'));
 assert.equal(R.reviewFloor('normal','金额计算'),90);
 assert.equal(R.reviewFloor('hard',text),90);
 const candidate={pool:'dsh',localBudget:true,fresh:true,isolatedReview:true,risks:[],score:87,ability:87,expectedTokens:100,headroom:95};
 const cfg={calls:1,tokens:100,review:true,acceptance:true,authors:['dsh']};
 for(const test of [{isolatedReview:false},{ability:79},{fresh:false}]){
  assert.equal(R.selectWave([[{...candidate,...test}]],cfg),null);
 }
 assert.equal(R.selectWave([[candidate]],{...cfg,minimum:90}),null);
 const complex=rig(base,{highRisk:true,scan:async()=>report});
 report=frame();
 await complex.go();complex.store.material(3,'draft',draft);
 report=frame(95,0,true);
 assert.equal((await complex.preview()).state,'paused');
 console.log('Isolation · two different proposals and reviews, 80/90 thresholds, new-context fallback, 6-call lifetime accounting passed.');
}
test().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>fs.rmSync(base,{recursive:true,force:true,maxRetries:3}));
