'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {setTimeout:delay}=require('node:timers/promises');
const {fixture,temp,inventory,task}=require('./support.cjs');
const {withBrowser}=require('./browser.cjs');
const {session}=require('../mcp.cjs');
const {consume,openLedger}=require('../ledger.cjs');
const {executor}=require('../execution.cjs');
const {lifecycleView,NEXT_STEP,computeFailStreak,computeTaskFailStreak,collectArtifacts}=require('../job-lifecycle.cjs');
const {start}=require('../local-server.cjs');

async function waitFor(fn,timeoutMs=4000,stepMs=15){
 const end=Date.now()+timeoutMs;
 while(Date.now()<end){
  const v=await fn();
  if(v)return v;
  await delay(stepMs);
 }
 throw Error('waitFor timeout');
}

test('S1: MCP instructions, tool descriptions, routelab://rules and HARNESS.md enforce closed loop',async t=>{
 // Gateway mode (runner + onPlan)
 const f=await fixture(t),h=await f.peer(false);
 const init=(await h.rpc('initialize',{protocolVersion:'2025-11-25'})).result;
 for(const kw of ['审查','收尾','nextStep','review_outputs','failStreak','不得替用户点确认','禁止生成、代写或重放任何票据']){
  assert(init.instructions.includes(kw),'gateway instructions missing '+kw);
 }
 const {tools}=(await h.rpc('tools/list',{})).result;
 const planTool=tools.find(x=>x.name==='routelab_plan');
 const progTool=tools.find(x=>x.name==='routelab_progress');
 assert(planTool.description.includes('审查')&&planTool.description.includes('nextStep'));
 assert(progTool.description.includes('review_outputs')&&progTool.description.includes('审查'));
 const rules=(await h.rpc('resources/read',{uri:'routelab://rules'})).result.contents[0].text;
 assert(rules.includes('## 主脑职责（拆解—审查—收尾）'));
 for(const step of Object.values(NEXT_STEP))assert(rules.includes('`'+step+'`'),'rules missing '+step);
 const harness=fs.readFileSync(path.join(__dirname,'..','HARNESS.md'),'utf8');
 assert(harness.includes('## 主脑闭环'));
 for(const step of Object.values(NEXT_STEP))assert(harness.includes('`'+step+'`'),'HARNESS missing '+step);

 // Direct --execute mode (runner without onPlan)
 const dir=temp(t);
 const execRunner=executor({dir,ledger:openLedger({dir:path.join(dir,'ledger')}),scan:async()=>inventory()});
 const execDispatch=session({runner:execRunner,live:true,strict:true});
 const execInit=execDispatch({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}}).result;
 for(const kw of ['审查','收尾','nextStep','review_outputs','failStreak'])assert(execInit.instructions.includes(kw));

 // plan_only mode must not mention routelab_progress
 const roDispatch=session({demo:true});
 const roInit=roDispatch({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2025-11-25'}}).result;
 assert(!roInit.instructions.includes('routelab_progress'));
});

test('S2: lifecycleView covers all 8 nextStep states, failStreak, taskFailStreak and artifacts',()=>{
 // await_user_confirm & blocked pre-confirm
 assert.equal(lifecycleView(null).nextStep,NEXT_STEP.AWAIT_USER_CONFIRM);
 assert.equal(lifecycleView(null,{plan:{question:'需要澄清吗？'}}).nextStep,NEXT_STEP.REPORT_BLOCKED);
 assert.equal(lifecycleView(null,{plan:{exhausted:{pool:'codex'}}}).nextStep,NEXT_STEP.REPORT_BLOCKED);
 assert.equal(lifecycleView(null,{plan:{execution:{next:'stop'}}}).nextStep,NEXT_STEP.REPORT_BLOCKED);
 assert.equal(lifecycleView(null,{plan:{execution:{next:'await_confirmation'}}}).nextStep,NEXT_STEP.AWAIT_USER_CONFIRM);

 // running & autoContinuing
 assert.equal(lifecycleView({state:'running'}).nextStep,NEXT_STEP.POLL_PROGRESS);
 const autoView=lifecycleView({state:'round_done',roundState:'round_done',round:1,maxRounds:3,autoContinue:true,autoContinuing:true,pendingNextRound:[{task:2}]});
 assert.equal(autoView.nextStep,NEXT_STEP.POLL_PROGRESS);
 assert(autoView.nextStepText.includes('自动续轮'));

 // relay_decision
 assert.equal(lifecycleView({state:'confirmation_required',decision:{grant:{pool:'dsh'}}}).nextStep,NEXT_STEP.RELAY_DECISION);
 assert.equal(lifecycleView({state:'budget_stop',decision:{grant:{pool:'dsh'}}}).nextStep,NEXT_STEP.RELAY_DECISION);

 // reconcile_required
 assert.equal(lifecycleView({state:'reconciliation_required',roundState:'reconciliation_required',reconcile:[{callId:'x:1:1'}]}).nextStep,NEXT_STEP.RECONCILE_REQUIRED);

 // awaiting_next_round: prompt_next_round vs report_blocked (maxRounds / nextRoundBlock)
 const pnr=lifecycleView({state:'round_done',roundState:'round_done',round:1,maxRounds:3,pendingNextRound:[{task:2}],rounds:[{round:1,done:[1],deferred:[{task:2}]}]});
 assert.equal(pnr.nextStep,NEXT_STEP.PROMPT_NEXT_ROUND);
 assert.equal(pnr.canStartNextRound,true);
 assert.equal(pnr.failStreak,0);

 const pnr2=lifecycleView({state:'round_done',roundState:'round_done',round:2,maxRounds:4,pendingNextRound:[{task:2}],rounds:[{round:1,done:[],deferred:[{task:2}]},{round:2,done:[],deferred:[{task:2}]}]});
 assert.equal(pnr2.nextStep,NEXT_STEP.PROMPT_NEXT_ROUND);
 assert.equal(pnr2.failStreak,2);
 assert(pnr2.nextStepText.includes('二选一'));

 const maxR=lifecycleView({state:'round_done',roundState:'round_done',round:3,maxRounds:3,pendingNextRound:[{task:2}]});
 assert.equal(maxR.canStartNextRound,false);
 assert.equal(maxR.nextStep,NEXT_STEP.REPORT_BLOCKED);
 assert(maxR.nextStepText.includes('轮次上限'));

 const blockedR=lifecycleView({state:'round_done',roundState:'round_done',round:1,maxRounds:3,pendingNextRound:[{task:2}],nextRoundBlock:'暂无可用候选'});
 assert.equal(blockedR.canStartNextRound,false);
 assert.equal(blockedR.nextStep,NEXT_STEP.REPORT_BLOCKED);
 assert(blockedR.nextStepText.includes('暂无可用候选'));

 // completed & review_outputs artifacts (taskStates cross-round vs receipts fallback)
 const outDir=path.join(osTemp(),'out');
 const doneView=lifecycleView({
  state:'completed',completed:[1,2],
  taskStates:{
   1:{status:'done',artifacts:[{file:'task1.js',sha256:'aaa'}],tokens:100,model:'m1',pool:'codex'},
   2:{status:'done',artifacts:[{file:'task2.md',sha256:'bbb'}],tokens:50,model:'m2',pool:'agy'}
  },
  receipts:[{task:2,state:'written',artifacts:[{file:'task2.md',sha256:'bbb'}],usage:{total:50},model:'m2',pool:'agy'}]
 },{outputDir:outDir});
 assert.equal(doneView.nextStep,NEXT_STEP.REVIEW_OUTPUTS);
 assert.equal(doneView.artifacts.length,2);
 assert.equal(doneView.artifacts[0].path,path.join(outDir,'task1.js'));
 assert.equal(doneView.artifacts[1].path,path.join(outDir,'task2.md'));

 const fallback=collectArtifacts({receipts:[{task:1,state:'written',artifacts:[{file:'task1.js',sha256:'ccc'}],usage:{total:40},model:'m1',pool:'codex'}]},outDir);
 assert.equal(fallback.length,1);
 assert.equal(fallback[0].tokens,40);

 // paused_terminal & closed
 assert.equal(lifecycleView({state:'exhausted',exhausted:{pool:'codex'}}).nextStep,NEXT_STEP.REPORT_BLOCKED);
 assert.equal(lifecycleView({state:'cancelled'}).nextStep,NEXT_STEP.CLOSED);

 // failStreak resets on success; taskFailStreak tracks consecutive deferred rounds only
 assert.equal(computeFailStreak({rounds:[{done:[]},{done:[1]},{done:[]},{done:[]}]}),2);
 assert.equal(computeFailStreak({rounds:[{done:[]},{done:[1]}]}),0);
 const tfs=computeTaskFailStreak({
  taskStates:{1:{status:'done'},2:{status:'deferred',attempt:5},3:{status:'deferred',attempt:1}},
  rounds:[
   {round:1,done:[1],deferred:[{task:2},{task:3}]},
   {round:2,done:[],deferred:[{task:2}]},
   {round:3,done:[],deferred:[{task:2},{task:3}]}
  ]
 });
 assert.deepEqual(tfs,{2:3,3:1});
});
function osTemp(){return require('node:os').tmpdir()}

test('S2: progress on unconfirmed plan returns await_user_confirm; unknown/cross-session returns -32602',async t=>{
 const f=await fixture(t),h=await f.peer(),other=await f.peer();
 const plan=await h('plan',{tasks:[task('写说明文档',{format:'md'})]});
 const st=await h('progress',{planId:plan.planId});
 assert.equal(st.state,'awaiting_confirmation');
 assert.equal(st.executed,false);
 assert.equal(st.nextStep,NEXT_STEP.AWAIT_USER_CONFIRM);
 assert(st.userAction&&st.console?.url);
 assert.equal((await h.raw('progress',{planId:'00000000-0000-4000-8000-000000000000'})).error.code,-32602);
 assert.equal((await other.raw('progress',{planId:plan.planId})).error.code,-32602);
});

test('S2: multi-round completed collects all artifacts and exposes e29d4936-like logic bug for review',async t=>{
 const buggyCode=`class TtlLruCache {
  constructor() { this.m = new Map(); }
  set(k, v) { this.m.set(k, { value: v, expiresAt: Date.now() + 1000 }); }
  get(k) { return this.m.get(k); }
}
module.exports = { TtlLruCache };`;
 const f=await fixture(t,{
  limits:{maxCalls:1,maxRounds:3,timeoutSeconds:60,stopAfterTokens:80000,switchAfterTokens:24000,apiCents:0},
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   return {usage:{input:20,output:10,total:30},content:args.task.target==='task1.js'?buggyCode:'# 说明文档\n已生成。'};
  }
 });
 const h=await f.peer();
 const {planId:id}=await h('plan',{tasks:[task('实现 TtlLruCache',{format:'js'}),task('编写说明文档',{format:'md',after:[1]})]});
 const {nonce}=await f.find(id);
 await f.ui('confirm',{id,nonce,consent:true});
 const r1=await waitFor(async()=>{const x=await f.find(id);return x.job?.roundState==='round_done'?x:null});
 assert.equal(r1.job.nextStep,NEXT_STEP.PROMPT_NEXT_ROUND);
 assert.equal(r1.job.artifacts.length,1);
 await f.ui('start_round',{id,nonce:r1.nonce});
 const done=await waitFor(async()=>{const x=await f.find(id);return x.job?.state==='completed'?x:null});
 const prog=await h('progress',{planId:id});
 assert.equal(prog.nextStep,NEXT_STEP.REVIEW_OUTPUTS);
 assert.equal(prog.outputDir,path.join(f.base,'outputs',id));
 assert.equal(prog.artifacts.length,2);
 assert.deepEqual(prog.artifacts.map(a=>a.file),['task1.js','task2.md']);
 assert.equal(prog.artifacts[0].path,path.join(prog.outputDir,'task1.js'));
 // Reproduce e29d4936 review check: syntax valid (basic_format passed), runtime assertion catches bug
 const src=fs.readFileSync(prog.artifacts[0].path,'utf8');
 const mod={exports:{}};
 vm.runInNewContext(src,{module:mod,exports:mod.exports,Date,Map});
 const cache=new mod.exports.TtlLruCache();
 cache.set('a',42);
 assert.notEqual(cache.get('a'),42);
 assert.deepEqual(cache.get('a').value,42);
});

test('S3: security boundaries reject autoContinue on MCP, /host, consentOptions and non-boolean',async t=>{
 const f=await fixture(t),h=await f.peer();
 const plan=await h('plan',{tasks:[task('写任务一',{format:'md'})]});
 const x=await f.find(plan.planId);
 // MCP rejects extra arg
 await assert.rejects(()=>h('execute',{planId:plan.planId,autoContinue:true}));
 // /host rejects confirm
 const hr=await fetch(f.service.origin+'/host',{method:'POST',headers:{Authorization:'Bearer '+f.service.hostToken,'Content-Type':'application/json'},body:JSON.stringify({action:'confirm',id:plan.planId,nonce:x.nonce,consent:true,autoContinue:true})});
 assert.equal(hr.status,403);
 // Non-boolean autoContinue rejected
 await f.ui('confirm',{id:plan.planId,nonce:x.nonce,consent:true,autoContinue:'yes'},400);
 // autoContinue inside consentOptions rejected
 await f.ui('confirm',{id:plan.planId,nonce:x.nonce,consent:true,consentOptions:{autoContinue:true}},400);
 assert.equal(f.calls,0);
});

test('S3: autoContinue completes 2 rounds without manual start_round and records decision',async t=>{
 const f=await fixture(t,{
  limits:{maxCalls:1,maxRounds:3,timeoutSeconds:60,stopAfterTokens:80000,switchAfterTokens:24000,apiCents:0},
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   return {usage:{input:20,output:10,total:30},content:'// '+args.task.target};
  }
 });
 const h=await f.peer();
 const {planId:id}=await h('plan',{tasks:[task('任务一',{format:'js'}),task('任务二',{format:'js',after:[1]})]});
 const {nonce}=await f.find(id);
 await f.ui('confirm',{id,nonce,consent:true,autoContinue:true});
 const done=await waitFor(async()=>{const p=await h('progress',{planId:id});return p.state==='completed'?p:null});
 assert.equal(done.round,2);
 assert.equal(done.nextStep,NEXT_STEP.REVIEW_OUTPUTS);
 assert.equal(done.artifacts.length,2);
 assert(done.decisions.some(d=>d.action==='auto_continue'&&d.round===2));
 const saved=JSON.parse(fs.readFileSync(path.join(f.base,'outputs',id,'job-state.json'),'utf8'));
 assert(saved.decisions.some(d=>d.action==='auto_continue'&&d.round===2));
});

test('S3: autoContinue hard-stops on reconciliation_required',async t=>{
 let count=0;
 const f=await fixture(t,{
  limits:{maxCalls:1,maxRounds:3,timeoutSeconds:60,stopAfterTokens:80000,switchAfterTokens:24000,apiCents:0},
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);count++;
   return {error:'provider_limit',usage:null};
  }
 });
 const h=await f.peer();
 const {planId:id}=await h('plan',{tasks:[task('任务一',{format:'md'}),task('任务二',{format:'md'})]});
 const {nonce}=await f.find(id);
 await f.ui('confirm',{id,nonce,consent:true,autoContinue:true});
 const stopped=await waitFor(async()=>{const p=await h('progress',{planId:id});return p.roundState==='reconciliation_required'?p:null});
 await delay(150);
 const after=await h('progress',{planId:id});
 assert.equal(after.round,1);
 assert.equal(after.nextStep,NEXT_STEP.RECONCILE_REQUIRED);
 assert.equal(count,1);
});

test('S3: autoContinue hard-stops on decision.grant (fallback_to_ledger_agent)',async t=>{
 let roundCalls=0;
 const fakeDsh={state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash','deepseek-v4-pro'],quotaMode:'ledger',capabilities:{model:true,structured:true}};
 const f=await fixture(t,{
  limits:{maxCalls:1,maxRounds:3,timeoutSeconds:60,stopAfterTokens:80000,switchAfterTokens:24000,apiCents:0},
  scan:async()=>{
   const codexRem=roundCalls>=1?0:80;
   return {...inventory(['gpt-6.2-sol'],[],codexRem),codex:{...inventory(['gpt-6.2-sol']).codex,windows:[300,10080].map(minutes=>({minutes,remaining:codexRem,reset:null}))},dsh:fakeDsh};
  },
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);roundCalls++;
   return {usage:{input:20,output:10,total:30},content:'// ok'};
  }
 });
 const h=await f.peer();
 const {planId:id}=await h('plan',{tasks:[task('任务一',{format:'js'}),task('任务二',{format:'js',after:[1]})]});
 const {nonce}=await f.find(id);
 await f.ui('confirm',{id,nonce,consent:true,autoContinue:true});
 const waitGrant=await waitFor(async()=>{
  const p=await h('progress',{planId:id});
  return p.state==='confirmation_required'?p:null;
 });
 assert.equal(waitGrant.nextStep,NEXT_STEP.RELAY_DECISION);
 assert.equal(waitGrant.decision.kind,'fallback_to_ledger_agent');
 assert.equal(roundCalls,1);
});

test('S3: autoContinue hard-stops at maxRounds and reports report_blocked',async t=>{
 const f=await fixture(t,{
  limits:{maxCalls:1,maxRounds:1,timeoutSeconds:60,stopAfterTokens:80000,switchAfterTokens:24000,apiCents:0},
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   return {usage:{input:20,output:10,total:30},content:'// ok'};
  }
 });
 const h=await f.peer();
 const {planId:id}=await h('plan',{tasks:[task('任务一',{format:'js'}),task('任务二',{format:'js'})]});
 const {nonce}=await f.find(id);
 await f.ui('confirm',{id,nonce,consent:true,autoContinue:true});
 const stopped=await waitFor(async()=>{const p=await h('progress',{planId:id});return p.roundState==='round_done'?p:null});
 await delay(150);
 const after=await h('progress',{planId:id});
 assert.equal(after.round,1);
 assert.equal(after.canStartNextRound,false);
 assert.equal(after.nextStep,NEXT_STEP.REPORT_BLOCKED);
 assert(after.nextStepText.includes('轮次上限'));
});

test('S3: cold restart adopt() forces autoContinue off and warns operator',async t=>{
 const base=temp(t);
 const common={
  base,mode:'replay_benchmark',
  limits:{maxCalls:1,maxRounds:3,timeoutSeconds:60,stopAfterTokens:80000,switchAfterTokens:24000,apiCents:0},
  scan:async()=>inventory(),
  work:async args=>{assert(consume(args.grant,args));args.onSubmission(true);return {usage:{input:20,output:10,total:30},content:'// ok'}}
 };
 const s1=await start({...common,limits:{...common.limits,maxRounds:1}});
 const auth1=s1.operatorUrl.split('#')[1];
 const ui1=async(action,body={})=>{
  const r=await fetch(s1.origin+'/operator',{method:'POST',headers:{Origin:s1.origin,Authorization:'Bearer '+auth1,'Content-Type':'application/json'},body:JSON.stringify({action,...body})});
  const j=await r.json();assert.equal(r.status,200,j.error);return j;
 };
 const plan=await ui1('plan',{tasks:[task('任务一',{format:'js'}),task('任务二',{format:'js'})]});
 const st1=(await ui1('state')).list.find(x=>x.preview.planId===plan.planId);
 await ui1('confirm',{id:plan.planId,nonce:st1.nonce,consent:true,autoContinue:true});
 await waitFor(async()=>{const x=(await ui1('state')).list.find(row=>row.preview.planId===plan.planId);return x?.job?.roundState==='round_done'});
 // Simulate saved job-state.json still carrying autoContinue:true & maxRounds:3
 const statePath=path.join(base,'outputs',plan.planId,'job-state.json');
 const saved=JSON.parse(fs.readFileSync(statePath,'utf8'));
 assert.equal(saved.autoContinue,true);
 saved.maxRounds=3;
 fs.writeFileSync(statePath,JSON.stringify(saved));
 await s1.close();

 const s2=await start(common);
 t.after(()=>s2.close());
 const auth2=s2.operatorUrl.split('#')[1];
 const ui2=async(action,body={})=>{
  const r=await fetch(s2.origin+'/operator',{method:'POST',headers:{Origin:s2.origin,Authorization:'Bearer '+auth2,'Content-Type':'application/json'},body:JSON.stringify({action,...body})});
  const j=await r.json();assert.equal(r.status,200,j.error);return j;
 };
 await delay(150);
 const rec=(await ui2('state')).list.find(row=>row.preview.planId===plan.planId);
 assert.equal(rec.job.round,1);
 assert.equal(rec.job.autoContinue,false);
 assert(rec.job.notices.some(n=>n.includes('服务重启后已关闭自动续轮')));
});

test('S3 browser E2E: autoContinue checkbox defaults off, runs 2 rounds, shows badge, zero narrow overflow',t=>withBrowser(t,{
 limits:{maxCalls:1,maxRounds:3,timeoutSeconds:60,stopAfterTokens:80000,switchAfterTokens:24000,apiCents:0},
 work:async args=>{
  assert(consume(args.grant,args));args.onSubmission(true);
  return {usage:{input:20,output:10,total:30},content:'// '+args.task.target};
 }
},async({page,service,run,wait})=>{
 const h=await service.peer();
 const {planId:id}=await h('plan',{tasks:[task('任务一',{format:'js'}),task('任务二',{format:'js',after:[1]})]});
 await run('refresh()');
 await run("$('run-queue').click()");
 await wait("$('review').open");
 assert.equal(await run("$('review-auto-continue').checked"),false);
 // Narrow screen overflow check on review dialog
 await page.send('Emulation.setDeviceMetricsOverride',{width:390,height:800,deviceScaleFactor:1,mobile:false});
 assert(await run("document.documentElement.scrollWidth<=innerWidth && $('review').scrollWidth<=$('review').clientWidth+1"));
 await run("$('review-auto-continue').click()");
 await run("$('send').click()");
 await wait("state.list.find(x=>x.preview.planId==="+JSON.stringify(id)+")?.job?.state==='completed'");
 assert(await run("document.body.innerText.includes('自动续轮')"));
 assert(await run("document.documentElement.scrollWidth<=innerWidth"));
}));
