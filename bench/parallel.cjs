'use strict';
// Every callback is local and synthetic. Never load a system probe or start a CLI.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {randomUUID}=require('node:crypto');
const {openLedger,consume}=require('../ledger.cjs');
const {openWorkflowStore,hash}=require('../workflow-store.cjs');
const {createWave}=require('../workflow.cjs');
const text='Create a small offline list';
function frame(codex=95,agy=85,dsh=false){
 const sub=(pool,pct)=>({state:pct?'ok':'blocked',models:[pool==='codex'?'gpt-sol':'gemini-medium'],
  windows:[300,10080].map(minutes=>({minutes,remaining:pct,reset:null})),capabilities:{model:true,structured:true}});
 return {at:new Date().toISOString(),agents:[],codex:sub('codex',codex),agy:sub('agy',agy),ds:{state:'noKey',models:[]},
  ...(dsh?{dsh:{state:'ok',models:['deepseek-flash'],cliReady:true,loginState:'operator_confirmed',
   walletBinding:'unbound',capabilities:{structured:true}}}:{})};
}
const response=content=>({content,usage:{input:100,output:20,total:120}});
function reply(plan){
 return {batchId:plan.batchId,consents:plan.decisions.map(x=>({workflowId:plan.workflowId,branchId:x.branchId,grant:x.grant}))};
}
function rig(base,{scan=async()=>frame(),authorize=reply,worker,privacy='any',level='normal',highRisk=false,zeroDependencies=false,
 calls=12,tokens=260000,env={},request=text}={}){
 const workflowId=randomUUID(),scope={workflowId,workflowLimits:{calls,tokens}};
 const store=openWorkflowStore({base,workflowId});
 store.append(0,{type:'create',...scope,requestHash:hash(request),privacy,level,highRisk,zeroDependencies});
 const ledger=openLedger({dir:path.join(base,'ledger',workflowId),env});
 const seen=[];
 const work=async args=>{
  assert(consume(args.grant,args));assert(!consume(args.grant,args));
  args.onSubmission(true);
  seen.push(args);
  return worker?worker(args,seen.length):response('candidate '+args.id);
 };
 const runner=createWave({store,ledger,scan,work,authorize});
 const preview=()=>runner.preview(request);
 const go=async()=>{const p=await preview();assert(p.batchId,JSON.stringify(p));return runner.run(p.batchId)};
 return {runner,go,preview,ledger,store,seen,scope};
}
async function test(base){
 // Barrier requires both workers to enter before either can finish.
 let release;
 const barrier=new Promise(resolve=>{release=resolve});
 let r=rig(base,{worker:async(args,n)=>{
  if(n===2)release();
  await barrier;
  return response('blind '+args.id);
 }});
 const p=await r.preview();
 assert.equal(p.state,'awaiting_confirmation');
 assert.equal(new Set(p.assignments.map(x=>x.pool)).size,2);
 assert.equal(r.ledger.view().revision,0);
 const first=r.runner.run(p.batchId);
 await assert.rejects(r.runner.run(p.batchId));
 const result=await first;
 assert.equal(result.state,'awaiting_draft');assert.equal(r.seen.length,2);
 assert.deepEqual(r.seen[0].task,r.seen[1].task);
 assert.equal(result.tokens,240);assert.equal(result.workflow.spent.calls,2);
 await assert.rejects(r.runner.run(p.batchId));
 assert.equal(r.ledger.view().revision,6);
 assert.equal(r.store.snapshot().artifacts.length,2);
 r=rig(base,{authorize:()=>null});
 const unapproved=await r.go();
 assert.equal(unapproved.state,'awaiting_confirmation');assert.equal(r.ledger.view().revision,0);
 assert.equal((await rig(base,{calls:1}).preview()).state,'budget_stop');
 assert.equal((await rig(base,{tokens:24000}).preview()).state,'paused');
 assert.equal((await rig(base,{scan:async()=>frame(95,0)}).preview()).state,'paused');
 assert.equal((await rig(base,{privacy:'local_only'}).preview()).state,'privacy_stop');
 // Provider ambiguity must not detach the other in-flight branch.
 r=rig(base,{worker:async(args,n)=>{
  if(n===1)return {error:'transport'};
  await new Promise(resolve=>setTimeout(resolve,30));return response('survivor');
 }});
 const mixed=await r.go();
 assert.equal(mixed.state,'reconciliation_required');assert.equal(mixed.unaccountedCalls,1);
 assert.equal(mixed.tokens,null);assert.equal(mixed.confirmedTokens,120);
 assert.equal(mixed.artifacts.length,1);assert.equal(mixed.workflow.held.calls,1);
 assert.equal(r.ledger.view(r.scope).workflow.unknown,1);
 await assert.rejects(r.preview());
 r=rig(base,{worker:async(_,n)=>n===1?{error:'provider_limit',usage:{input:10,output:5,total:15}}:response('other')});
 const failed=await r.go();
 assert.equal(failed.state,'paused');assert.equal(failed.tokens,135);assert.equal(failed.artifacts.length,1);
 const cancel=new AbortController();
 r=rig(base,{worker:async(_,n)=>{
  if(n===2)setImmediate(()=>cancel.abort());
  return new Promise(resolve=>setTimeout(()=>resolve(response('late')),30));
 }});
 const cancelled=await r.runner.run((await r.preview()).batchId,{signal:cancel.signal});
 assert.equal(cancelled.unaccountedCalls,2);assert.equal(cancelled.artifacts.length,0);
 await new Promise(resolve=>setTimeout(resolve,50));
 assert.equal(r.store.snapshot().artifacts.length,0);
 assert.equal(r.ledger.view(r.scope).workflow.unknown,2);
 // A change after operator confirmation invalidates the entire batch.
 let scans=0;
 r=rig(base,{scan:async()=>++scans===1?frame():frame(0,85,true)});
 assert.equal((await r.go()).state,'replan_required');assert.equal(r.seen.length,0);
 assert.equal(r.ledger.view().revision,0);
 // A partial consent cannot start even the safe sibling.
 assert.equal((await rig(base,{scan:async()=>frame(8,0,true)}).preview()).state,'paused');
 const guarded=async()=>frame(12,0,true);
 r=rig(base,{scan:guarded,authorize:p=>({...reply(p),consents:reply(p).consents.slice(1)})});
 const risk=await r.preview();
 assert.equal(risk.state,'confirmation_required');
 assert.equal(risk.decisions.length,2);
 await assert.rejects(r.runner.run(risk.batchId));
 assert.equal(r.ledger.view().revision,0);assert.equal(r.seen.length,0);
 r=rig(base,{scan:guarded});
 assert.equal((await r.go()).state,'awaiting_draft');assert.equal(r.seen.length,2);
 console.log('Parallel · barrier, joint preflight, scoped consent, stale quote, cancellation, unknown and allSettled passed.');
}
if(require.main===module){
 const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-parallel-'));
 const timeout=setTimeout(()=>{throw Error('wave failed to converge')},12000);
 test(base).catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{
  clearTimeout(timeout);fs.rmSync(base,{recursive:true,force:true,maxRetries:3});
 });
}
module.exports={rig,frame,response,text};
