'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {setTimeout:delay}=require('node:timers/promises');
const {fixture,temp,task,inventory,frame}=require('./support.cjs');
const {consume,openLedger}=require('../ledger.cjs');
const {withBrowser}=require('./browser.cjs');
const E=require('../execution.cjs'),W=require('../workers.cjs'),T=require('../telemetry.cjs');
const {buildPoolStatusSnapshot}=require('../pool-status.cjs');
const {launcher}=require('../local-server.cjs');

const mcodeScan=async()=>({
 ...inventory(['gpt-6.2-sol','gpt-6-luna'],['gemini-4-neon-high']),
 mcode:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['MiniMax-M3.1-Flash','MiniMax-M4'],version:'0.9.5',capabilities:{structured:true}},
 dsh:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash'],version:'1.0.0',capabilities:{structured:true}}
});
const usage={input:400,output:200,total:600};
const ref=x=>({id:x.preview.planId,nonce:x.nonce});
const saved=(f,id)=>JSON.parse(fs.readFileSync(path.join(f.base,'outputs',id,'job-state.json'),'utf8'));
function waitSettled(f,id){
 return (async()=>{
  for(let i=0;i<200;i++){
   const x=await f.find(id);
   if(x?.job&&x.job.state!=='running')return x;
   await delay(10);
  }
  throw Error('job did not settle');
 })();
}
async function hostForbid(f,action){
 const res=await fetch(f.service.origin+'/host',{
  method:'POST',
  headers:{Origin:f.service.origin,Authorization:'Bearer '+f.service.hostToken,'Content-Type':'application/json'},
  body:JSON.stringify({action})
 });
 const body=await res.json();
 assert.equal(res.status,403,action);
 assert.equal(body.code,'HOST_APPROVAL_FORBIDDEN',action);
}

test('D1 + D2: prompt warns against double escaping, format_error preserves userOverride for same-round retry, and lexer-aware repair fixes literal \\n',async t=>{
 // Prompt warns both single-file and multi-file modes
 const {spawnSync}=require('node:child_process');
 const promptCheck=spawnSync(process.execPath,['-e',
  "const cp=require('node:child_process'),{EventEmitter}=require('node:events'),{PassThrough}=require('node:stream'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');"+
  "const T=require('./telemetry.cjs'),P=require('./probes.cjs'),L=require('./ledger.cjs');"+
  "T.inventory=()=>({paths:{codex:'fixture'}});P.resolveCli=()=>({file:'fixture',args:[]});"+
  "let seen='';cp.spawn=()=>{const stdin=new PassThrough();const c=Object.assign(new EventEmitter(),{kill(){},stdin,stdout:new PassThrough(),stderr:new PassThrough()});const oe=stdin.end.bind(stdin);stdin.end=(ch,...r)=>{if(ch)seen+=String(ch);return oe(ch,...r)};queueMicrotask(()=>{c.emit('spawn');c.stdout.write(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'{\"content\":\"const x=1;\"}'}})+'\\n'+JSON.stringify({type:'turn.completed',usage:{input_tokens:3,output_tokens:2}}));c.emit('close',0)});return c};"+
  "const W=require('./workers.cjs');const d=fs.mkdtempSync(path.join(os.tmpdir(),'rl-p-'));const l=L.openLedger({dir:d,env:{}});const id=require('node:crypto').randomUUID()+':1:1';const tk={target:'task1.js',request:'demo'};"+
  "l.reserve({id,pool:'codex',tokens:5000});const g=l.submit(id,{id:'codex',model:'gpt-6.2-sol',effort:'low',task:tk});"+
  "W.work({id:'codex',model:'gpt-6.2-sol',effort:'low',task:tk,signal:new AbortController().signal,timeoutSeconds:5,grant:g}).then(r=>{fs.rmSync(d,{recursive:true,force:true});console.log(JSON.stringify({err:r.error??null,seen}));});"
 ],{cwd:path.resolve(__dirname,'..'),encoding:'utf8',windowsHide:true});
 assert.equal(promptCheck.status,0,promptCheck.stderr);
 const parsedPrompt=JSON.parse(promptCheck.stdout.trim());
 assert.equal(parsedPrompt.err,null);
 assert.match(parsedPrompt.seen,/单个 \\n/);
 assert.match(parsedPrompt.seen,/禁止双重转义/);

 // D1: userOverride on a low-passProb model retries in the same round after format_error
 let call=0;
 const badJs='function broken( { return 1;';
 const goodJs='class TtlLruCache { constructor() {} }\nmodule.exports = TtlLruCache;\n';
 const f=await fixture(t,{
  scan:mcodeScan,
  limits:{maxCalls:4,timeoutSeconds:60},
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   call++;
   assert.equal(args.id,'mcode');
   assert.equal(args.model,'MiniMax-M3.1-Flash');
   if(call===1)return {usage,content:badJs};
   assert.match(String(args.task.failureSummary||''),/retry_with_schema_hint/);
   return {usage,content:goodJs};
  }
 });
 const {planId}=await f.ui('plan',{tasks:[task('编写带过期机制和并发安全检查的缓存模块',{level:'常规',format:'js'})]});
 const p0=await f.find(planId);
 await f.ui('override_task_model',{...ref(p0),task:1,override:{poolId:'mcode',modelId:'MiniMax-M3.1-Flash'}});
 const p1=await f.find(planId);
 await f.ui('confirm',{...ref(p1),consent:true,...(p1.preview.decision?{consentOptions:p1.preview.decision.grant}:{})});
 const done=await waitSettled(f,planId);
 assert.equal(done.job.state,'completed');
 assert.equal(done.job.round,1);
 assert.equal(call,2);
 assert.equal(done.job.receipts[0].state,'format_error');
 assert.equal(done.job.receipts[1].state,'written');

 // D2: literal \n outside strings/templates/regex/comments is repaired safely and preserves valid '\n'
 let d2Call=0;
 const escapedJs='function foo(x) {\\n  const nl = "\\n";\\n  const tpl = `a\\nb${x + 1}`;\\n  const re = /\\n+/g;\\n  if (!x) return undefined;\\n}\\nmodule.exports = foo;\\n';
 const f2=await fixture(t,{
  scan:mcodeScan,
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   d2Call++;
   if(args.task.target==='task1.js')return {usage,content:escapedJs};
   assert.doesNotMatch(args.task.dependencies[0].content,/\\n  const/);
   new vm.Script(args.task.dependencies[0].content);
   return {usage,content:'ok'};
  }
 });
 const {planId:id2}=await f2.ui('plan',{tasks:[task('写工具模块',{level:'简单',format:'js'}),task('写说明',{level:'简单',format:'md',after:[1]})]});
 const q0=await f2.find(id2);
 await f2.ui('confirm',{...ref(q0),consent:true});
 const d2=await waitSettled(f2,id2);
 assert.equal(d2.job.state,'completed');
 assert.equal(d2.job.receipts[0].repaired,'unescaped_literals');
 const writtenJs=fs.readFileSync(path.join(f2.base,'outputs',id2,'task1.js'),'utf8');
 new vm.Script(writtenJs);
 assert.match(writtenJs,/const nl = "\\n";/);
 assert.match(writtenJs,/const tpl = `a\\nb\$\{x \+ 1\}`;/);
 assert.match(writtenJs,/const re = \/\\n\+\/g;/);
 assert.equal(d2Call,2);
});

test('D3: probe detects native_module_mismatch from better-sqlite3 ABI tag before spawning CLI',async t=>{
 const dir=temp(t);
 const cliDir=path.join(dir,'node_modules','@minimax-ai','code');
 const bindDir=path.join(cliDir,'node_modules','better-sqlite3','build','Release');
 fs.mkdirSync(bindDir,{recursive:true});
 fs.writeFileSync(path.join(cliDir,'cli.js'),'console.log("0.9.5");');
 fs.writeFileSync(path.join(bindDir,'better_sqlite3.node'),Buffer.from('dummy_node_register_module_v999_tag'));
 const shim=path.join(dir,'mcode.cmd');
 fs.writeFileSync(shim,'@echo off\r\n"node" "%~dp0node_modules\\@minimax-ai\\code\\cli.js" %*\r\n');
 let spawned=false;
 const res=await T.readMcode(shim,async()=>{spawned=true;return {ok:true,out:''}},{ROUTELAB_MCODE_LOGIN_CONFIRMED:'1'});
 assert.equal(spawned,false);
 assert.equal(res.state,'native_module_mismatch');
 assert.equal(res.runtimeError,'native_module_mismatch');
 assert.equal(res.cliReady,false);
 const snap=buildPoolStatusSnapshot({telemetry:{at:new Date().toISOString(),codex:{state:'missing',models:[],windows:[]},agy:{state:'missing',models:[],windows:[]},mcode:res,ds:{state:'noKey',models:[]}}});
 assert.equal(snap.mcode.eligible,false);
 assert(snap.mcode.blockers.includes('native_module_mismatch'));
});

test('D4 + D5 + C10: unknown blocks dismiss, orphan unknown reconciles via budget bar, diagnostic prefill stays manual, dismiss persists across restart',async t=>{
 const base=temp(t);
 let call=0;
 const f=await fixture(t,{
  base,
  scan:mcodeScan,
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   call++;
   if(call===1)return {error:'launch',diagnostic:{exitCode:4,timedOut:false,durationMs:120,error:'native_module_mismatch',usagePresent:false,outputPresent:false,stderrSummary:'NODE_MODULE_VERSION 147 vs 137'}};
   if(call===2)return {error:'timeout',diagnostic:{exitCode:null,timedOut:true,durationMs:9000,error:'timeout',usagePresent:false,outputPresent:false,stderrSummary:''}};
   return {usage,content:'ok'};
  }
 });
 // /host must reject all new operator actions
 for(const action of ['reconcile_ledger_call','inspect_call_diagnostic','update_plan_limits','renew_plan'])await hostForbid(f,action);

 const {planId:id1}=await f.ui('plan',{tasks:[task('任务一',{level:'简单'})]});
 const p1=await f.find(id1);
 await f.ui('override_task_model',{...ref(p1),task:1,override:{poolId:'mcode',modelId:'MiniMax-M3.1-Flash'}});
 const p1r=await f.find(id1);
 await f.ui('confirm',{...ref(p1r),consent:true,...(p1r.preview.decision?{consentOptions:p1r.preview.decision.grant}:{})});
 let r1=await waitSettled(f,id1);
 if(r1.job.lifecycleState==='awaiting_grant'){
  await f.ui('decide',{...ref(r1),consent:true,consentOptions:r1.job.decision.grant});
  r1=await waitSettled(f,id1);
 }
 assert.equal(r1.job.roundState,'reconciliation_required');
 const cid1=r1.job.reconcile[0].callId;

 // D4: dismiss blocked while reconciliation_required
 await f.ui('dismiss',ref(r1),400);

 // C10: diagnostic recommends likelyNotSubmitted for native_module_mismatch
 const diag1=await f.ui('inspect_call_diagnostic',{callId:cid1});
 assert.equal(diag1.available,true);
 assert.equal(diag1.recommendation.likelyNotSubmitted,true);

 // Reconcile via plan card, then verify round_done dismiss writes dismissed:true
 await f.ui('reconcile_call',{...ref(r1),callId:cid1,state:'not_submitted'});
 const afterRec1=await f.find(id1);
 assert.equal(afterRec1.job.roundState,'round_done');
 await f.ui('dismiss',ref(afterRec1));
 assert.equal(saved(f,id1).dismissed,true);

 // Create an orphan unknown directly in the ledger (not in queue) + restart server
 const orphanId=require('node:crypto').randomUUID()+':1:1';
 const book=openLedger({dir:path.join(base,'ledger')});
 assert.equal(book.reserve({id:orphanId,pool:'dsh',tokens:5000,estimate:5000}),'reserved');
 book.submit(orphanId,{id:'dsh'});
 book.settle(orphanId,'unknown');

 // Write a timeout diagnostic for the orphan
 const [opId]=orphanId.split(':');
 const diagDir=path.join(base,'diagnostics',opId);
 fs.mkdirSync(diagDir,{recursive:true});
 fs.writeFileSync(path.join(diagDir,'task-1-a1.json'),JSON.stringify({exitCode:null,timedOut:true,durationMs:10000,error:'timeout',usagePresent:false,outputPresent:false,stderrSummary:''}));

 await f.service.close();
 const f2=await fixture(t,{base,scan:mcodeScan});
 // D5: dismissed plan must NOT resurrect after restart
 assert.equal(await f2.find(id1),undefined);

 // C10: timeout diagnostic must NOT recommend not_submitted
 const diag2=await f2.ui('inspect_call_diagnostic',{callId:orphanId});
 assert.equal(diag2.recommendation.likelyNotSubmitted,false);

 // D4: orphan unknown can be reconciled via reconcile_ledger_call
 const st2=await f2.ui('state');
 assert(st2.budget.blockedGroups.includes('dsh'));
 await f2.ui('reconcile_ledger_call',{callId:orphanId,ledgerRevision:st2.budget.revision-1,state:'not_submitted'},400);
 await f2.ui('reconcile_ledger_call',{callId:orphanId,ledgerRevision:st2.budget.revision,state:'not_submitted'});
 assert.deepEqual((await f2.ui('state')).budget.blockedGroups,[]);
});

test('C1 + C2 + C3 + C7 + C8 + C9: default timeout 300s, explicit limit bump, effort override, TTL renew, fixed port & startup log',async t=>{
 assert.equal(E.environment({}).timeoutSeconds,300);

 // C8: fixed port & C9: launcher logs Node + ABI without leaking token
 const logs=[];
 const ui=launcher({origin:'http://127.0.0.1:41234',operatorUrl:'http://127.0.0.1:41234/#SECRET_TOKEN_XYZ',close:()=>{}},{
  autoOpen:false,input:Object.assign(new (require('node:events'))(),{isTTY:false}),
  signals:new (require('node:events'))(),platform:'win32',log:s=>logs.push(s)
 });
 await ui.stop();
 assert.match(logs.join('\n'),new RegExp('Node '+process.version.replace(/\./g,'\\.')));
 assert.match(logs.join('\n'),new RegExp('ABI '+process.versions.modules));
 assert(!logs.join('\n').includes('SECRET_TOKEN_XYZ'));

 let now=Date.now(),seenEffort=null;
 const f=await fixture(t,{
  clock:()=>now,
  scan:async()=>({...await mcodeScan(),at:new Date(now).toISOString()}),
  limits:{maxRounds:2,maxCalls:2,timeoutSeconds:90},
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   seenEffort=args.effort;
   return {usage,content:'ok'};
  }
 });
 // C3: status.pools and state.pools match identically including modelEfforts
 const h=await f.peer();
 await f.ui('scan');
 const st=await f.ui('state'),hs=await h('status');
 assert.deepEqual(hs.pools,st.pools);
 const codexModel=st.pools.codex.models[0];
 assert(st.pools.codex.modelEfforts[codexModel]?.includes('high'),JSON.stringify(st.pools.codex));

 // C7: stable expiresAt & renew_plan
 const {planId}=await f.ui('plan',{tasks:[task('写接口说明',{level:'常规'})]});
 now+=10*60000;
 const mid=await f.find(planId);
 assert(Number.isFinite(mid.expiresAt)&&mid.expiresAt-now<=6*60000&&mid.expiresAt-now>0);
 const renewed=await f.ui('renew_plan',ref(mid));
 assert.equal(renewed.ok,true);
 const afterRenew=await f.find(planId);
 assert.notEqual(afterRenew.nonce,mid.nonce);
 assert(afterRenew.expiresAt-mid.expiresAt>=9*60000);
 assert(afterRenew.expiresAt-now>14*60000);

 // C3: override with explicit effort, reject invalid effort
 await f.ui('override_task_model',{...ref(afterRenew),task:1,override:{poolId:'codex',modelId:codexModel,effort:'bogus'}},400);
 await f.ui('override_task_model',{...ref(afterRenew),task:1,override:{poolId:'codex',modelId:codexModel,effort:'high'}});
 const ov=await f.find(planId);
 assert.equal(ov.overrides[1].effort,'high');
 assert.equal(ov.preview.items[0].routing.effort,'high');

 // C2: explicit limit bump before start
 await f.ui('update_plan_limits',{...ref(ov),limits:{timeoutSeconds:600,maxRounds:5}});
 const bumped=await f.find(planId);
 assert.equal(bumped.preview.limits.timeoutSeconds,600);
 assert.equal(bumped.preview.limits.maxRounds,5);
 await f.ui('confirm',{...ref(bumped),consent:true});
 const done=await waitSettled(f,planId);
 assert.equal(done.job.state,'completed');
 assert.equal(done.job.limits.timeoutSeconds,600);
 assert.equal(seenEffort,'high');

 // C8: fixed port binding via start({ base, port })
 const net=require('node:net');
 const probePort=await new Promise(resolve=>{
  const s=net.createServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p))});
 });
 const fixedSvc=await require('../local-server.cjs').start({base:temp(t),port:probePort,scan:async()=>({...await mcodeScan(),at:new Date().toISOString()})});
 try{assert.equal(fixedSvc.origin,'http://127.0.0.1:'+probePort)}finally{await fixedSvc.close()}

 // C2 multi-round: bump limits on a round_done plan and start_round honors the raised limits
 let multiCall=0;
 const fm=await fixture(t,{
  scan:async()=>({...await mcodeScan(),at:new Date().toISOString()}),
  limits:{maxRounds:2,maxCalls:1,timeoutSeconds:90},
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   multiCall++;
   if(multiCall===1)return {error:'timeout',usage};
   return {usage,content:'ok'};
  }
 });
 const {planId:mid2}=await fm.ui('plan',{tasks:[task('多轮任务一',{level:'简单'}),task('多轮任务二',{level:'简单'})]});
 const mp0=await fm.find(mid2);
 await fm.ui('confirm',{...ref(mp0),consent:true});
 const mr1=await waitSettled(fm,mid2);
 assert.equal(mr1.job.roundState,'round_done');
 await fm.ui('update_plan_limits',{...ref(mr1),limits:{maxCalls:2,timeoutSeconds:420,maxRounds:4}});
 const mr1b=await fm.find(mid2);
 assert.equal(mr1b.job.limits.maxCalls,2);
 assert.equal(mr1b.job.limits.timeoutSeconds,420);
 assert.equal(mr1b.job.limits.maxRounds,4);
 await fm.ui('start_round',ref(mr1b));
 const mr2=await waitSettled(fm,mid2);
 assert.equal(mr2.job.state,'completed');
 assert.equal(mr2.job.limits.timeoutSeconds,420);
 assert.equal(mr2.job.limits.maxCalls,2);

 // C4 + C5 + D6: job-state.json persists sanitized decisions (no grant), rejections, lastError & frozenByTask
 let fcCall=0;
 const ff=await fixture(t,{
  scan:async()=>({...await mcodeScan(),at:new Date().toISOString()}),
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   fcCall++;
   if(fcCall===1)return {error:'timeout'}; // unknown -> freezes dsh group
   return {usage,content:'ok'};
  }
 });
 const {planId:fid}=await ff.ui('plan',{tasks:[task('冻结源任务',{level:'简单'}),task('同组受影响任务',{level:'简单'})]});
 const fp0=await ff.find(fid);
 await ff.ui('override_task_model',{...ref(fp0),task:1,override:{poolId:'dsh',modelId:'deepseek-flash'}});
 const fp1=await ff.find(fid);
 await ff.ui('override_task_model',{...ref(fp1),task:2,override:{poolId:'dsh',modelId:'deepseek-flash'}});
 let fp2=await ff.find(fid);
 await ff.ui('confirm',{...ref(fp2),consent:true,...(fp2.preview.decision?{consentOptions:fp2.preview.decision.grant}:{})});
 let fr=await waitSettled(ff,fid);
 if(fr.job.lifecycleState==='awaiting_grant'){
  await ff.ui('decide',{...ref(fr),consent:true,consentOptions:fr.job.decision.grant});
  fr=await waitSettled(ff,fid);
 }
 assert.equal(fr.job.roundState,'reconciliation_required');
 const diskState=saved(ff,fid);
 assert(Array.isArray(diskState.decisions)&&diskState.decisions.length>0);
 assert(!JSON.stringify(diskState.decisions).includes('"grant"'));
 const t2Def=diskState.pendingNextRound.find(x=>x.task===2);
 assert.equal(t2Def.frozenByTask,1);
 assert.match(t2Def.hint,/任务 1/);
 assert(Array.isArray(t2Def.rejections)&&t2Def.rejections.length>0);
});

test('F1 + D6 + C3 + C4 + C5 + C6 + C10 browser E2E: user_consent decisions never blank page, effort & limits & diag UI work cleanly with zero overflow',t=>{
 let exhausted=false;
 return withBrowser(t,{
  scan:async()=>exhausted?{...inventory([],[]),dsh:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash'],version:'1.0.0',capabilities:{model:true,structured:true}}}:inventory(['gpt-6.2-sol','gpt-6-luna'],[]),
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   if(args.id==='codex'){exhausted=true;return {error:'quota_exhausted',usage}}
   return {usage,content:'ok'};
  }
 },async({page,service,run,wait})=>{
  const {planId}=await service.ui('plan',{tasks:[task('整理数据 1',{level:'简单'})]});
  await run('refresh()');
  await wait("!!document.querySelector('.effort-override-select')");
  // Switch effort via UI dropdown (note: select value may be 'medium' or another available effort)
  await run("(()=>{const e=document.querySelector('.effort-override-select');const opt=[...e.options].find(o=>o.value&&o.value!=='');e.value=opt.value;e.dispatchEvent(new Event('change'))})()");
  await wait("!!state.list[0]?.overrides?.[1]?.effort");

  // Restore auto override so retry after codex exhaustion can fall back to dsh!
  await run("(()=>{const s=document.querySelector('.model-override-select');s.value='__auto__';s.dispatchEvent(new Event('change'))})()");
  await wait("!state.list[0]?.overrides?.[1]");

  // Verify C6: when global limits are null, #budget-bar stays hidden while idle
  assert.equal(await run("document.getElementById('budget-bar').hidden"),true);

  // Run plan: codex exhausted -> awaits fallback decision -> accept consent (adds user_consent without changes!)
  await run("$('run-queue').click()");
  await wait("$('review').open");
  await run("$('send').click()");
  await wait("state.list[0]?.job?.lifecycleState==='awaiting_grant'||state.list[0]?.job?.state==='completed'||state.list[0]?.job?.state==='round_done'");
  const stAfter=await run("state.list[0]?.job");
  assert.equal(stAfter?.lifecycleState,'awaiting_grant',JSON.stringify(stAfter));
  await run("$('run-queue').click()");
  await wait("$('review').open&&$('scope').innerText.includes('追加授权')");
  await run("$('send').click()");
  await wait("state.list[0]?.job?.state==='completed'");
  // F1: page must still render cleanly and have non-empty queue content (no undefined.task crash!)
  const queueText=await run("document.getElementById('queue').innerText");
  assert.match(queueText,/文件已生成|已完成/);
  assert.match(await run("document.getElementById('connection').textContent"),/主脑|未连接/);

  // Zero horizontal overflow across 360 / 768 / 1280 x zoom 1 / 2
  for(const width of [360,768,1280])for(const zoom of [1,2]){
   const viewport=Math.floor(width/zoom);
   await page.send('Emulation.setDeviceMetricsOverride',{width:viewport,height:800,deviceScaleFactor:zoom,mobile:false});
   const overflow=await run('document.documentElement.scrollWidth-innerWidth');
   assert(overflow<=0,'overflow at '+width+'x'+zoom+': '+overflow);
  }
 });
});
