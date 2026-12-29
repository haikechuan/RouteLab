'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),{setTimeout:delay}=require('node:timers/promises');
const {fixture,temp,task,inventory,frame}=require('./support.cjs');
const {consume,openLedger}=require('../ledger.cjs');
const {withBrowser}=require('./browser.cjs');
const codex={poolId:'codex',modelId:'gpt-6.2-sol'},dsh={poolId:'dsh',modelId:'deepseek-flash'};
const scan=async()=>({...inventory(),dsh:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',
 models:['deepseek-flash'],version:'1.0.0',capabilities:{structured:true}}});
const usage={input:21,output:9,total:30};
const ok={usage,content:'offline test'};
const item=(n,after=[])=>task('整理数据 '+n,{level:'简单',after});
const ref=x=>({id:x.preview.planId,nonce:x.nonce});
const saved=(f,id)=>JSON.parse(fs.readFileSync(path.join(f.base,'outputs',id,'job-state.json'),'utf8'));
async function waitFor(f,id){
 for(let i=0;i<200;i++){
  const x=await f.find(id);
  if(x?.job&&x.job.state!=='running')return x;
  await delay(10);
 }
 throw Error('queue did not settle');
}
async function plan(f,tasks,overrides={},substitutes=[]){
 const {planId:id}=await f.ui('plan',{tasks,substitutes});
 for(const [n,override] of Object.entries(overrides))
  await f.ui('override_task_model',{...ref(await f.find(id)),task:+n,override});
 return f.find(id);
}
async function run(f,tasks,overrides={},substitutes=[]){
 const x=await plan(f,tasks,overrides,substitutes);
 await f.ui('confirm',{...ref(x),consent:true,...(x.preview.decision?{consentOptions:x.preview.decision.grant}:{})});
 return waitFor(f,x.preview.planId);
}
async function next(f,x){
 await f.ui('start_round',ref(x));return waitFor(f,x.preview.planId);
}
async function rig(t,answer,extra={}){
 const calls=[];
 const f=await fixture(t,{scan,work:async args=>{
  assert(consume(args.grant,args));args.onSubmission(true);
  calls.push([args.task.target,args.id,args.model]);
  return answer(args,calls.length);
 },...extra});
 return {...f,seen:calls};
}

test('ledger exhaustion defers only task 2, preserves files and starts a single manually rerouted round',async t=>{
 const f=await rig(t,a=>a.id==='dsh'?{error:'quota_exhausted',usage}:ok);
 const first=await run(f,[item(1),item(2),item(3),item(4)],{1:codex,2:dsh,3:codex,4:codex});
 const id=first.preview.planId;
 assert.deepEqual(first.job.completed,[1,3,4]);
 assert.equal(first.job.taskStates[2].reasonCode,'quota_pool_exhausted');
 assert.equal(first.job.roundState,'round_done');assert.equal(first.lifecycleState,'awaiting_next_round');
 assert(first.canStartNextRound);assert(!first.canCancel);
 assert.equal(saved(f,id).rounds[0].tokens,120);
 await f.ui('override_task_model',{...ref(first),task:1,override:dsh},400);
 await f.ui('override_task_model',{...ref(first),task:2,override:codex});
 await f.ui('start_round',ref(first),400);
 const changed=await f.find(id);
 await Promise.all([f.ui('start_round',ref(changed)),f.ui('start_round',ref(changed),400)]);
 const last=await waitFor(f,id);
 assert.equal(last.job.state,'completed');assert.equal(last.job.round,2);
 assert.deepEqual(last.job.receipts.map(r=>r.callId),[id+':2:2']);
 assert.deepEqual(f.seen.map(c=>c[0]),['task1.md','task2.md','task3.md','task4.md','task2.md']);
 assert.deepEqual(saved(f,id).rounds.map(r=>r.done),[[1,3,4],[2]]);
 assert.equal(last.job.tokens,30);
});

test('an exhausted family is not called twice and blocked predecessors are not dispatched',async t=>{
 const f=await rig(t,a=>a.id==='dsh'?{error:'quota_exhausted',usage}:ok);
 const x=await run(f,[item(1),item(2),item(3,[2]),item(4)],{1:dsh,2:dsh,3:codex,4:codex});
 assert.equal(x.job.taskStates[2].reasonCode,'skipped_same_model');
 assert.equal(x.job.taskStates[2].attempt,0);
 assert.equal(x.job.taskStates[3].reasonCode,'dependency_blocked');
 assert.deepEqual(x.job.receipts.map(r=>r.task),[1,4]);
 assert.deepEqual(x.job.completed,[4]);
});

test('confirmed timeout retains dependency bodies, reuses healthy model and resumes without replay',async t=>{
 const f=await rig(t,(a,n)=>{
  if(n===1)return {error:'timeout',usage};
  if(a.task.target==='task3.md')assert.equal(a.task.dependencies[0].content,'offline test');
  return ok;
 });
 const x=await run(f,[item(1),item(2),item(3,[1])],{1:codex,2:codex,3:codex});
 assert.equal(x.job.taskStates[1].reasonCode,'timeout_retryable');
 assert.deepEqual(x.job.completed,[2]);assert.deepEqual(x.job.reconcile,[]);
 const y=await next(f,x);
 assert.equal(y.job.state,'completed');assert.deepEqual(y.job.receipts.map(r=>r.task),[1,3]);
 assert.equal(y.job.receipts[0].attempt,2);
});

test('unknown freezes only the affected group, operator must reconcile exact plan and rotate nonce',async t=>{
 const f=await rig(t,(_,n)=>n===1?{error:'timeout'}:ok);
 const x=await run(f,[item(1),item(2),item(3)],{1:dsh,2:dsh,3:codex});
 const id=x.preview.planId,callId=id+':1:1';
 assert.equal(x.job.roundState,'reconciliation_required');assert(!x.canStartNextRound);
 assert.equal(x.job.taskStates[1].status,'reconcile_pending');
 assert.deepEqual(x.job.completed,[3]);assert.equal(x.job.tokens,null);
 assert.deepEqual(x.job.receipts.map(r=>r.task),[1,3]);
 assert((await f.ui('state')).budget.blockedGroups.includes('dsh'));
 await f.ui('start_round',ref(x),400);
 for(const action of ['start_round','reconcile_call']){
  const r=await fetch(f.service.origin+'/host',{method:'POST',headers:{Authorization:'Bearer '+f.service.hostToken,
   'Content-Type':'application/json'},body:JSON.stringify({action,...ref(x)})});assert.equal(r.status,403);
 }
 const body={...ref(x),callId,state:'confirmed'};
 for(const extra of [{},{tokens:-1},{tokens:0},{tokens:4.2},{tokens:2,callId:id+':3:1'},{tokens:30,callId:'other:1:1'}])
  await f.ui('reconcile_call',{...body,...extra},400);
 await f.ui('reconcile_call',{...body,tokens:52});
 await f.ui('reconcile_call',{...body,tokens:52},400);
 const y=await f.find(id);
 assert.equal(y.job.tokens,82);assert.equal(y.job.reconcile.length,0);assert(y.canStartNextRound);
 assert.deepEqual((await f.ui('state')).budget.blockedGroups,[]);
 assert.equal((await next(f,y)).job.state,'completed');
});

test('global calls are a hard gate even when another pool and local round budget are available',async t=>{
 const base=temp(t),ledger=openLedger({dir:path.join(base,'ledger'),env:{ROUTELAB_SHARED_CALLS:'1'}});
 const f=await fixture(t,{base,ledger,limits:{maxCalls:1}});
 const x=await run(f,[item(1),item(2)]);
 assert.equal(x.job.taskStates[2].reasonCode,'round_budget');
 assert(!x.canStartNextRound);
 const result=await f.ui('start_round',ref(x),400);
 assert.match(result.error,/共享预算/);assert.equal(f.calls,1);
 assert.equal(saved(f,x.preview.planId).round,1);
});

test('restart verifies output hashes, preserves changed originals, never reuses attempts or approvals',async t=>{
 const base=temp(t);
 const settings={base,limits:{maxCalls:2}};
 const first=await fixture(t,settings);
 const x=await run(first,[item(1),item(2),item(3,[1])]);
 const id=x.preview.planId,dir=path.join(base,'outputs',id);
 assert.deepEqual(x.job.completed,[1,2]);
 assert.equal(x.job.taskStates[3].reasonCode,'round_budget');
 await first.service.close();
 fs.writeFileSync(path.join(dir,'task2.md'),'manual change');
 const f=await rig(t,a=>{
  if(a.task.target==='task3.md')assert.equal(a.task.dependencies[0].content,'offline test');
  return ok;
 },settings);
 const recovered=await f.find(id);
 assert.equal(recovered.source,'recovered');assert.notEqual(recovered.nonce,x.nonce);
 assert.deepEqual(recovered.job.completed,[1]);
 assert.equal(recovered.job.taskStates[2].reasonCode,'artifact_changed');
 assert.equal(f.seen.length,0);
 await f.ui('start_round',ref(x),400);
 const y=await next(f,recovered);
 assert.equal(y.job.state,'completed');
 assert.deepEqual(y.job.receipts.map(r=>r.callId),[id+':2:2',id+':3:1']);
 const backup=fs.readdirSync(dir).find(n=>n.startsWith('.previous-'));
 assert.equal(fs.readFileSync(path.join(dir,backup),'utf8'),'manual change');
});

test('rounds use global attempt IDs beyond 3 and the configured ceiling blocks an extra round',async t=>{
 const f=await rig(t,()=>({error:'timeout',usage}),{limits:{maxRounds:4}});
 let x=await run(f,[item(1)],{1:codex});
 for(let i=2;i<=4;i++){
  x=await next(f,x);
  assert.equal(x.job.round,i);assert.equal(x.job.receipts[0].attempt,i);assert.equal(x.job.rounds.length,i);
 }
 assert(!x.canStartNextRound);await f.ui('start_round',ref(x),400);assert.equal(f.seen.length,4);
});

test('a subscription outage reroutes to another subscription before any metered pool',async t=>{
 let exhausted=false;
 const f=await rig(t,a=>{
  if(a.id==='codex'){exhausted=true;return {error:'quota_exhausted',usage}}
  return ok;
 },{scan:async()=>exhausted?{...await scan(),agy:frame(['gemini-4-neon-high'])}:inventory()});
 const x=await run(f,[item(1)]);
 assert.equal(x.job.state,'completed');
 assert.deepEqual(f.seen.map(c=>c[1]),['codex','agy']);
 assert.equal(x.job.receipts[1].attempt,2);
});

test('metered fallback always waits for a one-attempt operator decision even during a retry',async t=>{
 let exhausted=false;
 const f=await rig(t,a=>{
  if(a.id==='codex'){exhausted=true;return {error:'quota_exhausted',usage}}
  return ok;
 },{scan:async()=>exhausted?scan():inventory()});
 const x=await run(f,[item(1)]);
 assert.equal(x.job.state,'confirmation_required');
 const grant=x.job.decision.grant;
 assert.equal(grant.kind,'fallback_to_ledger_agent');assert.equal(grant.attempt,2);assert.equal(grant.pool,'dsh');
 assert.equal(f.seen.length,1);
 await f.ui('decide',{...ref(x),consent:true,consentOptions:{...grant,attempt:1}},400);
 await f.ui('decide',{...ref(x),consent:true,consentOptions:grant});
 const y=await waitFor(f,x.preview.planId);
 assert.equal(y.job.state,'completed');assert.deepEqual(f.seen.map(c=>c[1]),['codex','dsh']);
 await f.ui('decide',{...ref(x),consent:true,consentOptions:grant},400);
});

test('ledger can try a lower active family once without disabling a healthy family for other tasks',async t=>{
 const f=await rig(t,a=>a.model==='deepseek-v4-pro'?{error:'quota_exhausted',usage}:ok,{
  scan:async()=>{const s=await scan();s.codex=frame([]);s.dsh.models.push('deepseek-v4-pro');return s}
 });
 const x=await run(f,[item(1),item(2)],{1:{...dsh,modelId:'deepseek-v4-pro'},2:dsh});
 assert.equal(x.job.state,'completed');
 assert.deepEqual(f.seen.map(c=>c[2]),['deepseek-v4-pro','deepseek-flash','deepseek-flash']);
});

test('no candidates cannot burn a round, delayed retry survives TTL and a newer peer plan',async t=>{
 let now=Date.now(),available=true;
 const f=await fixture(t,{clock:()=>now,limits:{maxCalls:1},scan:async()=>({
  ...inventory(available?[codex.modelId]:[]),at:new Date(now).toISOString()})});
 const host=await f.peer(),x=await f.run(host,[item(1),item(2)]);
 const id=x.preview.planId;
 await f.run(host,[item(3)]);
 now+=16*60000;available=false;
 await f.ui('start_round',ref(x),400);
 assert.equal(saved(f,id).round,1);
 available=true;
 const y=await next(f,await f.find(id));
 assert.equal(y.job.state,'completed');assert.equal(f.calls,3);
 assert.equal((await host('progress',{planId:id})).state,'completed');
});

test('unknown survives restart and cannot be settled by another plan or by an invalid refund',async t=>{
 const base=temp(t);
 const f=await rig(t,()=>({error:'timeout'}),{base});
 const x=await run(f,[item(1)],{1:dsh});
 const id=x.preview.planId,callId=id+':1:1';
 await f.service.close();
 const fresh=await fixture(t,{base,scan});
 const y=await fresh.find(id);
 assert.equal(y.job.roundState,'reconciliation_required');
 const z=await run(fresh,[item(2)],{1:codex});
 await fresh.ui('reconcile_call',{...ref(z),callId,state:'not_submitted'},400);
 await fresh.ui('reconcile_call',{...ref(y),callId,state:'not_submitted',tokens:10},400);
 await fresh.ui('reconcile_call',{...ref(y),callId,state:'not_submitted'});
 assert.deepEqual((await fresh.ui('state')).budget.blockedGroups,[]);
 const last=await next(fresh,await fresh.find(id));
 assert.equal(last.job.state,'completed');assert.equal(last.job.receipts[0].attempt,2);
});

test('cancel before submission stops immediately and does not consume a later task',async t=>{
 let entered;
 const ready=new Promise(resolve=>{entered=resolve});
 let calls=0;
 const f=await fixture(t,{work:async a=>{
  assert(consume(a.grant,a));calls++;
  if(calls===1){a.onSubmission(false);entered();await new Promise(resolve=>a.signal.addEventListener('abort',resolve,{once:true}));return {error:'cancelled',submitted:false}}
  a.onSubmission(true);return ok;
 }});
 const x=await plan(f,[item(1),item(2)]);
 await f.ui('confirm',{...ref(x),consent:true});await ready;
 await f.ui('cancel',ref(x));
 const y=await waitFor(f,x.preview.planId);
 assert.equal(y.job.state,'cancelled');assert.equal(y.job.taskStates[1].reasonCode,'cancelled');
 assert.equal(calls,1);
 assert.equal((await next(f,y)).job.state,'completed');
 assert.equal(calls,3);
});

test('workbench reconciles and resumes on explicit clicks, with a usable narrow layout',async t=>{
 let calls=0;
 await withBrowser(t,{work:async a=>{
  assert(consume(a.grant,a));a.onSubmission(true);
  return ++calls===1?{error:'timeout'}:ok;
 }},async({page,service,wait,run:js})=>{
  const x=await run(service,[item(1)]);
  await js('refresh()');
  await wait("!!document.querySelector('.reconcile-call')");
  assert(await js("document.querySelector('.start-round').disabled && document.getElementById('run-queue').disabled"));
  assert.match(await js("document.querySelector('.round-badge').textContent"),/待核对/);
  await page.send('Emulation.setDeviceMetricsOverride',{width:360,height:800,deviceScaleFactor:1,mobile:false});
  assert(await js('document.documentElement.scrollWidth<=innerWidth'));
  await js("document.querySelector('.reconcile-call').click()");
  await wait("document.getElementById('reconcile-dialog').open");
  await js("document.getElementById('reconcile-submit').click()");
  assert.match(await js("document.getElementById('reconcile-error').textContent"),/正整数/);
  await js("document.getElementById('reconcile-tokens').value='42';document.getElementById('reconcile-submit').click()");
  await wait("!document.getElementById('reconcile-dialog').open&&!document.querySelector('.start-round').disabled");
  assert.equal(calls,1);assert.match(await js("document.getElementById('run-queue').title"),/开始第二轮/);
  await js("document.querySelector('.start-round').click()");
  await wait("!!document.querySelector('.round-badge.done')");
  assert.equal(calls,2);assert.equal((await service.find(x.preview.planId)).job.round,2);
 });
});

test('unknown freezes every sibling in a shared group while independent subscriptions can run',async t=>{
 const base=temp(t);
 const ledger=openLedger({dir:path.join(base,'ledger'),poolGroups:{dsh:'account',agy:'account'}});
 const agy={poolId:'agy',modelId:'gemini-4-neon-high'};
 const f=await rig(t,(a,n)=>n===1?{error:'timeout'}:ok,{
  base,ledger,scan:async()=>({...await scan(),agy:frame([agy.modelId])})
 });
 const x=await run(f,[item(1),item(2),item(3)],{1:dsh,2:agy,3:codex});
 assert.deepEqual(x.job.receipts.map(r=>r.pool),['dsh','codex']);
 assert.equal(x.job.taskStates[2].attempt,0);assert.equal(x.job.taskStates[2].reasonCode,'quota_pool_exhausted');
 assert.deepEqual(ledger.view().blockedGroups,['account']);
 assert(ledger.view().blocked.includes('agy'));
 await f.ui('reconcile_call',{...ref(x),callId:x.job.reconcile[0].callId,state:'confirmed',tokens:48});
 assert.deepEqual(ledger.view().blockedGroups,[]);
 const y=await next(f,await f.find(x.preview.planId));
 assert.deepEqual(y.job.receipts.map(r=>r.pool),['dsh','agy']);
});

test('pool cap changes only by operator, no-start preflight and renewed admission',async t=>{
 const f=await rig(t,()=>ok,{limits:{maxCalls:1},scan:async()=>({...await scan(),codex:frame([])})});
 const x=await run(f,[item(1),item(2)],{1:dsh,2:dsh});
 await f.ui('set_pool_cap',{pool:'dsh',tokens:1000});
 const id=x.preview.planId,noBudget=await f.find(id);
 assert.equal(noBudget.canStartNextRound,false);assert.match(noBudget.job.nextRoundBlock,/暂无可用候选/);
 await f.ui('start_round',ref(noBudget),400);
 assert.equal(saved(f,id).round,1);assert.equal(f.seen.length,1);
 await f.ui('set_pool_cap',{pool:'dsh',tokens:100000});
 const ready=await f.find(id);
 assert(ready.canStartNextRound);
 const pending=await next(f,ready);
 assert.equal(pending.job.state,'confirmation_required');assert.equal(f.seen.length,1);
 const grant=pending.job.decision.grant;
 assert.equal(grant.kind,'fallback_to_ledger_agent');assert.equal(grant.task,2);
 await f.ui('decide',{...ref(pending),consent:true,consentOptions:grant});
 assert.equal((await waitFor(f,id)).job.state,'completed');assert.equal(f.seen.length,2);
});

test('substitutes support a named active model after the preferred pool becomes unavailable',async t=>{
 let blocked=false;
 const f=await rig(t,()=>ok,{limits:{maxCalls:1},scan:async()=>({
  ...inventory(blocked?[]:[codex.modelId],['gemini-4-neon-high'])
 })});
 const agy={poolId:'agy',modelId:'gemini-4-neon-high'};
 const x=await run(f,[item(1),item(2)],{1:codex,2:codex},[agy]);
 blocked=true;
 const y=await next(f,x);
 assert.equal(y.job.state,'completed');assert.equal(y.job.receipts[0].model,agy.modelId);
 assert.deepEqual(saved(f,x.preview.planId).substitutes,[agy]);
});

test('recovery cannot broaden a plan budget or dispatch after a checkpoint was edited',async t=>{
 const base=temp(t);
 const f=await fixture(t,{base,limits:{maxCalls:1}});
 const x=await run(f,[item(1),item(2),item(3)]);
 const id=x.preview.planId;
 await f.service.close();
 const g=await fixture(t,{base,limits:{maxCalls:4}});
 const y=await next(g,await g.find(id));
 assert.equal(g.calls,1);assert.equal(y.job.roundState,'round_done');assert.equal(y.job.limits.maxCalls,1);
 const doc=saved(g,id);
 doc.tasks[2].text='unexpected';
 fs.writeFileSync(path.join(base,'outputs',id,'job-state.json'),JSON.stringify(doc));
 await g.ui('start_round',ref(y),400);assert.equal(g.calls,1);
});

test('recovery of a bundle uses the verified files as input and restores a missing single result',async t=>{
 const base=temp(t),options={base,limits:{maxCalls:2}};
 const files={'index.html':'<main>Test</main>','app.js':'let x=1;','style.css':'body{}'};
 const f=await rig(t,a=>a.task.files?{usage,content:JSON.stringify(files)}:ok,options);
 const x=await run(f,[{...item(1),format:'web'},item(2),item(3,[1])],{1:codex,2:codex,3:codex});
 const id=x.preview.planId;
 assert.deepEqual(x.job.completed,[1,2]);await f.service.close();
 fs.unlinkSync(path.join(base,'outputs',id,'task2.md'));
 const g=await rig(t,a=>{
  if(a.task.target==='task3.md')assert.deepEqual(JSON.parse(a.task.dependencies[0].content),files);
  return ok;
 },options);
 const ready=await g.find(id);
 assert.deepEqual(ready.job.completed,[1]);
 const y=await next(g,ready);
 assert.equal(y.job.state,'completed');assert.deepEqual(g.seen.map(c=>c[0]),['task2.md','task3.md']);
});

test('expanded task 7 keeps its original number, dependencies and receipt key after a restart',async t=>{
 const base=temp(t),opts={base,ledger:openLedger({dir:path.join(base,'ledger'),env:{ROUTELAB_POOL_CALLS:'20',ROUTELAB_POOL_TOKENS:'400000'}})};
 const first=await fixture(t,opts);
 const p=await plan(first,[item(1),item(2,[1])]);
 const id=p.preview.planId;
 await first.ui('split_task',{...ref(p),task:1,subTasks:Array.from({length:6},(_,i)=>({text:'子任务 '+i}))});
 const split=await first.find(id);
 assert.equal(split.tasks.length,7);
 await first.ui('confirm',{...ref(split),consent:true});
 const x=await waitFor(first,id);
 assert.deepEqual(x.job.completed,[1,2,3,4]);await first.service.close();
 const f=await rig(t,a=>{
  if(a.task.target==='task7.md')assert.equal(a.task.dependencies.length,6);
  return ok;
 },{...opts,scan:async()=>inventory()});
 const y=await next(f,await f.find(id));
 assert.equal(y.job.state,'completed');assert.deepEqual(y.job.receipts.map(r=>r.task),[5,6,7]);
 assert.equal(y.job.receipts.at(-1).callId,id+':7:1');
});

test('confirmed timeout, then near-redline reapproval is scoped to the next attempt',async t=>{
 let remaining=80;
 const f=await rig(t,(a,n)=>n===1?{error:'timeout',usage}:ok,{
  scan:async()=>({...inventory(),codex:frame([codex.modelId],remaining)})
 });
 const first=await run(f,[item(1)]);
 // 5% is insufficient even without a guard. Leave exactly three points above the quoted hold.
 remaining=5;
 await f.ui('start_round',ref(first),400);
 assert.equal(f.seen.length,1);
 remaining=Math.ceil(first.job.receipts[0].reservedTokens/2000)+3;
 const pending=await next(f,first);
 assert.equal(pending.job.state,'confirmation_required');assert.equal(f.seen.length,1);
 const grant=pending.job.decision.grant;
 assert.equal(grant.kind,'near_redline');assert.equal(grant.attempt,2);
 await f.ui('decide',{...ref(pending),consent:true,consentOptions:grant});
 assert.equal((await waitFor(f,first.preview.planId)).job.state,'completed');assert.equal(f.seen.length,2);
});

test('only confirmed files are recoverable after a crash between a ledger reservation and the next checkpoint',async t=>{
 const base=temp(t),ledger=openLedger({dir:path.join(base,'ledger')});
 const first=await fixture(t,{base,ledger,limits:{maxCalls:1}});
 const x=await run(first,[item(1),item(2)]);
 const id=x.preview.planId,doc=saved(first,id);
 await first.service.close();
 const callId=id+':2:1';
 assert.equal(ledger.reserve({id:callId,pool:'codex',tokens:18000,estimate:18000}),'reserved');
 ledger.submit(callId,{id:'codex'});ledger.settle(callId,'unknown');
 doc.roundState='running';doc.state='running';doc.rounds=[];doc.taskStates[2]={status:'pending',attempt:0};
 fs.writeFileSync(path.join(base,'outputs',id,'job-state.json'),JSON.stringify(doc));
 const f=await fixture(t,{base,ledger});
 const recovered=await f.find(id);
 assert.equal(f.calls,0);assert.equal(recovered.job.roundState,'reconciliation_required');
 assert.equal(recovered.job.reconcile[0].callId,callId);assert.equal(recovered.job.taskStates[2].attempt,1);
 await f.ui('reconcile_call',{...ref(recovered),callId,state:'confirmed',tokens:45});
 const done=await next(f,await f.find(id));
 assert.deepEqual(done.job.receipts.map(r=>r.callId),[id+':2:2']);
});

test('unassigned tail tasks name the exhausted subscription when the preview ran out of headroom',async t=>{
 let count=0;
 const f=await rig(t,()=>{count++;return {...ok,usage:{input:14000,output:2000,total:16000}}},{
  limits:{maxCalls:4,stopAfterTokens:80000,maxRounds:3},
  scan:async()=>({...inventory(),codex:frame([codex.modelId],[24,16,0][Math.min(count,2)])})
 });
 const paused=await run(f,[1,2,3,4].map(n=>item(n)));
 assert.deepEqual(paused.job.completed,[1,2]);
 assert.equal(paused.recommended[3].poolId,null);
 assert.deepEqual(paused.job.pendingNextRound.map(p=>[p.task,p.pool,p.reasonCode]),
  [3,4].map(n=>[n,'codex','quota_subscription_exhausted']));
 assert.equal(count,2);
});

test('a tiny call coinciding with a quota cliff cannot strand the next round',async t=>{
 let restored=false,count=0;
 const f=await rig(t,()=>{count++;return ok},{
  scan:async()=>({...inventory(),codex:frame([codex.modelId],count>=2&&!restored?0:80)})
 });
 const paused=await run(f,[1,2,3,4].map(n=>item(n)));
 const id=paused.preview.planId;
 assert.deepEqual(paused.job.completed,[1,2]);
 assert.equal(paused.canStartNextRound,false);
 assert.equal(count,2);
 const reopen=()=>openLedger({dir:path.join(f.base,'ledger'),env:{}});
 assert.deepEqual(reopen().view().quotaBurnMedians,{});
 assert.equal(reopen().planCalls(id).length,2);
 restored=true;
 await f.ui('scan');
 const ready=await f.find(id);
 assert.equal(ready.canStartNextRound,true);
 assert.equal(count,2);
 const final=await next(f,ready);
 assert.equal(final.job.state,'completed');
 assert.deepEqual(saved(f,id).rounds.map(r=>r.done),[[1,2],[3,4]]);
 assert.deepEqual(f.seen.map(c=>c[0]),['task1.md','task2.md','task3.md','task4.md']);
});

test('quota learning rejects tiny and clipped observations before taking the last seven per window',t=>{
 const dir=temp(t),ledger=openLedger({dir,env:{}});
 const key='codex|'+codex.modelId;
 const sample=(tokens,delta5h,delta7d)=>{
  const r=ledger.recordQuotaSample({id:require('node:crypto').randomUUID()+':1:1',
   pool:'codex',familyId:codex.modelId,tokens,delta5h,delta7d});
  assert.equal(r.recorded,true); // the audit trail still contains the original observation
 };
 const rates=()=>require('../routing-kernel.cjs').dispatchSnapshot({
  telemetry:inventory(),ledgerView:openLedger({dir,env:{}}).view(),enabledPools:new Set(['codex'])
 }).quotaBurnMedians;
 sample(1000,80,null);
 assert.deepEqual(rates(),{});
 sample(10000,2,null);
 assert.deepEqual(rates(),{});
 sample(10000,4,null);
 for(let i=0;i<8;i++)sample(499,1,1);
 assert.deepEqual(rates()[key],{pct5hPer10k:4,pct7dPer10k:null,samples:3});
 for(const delta of [0.1,0.3,0.2])sample(500,80,delta);
 assert.deepEqual(rates()[key],{pct5hPer10k:4,pct7dPer10k:4,samples:3});
 const {report}=require('../feedback-export.cjs').exportFeedbackToDir({ledgerDir:dir,localDetails:true});
 const row=report.quotaBurn.rows[0];
 assert.deepEqual([row.samples5h,row.samples7d,row.pct5hPer10k,row.pct7dPer10k],[3,3,4,4]);
});
