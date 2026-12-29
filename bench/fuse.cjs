'use strict';
// V2 fuse tests: per-pool independent windows aligned to official resets, cross-window usage memory,
// borderline swing confirmation, subscription redline -> exhaustion -> ledger fallback,
// low wallet balance recharge reminder, and upstream exhaustion reporting.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {openLedger,consume,PERIOD,estimateBand}=require('../ledger.cjs');
const {approve,approveContinue}=require('../approve.cjs');
const {executor}=require('../execution.cjs');
const {start}=require('../local-server.cjs');
const B=require('../bridge.cjs');

const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-fuse-'));

function dshOk(){
 return {state:'ok',cliReady:true,loginState:'operator_confirmed',walletBinding:'unbound',version:'0.3.0-rc.4',models:['deepseek-flash','deepseek-v4-pro'],quotaMode:'ledger',
  capabilities:{headless:true,json:true,patch:true,model:true,structured:true}};
}
function sub(left,week=left,reset=null){
 return {state:'ok',windows:[{minutes:300,remaining:left,reset},{minutes:10080,remaining:week,reset:null}]};
}

async function testPerPoolWindowsAndResetAlignment(){
 let now=1780000000000;
 const dir=path.join(root,'ledger-pools');
 // Default openLedger (no explicit global limits) runs in poolIsolated mode.
 const book=openLedger({dir,clock:()=>now,env:{}});
 assert.equal(book.poolIsolated,true);
 const codexReset=new Date(now+30*60000).toISOString();
 const agyReset=new Date(now+200*60000).toISOString();
 const resets={codex:codexReset,agy:agyReset};

 const cId=randomUUID()+':1:1';
 assert.equal(book.reserve({id:cId,pool:'codex',tokens:15000,level:'normal',windowUntil:codexReset,resets}),'reserved');
 book.submit(cId,{id:'codex'});book.settle(cId,'confirmed',13500);

 const aId=randomUUID()+':1:1';
 assert.equal(book.reserve({id:aId,pool:'agy',tokens:15000,level:'normal',windowUntil:agyReset,resets}),'reserved');
 book.submit(aId,{id:'agy'});book.settle(aId,'confirmed',60000);

 // Fresh newly joined dsh is completely unblocked even though codex + agy spent 73,500!
 const v1=book.view({resets});
 assert.equal(v1.pools.codex.spent.tokens,13500);
 assert.equal(v1.pools.codex.remaining.tokens,null);
 assert.equal(v1.pools.codex.remaining.calls,null);
 assert.equal(v1.pools.codex.resetSource,'official');
 assert.equal(v1.pools.agy.spent.tokens,60000);
 assert.equal(v1.pools.agy.remaining.tokens,null);
 assert.equal(v1.pools.agy.remaining.calls,null);
 assert.equal(v1.pools.agy.resetSource,'official');
 assert.equal(v1.pools.dsh.remaining.tokens,80000);
 assert.equal(v1.pools.dsh.remaining.calls,null);
 assert.equal(v1.pools.dsh.resetSource,'budget');

 // dsh can reserve 15,000 immediately even though global sum (73,500 + 15,000) > 80,000!
 const dId=randomUUID()+':1:1';
 assert.equal(book.reserve({id:dId,pool:'dsh',tokens:15000,level:'normal',resets}),'reserved');
 book.submit(dId,{id:'dsh'});book.settle(dId,'confirmed',2500);
 assert.equal(book.view({resets}).pools.dsh.remaining.tokens,77500);

 // Advance 35 min: codex crossed its official 5h reset, agy has NOT!
 now+=35*60000;
 const nextCodexReset=new Date(now+295*60000).toISOString();
 const v2=book.view({resets:{codex:nextCodexReset,agy:agyReset}});
 assert.equal(v2.pools.codex.spent.tokens,0);
 assert.equal(v2.pools.codex.remaining.tokens,null);
 assert.equal(v2.pools.agy.spent.tokens,60000);
 assert.equal(v2.pools.agy.remaining.tokens,null);
 assert.equal(v2.pools.dsh.spent.tokens,2500);
 assert.equal(v2.pools.dsh.remaining.tokens,77500);
}

async function testCrossWindowMemoryCalibration(){
 let now=Date.now()-8*PERIOD;
 const dir=path.join(root,'ledger-memory');
 const book=openLedger({dir,clock:()=>now,env:{}});
 // Record 4 synthetic dsh normal runs (~2.5k–3.1k) despite static prior 15,000
 for(const actual of [2400,2800,3100,2900]){
  const id=randomUUID()+':1:1';
  assert.equal(book.reserve({id,pool:'dsh',tokens:15000,estimate:15000,level:'normal'}),'reserved');
  book.submit(id,{id:'dsh'});book.settle(id,'confirmed',actual);
  now+=60000;
 }
 // Record agy outlier spike 52,000 followed by 3 moderate runs across windows
 for(const actual of [52000,22000,24000,23000]){
  now+=PERIOD+60000;
  const id=randomUUID()+':1:1';
  const hold=estimateBand(book.view().memory,'agy','normal',15000).expected;
  assert.equal(book.reserve({id,pool:'agy',tokens:hold,estimate:15000,level:'normal'}),'reserved');
  book.submit(id,{id:'agy'});book.settle(id,'confirmed',actual);
 }
 // Cross 5h window boundary -> agy resets, dsh budget persists, and memory persists!
 now+=PERIOD+60000;
 const v=book.view();
 assert.equal(v.pools.dsh.spent.tokens,11200);
 assert.equal(v.pools.agy.spent.tokens,0);
 assert.equal(v.memory['dsh:normal'].samples,4);
 const dshBand=estimateBand(v.memory,'dsh','normal',15000);
 assert.equal(dshBand.source,'memory');
 assert(dshBand.expected<4000,'dsh should calibrate down from 15k to ~2.8k, got '+dshBand.expected);
 assert(dshBand.low<=dshBand.expected&&dshBand.expected<=dshBand.high);

 // Verify agy spike decayed smoothly instead of permanently pinning at 52k
 const agyBand=estimateBand(v.memory,'agy','normal',15000);
 assert.equal(agyBand.source,'memory');
 assert(agyBand.expected>20000&&agyBand.expected<42000,'agy should decay smoothly, got '+agyBand.expected);

 // With only 6,000 tokens remaining on dsh (11,200 spent + 6,000 remaining = 17,200 budget), calibrated dsh (~2.8k) STILL schedules without blocking on 15k!
 const tightLedger=openLedger({dir,clock:()=>now,env:{ROUTELAB_DSH_TOKENS:'17200'}});
 const scan=async()=>({at:new Date().toISOString(),codex:{state:'missing',models:[],windows:[]},
  agy:{state:'missing',models:[],windows:[]},dsh:dshOk(),ds:{state:'noKey',models:[]}});
 const memOut=path.join(root,'out-mem');
 fs.mkdirSync(memOut,{recursive:true});
 const runner=executor({dir:memOut,ledger:tightLedger,scan,work:async args=>{
  assert(consume(args.grant,args));
  return {content:'const ok = true;',usage:{input:2200,output:500,cached:0,total:2700}};
 }});
 const planData={parts:[{text:'implement parser',role:2,level:'normal',after:[],format:'js'}]};
 const preview=B.advise(planData,{runner,telemetry:await scan(),strict:true});
 assert.equal(preview.paused,0);
 assert.equal(preview.items[0].routing.pool,'dsh');
 assert(preview.items[0].reservedTokens<6000);
 assert.equal(preview.items[0].estimateBand.source,'memory');
 const pid=randomUUID();
 approve(memOut,pid);
 runner.begin(pid,planData);
 await runner.wait();
 assert.equal(runner.status(pid).state,'completed');
}

async function testBorderlineSwingUserDecision(){
 const outDir=path.join(root,'out-borderline');
 fs.mkdirSync(outDir,{recursive:true});
 const ledger=openLedger({dir:path.join(root,'ledger-borderline'),env:{ROUTELAB_DSH_TOKENS:'14465'}});
 const scan=async()=>({at:new Date().toISOString(),codex:{state:'missing',models:[],windows:[]},
  agy:{state:'missing',models:[],windows:[]},dsh:dshOk(),ds:{state:'noKey',models:[]}});
 const runner=executor({dir:outDir,ledger,scan,work:async args=>{
  assert(consume(args.grant,args));
  return {content:'const x = 42;',usage:{input:2400,output:100,cached:0,total:2500}};
 }});
 const planData={parts:[{text:'write helper module',role:2,level:'normal',after:[],format:'js'}]};
 const preview=B.advise(planData,{runner,telemetry:await scan(),strict:true});
 assert.equal(preview.execution.next,'ask_user_confirmation');
 assert.equal(preview.decision.kind,'borderline_budget');
 assert.equal(preview.decision.option,'allowBorderline');
 assert.equal(preview.decision.shortfallTokens,535);

 // Start without allowBorderline -> pauses with confirmation_required
 const pid=randomUUID();
 approve(outDir,pid);
 runner.begin(pid,planData);
 await runner.wait();
 const paused=runner.status(pid);
 assert.equal(paused.state,'confirmation_required');
 assert.equal(paused.decision.kind,'borderline_budget');
 assert.equal(paused.receipts.length,0);

 // User agrees to proceed -> approveContinue with allowBorderline -> succeeds!
 assert.equal(paused.decision.grant.maxTokens,14465);
 approveContinue(outDir,pid,paused.decision.grant);
 runner.begin(pid,planData);
 await runner.wait();
 const done=runner.status(pid);
 assert.equal(done.state,'completed');
 assert.equal(done.tokens,2500);
 assert.equal(done.receipts[0].pool,'dsh');
}

async function testSubscriptionRedlineExhaustionAndFallback(){
 const outDir=path.join(root,'out-fallback');
 fs.mkdirSync(outDir,{recursive:true});
 const ledger=openLedger({dir:path.join(root,'ledger-fallback'),env:{}});
 let agyLeft=10,agyWeek=7;
 const scan=async()=>({
  at:new Date().toISOString(),
  codex:{state:'blocked',models:[],windows:[]},
  agy:{...sub(agyLeft,agyWeek),models:['gemini-medium','gemini-high'],capabilities:{model:true,effort:true,structured:true}},
  dsh:dshOk(),
  ds:{state:'noKey',models:[]}
 });
 let step=0;
 const runner=executor({dir:outDir,ledger,scan,work:async args=>{
  assert(consume(args.grant,args));
  step++;
  if(args.id==='agy'){
   agyLeft=0;agyWeek=0;
   return {content:'const a = 1;',usage:{input:1000,output:200,cached:0,total:1200}};
  }
  return {content:'const b = 2;',usage:{input:900,output:100,cached:0,total:1000}};
 }});
 const parts=[
  {text:'build task 1',role:0,level:'normal',after:[],format:'js'},
  {text:'build task 2',role:2,level:'normal',after:[1],format:'js'}
 ];
 // Step 1: agy at 12% short / 8% week -> projected drops <= 5% -> near_redline asks user!
 const preview=B.advise({parts},{runner,telemetry:await scan(),strict:true});
 assert.equal(preview.execution.next,'ask_user_confirmation');
 assert.equal(preview.decision.kind,'near_redline');
 assert.equal(preview.decision.option,'allowExhaustSubscription');

 // Step 2: user approves exhausting subscription -> Task 1 runs on agy -> agy drops to 0%
 // Before Task 2, all subscriptions are exhausted -> pauses and asks fallback_to_ledger_agent!
 const pid=randomUUID();
 approve(outDir,pid);
 runner.begin(pid,{parts});
 await runner.wait();
 const near=runner.status(pid).decision;
 assert.equal(near.kind,'near_redline');
 approveContinue(outDir,pid,near.grant);runner.begin(pid);await runner.wait();
 const mid=runner.status(pid);
 assert.equal(mid.state,'confirmation_required');
 assert.deepEqual(mid.completed,[1]);
 assert.equal(mid.receipts[0].pool,'agy');
 assert.equal(mid.decision.kind,'fallback_to_ledger_agent');
 assert.equal(mid.decision.option,'allowLedgerFallback');
 assert.equal(mid.decision.walletVerified,false);
 assert.equal(mid.decision.walletUnverified,true);
 assert.match(mid.decision.prompt,/未接入余额查询/);

 // Step 3: user agrees to switch to dsh until completion -> Task 2 runs on dsh -> completed + warning notice!
 approveContinue(outDir,pid,mid.decision.grant);
 runner.begin(pid,{parts});
 await runner.wait();
 const done=runner.status(pid);
 assert.equal(done.state,'completed');
 assert.deepEqual(done.receipts.map(r=>r.pool),['agy','dsh']);
 assert(done.notices.some(n=>n.includes('未接入官方余额查询')));

 // Step 4: when unverified dsh hits upstream quota_exhausted -> returns state 'exhausted'!
 const runnerEx=executor({dir:outDir,ledger,scan,work:async args=>{
  assert(consume(args.grant,args));
  args.onSubmission(true);
  return {error:'quota_exhausted',submitted:true};
 }});
 const pidEx=randomUUID();
 approve(outDir,pidEx);
 runnerEx.begin(pidEx,{parts:[{...parts[1],after:[]}]});
 await runnerEx.wait();
 approveContinue(outDir,pidEx,runnerEx.status(pidEx).decision.grant);runnerEx.begin(pidEx);await runnerEx.wait();
 const exJob=runnerEx.status(pidEx);
 assert(exJob.reconciliationRequired);assert.equal(exJob.receipts.length,1);
 assert.equal(exJob.state,'exhausted');
 assert.equal(exJob.exhausted.pool,'dsh');
 assert.equal(exJob.exhausted.rechargeRequired,true);
 assert.equal(exJob.rechargeReminder,true);
}

async function testLowWalletBalanceAndRechargeReminder(){
 const outDir=path.join(root,'out-wallet');
 fs.mkdirSync(outDir,{recursive:true});
 const ledger=openLedger({dir:path.join(root,'ledger-wallet'),env:{}});
 let cents=150; // ¥1.50 (< ¥2.00 default low balance threshold)
 const scan=async()=>({
  at:new Date().toISOString(),
  codex:{state:'blocked',models:[],windows:[]},
  agy:{...sub(0,0),models:['gemini-medium'],capabilities:{model:true,effort:true,structured:true}},
  dsh:{...dshOk(),walletBinding:'operator_confirmed'},
  ds:{state:'ok',cents,models:['deepseek-flash']}
 });
 const runner=executor({dir:outDir,ledger,scan,work:async args=>{
  assert(consume(args.grant,args));
  return {content:'const w = 1;',usage:{input:800,output:200,cached:0,total:1000}};
 }});
 const planData={parts:[{text:'write util',role:2,level:'normal',after:[],format:'js'}]};

 // First asks fallback_to_ledger_agent showing verified balance ¥1.50
 const p1=B.advise(planData,{runner,telemetry:await scan(),strict:true});
 assert.equal(p1.decision.kind,'fallback_to_ledger_agent');
 assert.equal(p1.decision.walletVerified,true);
 assert.equal(p1.decision.walletCents,150);
 assert.match(p1.decision.prompt,/¥1\.50/);

 // User approves fallback, then low_wallet_balance asks whether to continue with recharge warning
 const pid=randomUUID();
 approve(outDir,pid);
 runner.begin(pid,planData);
 await runner.wait();
 const fallback=runner.status(pid).decision;
 approveContinue(outDir,pid,fallback.grant);runner.begin(pid);await runner.wait();
 const low=runner.status(pid);
 assert.notEqual(fallback.decisionId,low.decision.decisionId);
 assert.equal(low.state,'confirmation_required');
 assert.equal(low.decision.kind,'low_wallet_balance');
 assert.equal(low.decision.option,'allowLowBalanceContinue');
 assert.equal(low.decision.rechargeReminder,true);
 assert.match(low.decision.prompt,/充值/);

 // User agrees to continue -> completes AND attaches rechargeReminder + notice!
 approveContinue(outDir,pid,low.decision.grant);
 runner.begin(pid,planData);
 await runner.wait();
 const done=runner.status(pid);
 assert.equal(done.state,'completed');
 assert.equal(done.rechargeReminder,true);
 assert(done.notices.some(n=>n.includes('充值')));

 // When wallet reaches ¥0.00 -> hard exhausted immediately!
 cents=0;
 const zeroPreview=B.advise(planData,{runner,telemetry:await scan(),strict:true});
 assert.equal(zeroPreview.execution.next,'exhausted');
 assert.equal(zeroPreview.exhausted.reason,'wallet_zero');
 assert.equal(zeroPreview.exhausted.rechargeRequired,true);
}

async function testLocalServerDecideEndpoint(){
 const base=path.join(root,'srv-base');
 fs.mkdirSync(base,{recursive:true});
 let agyLeft=10;
 const scan=async()=>({
  at:new Date().toISOString(),
  codex:{state:'blocked',models:[],windows:[]},
  agy:{...sub(agyLeft,agyLeft),models:['gemini-medium'],capabilities:{model:true,effort:true,structured:true}},
  dsh:dshOk(),
  ds:{state:'noKey',models:[]}
 });
 const work=async args=>{
  assert(consume(args.grant,args));
  if(args.id==='agy')agyLeft=0;
  return {content:'const srv = 1;',usage:{input:500,output:100,cached:0,total:600}};
 };
 const ledger=openLedger({dir:path.join(base,'ledger'),env:{}});
 const service=await start({base,scan,work,ledger});
 const {origin,operatorUrl}=service,auth=operatorUrl.split('#')[1];
 const ui=async(action,body={},expected=200)=>{
  const r=await fetch(origin+'/operator',{method:'POST',headers:{Authorization:'Bearer '+auth,Origin:origin,'Content-Type':'application/json'},
   body:JSON.stringify({action,...body})});
  const x=await r.json();
  assert.equal(r.status,expected,x.error);
  return x;
 };
 try{
  const plan=await ui('plan',{tasks:[
   {text:'task one',role:'前端开发',level:'常规',format:'js',after:[],privacy:'any'},
   {text:'task two',role:'通用编码',level:'常规',format:'js',after:[1],privacy:'any'}
  ]});
  assert.equal(plan.execution.next,'ask_user_confirmation');
  assert.equal(plan.decision.kind,'near_redline');
  const st1=(await ui('state')).list.find(x=>x.preview.planId===plan.planId);
  // Confirm without required consentOptions fails
  await ui('confirm',{id:plan.planId,nonce:st1.nonce,consent:true},400);
  // Confirm with allowExhaustSubscription succeeds
  for(const consentOptions of [{allowExhaustSubscription:true},{...plan.decision.grant,pool:'qoder'},
    {...plan.decision.grant,allowLedgerFallback:true},{...plan.decision.grant,calls:2}])
   await ui('confirm',{id:plan.planId,nonce:st1.nonce,consent:true,consentOptions},400);
  await ui('confirm',{id:plan.planId,nonce:st1.nonce,consent:true,consentOptions:plan.decision.grant});
  // Wait for confirmation_required on fallback_to_ledger_agent
  let mid;
  for(let i=0;i<80;i++){
   const cur=(await ui('state')).list.find(x=>x.preview.planId===plan.planId);
   if(cur?.job?.state==='confirmation_required'){mid=cur;break}
   await new Promise(r=>setTimeout(r,20));
  }
  assert(mid&&mid.job.decision.kind==='fallback_to_ledger_agent');
  // Operator sends decide with allowLedgerFallback
  assert.notEqual(mid.nonce,st1.nonce);
  const request={id:plan.planId,nonce:mid.nonce,consent:true,consentOptions:mid.job.decision.grant};
  await ui('decide',{...request,nonce:st1.nonce},400);
  await ui('decide',{...request,consentOptions:plan.decision.grant},400);
  await ui('decide',{...request,allowBorderline:true},400);
  await ui('decide',request);await ui('decide',request,400);
  let final;
  for(let i=0;i<80;i++){
   const cur=(await ui('state')).list.find(x=>x.preview.planId===plan.planId);
   if(cur?.job?.state==='completed'){final=cur.job;break}
   await new Promise(r=>setTimeout(r,20));
  }
  assert(final&&final.state==='completed');
  assert.deepEqual(final.receipts.map(r=>r.pool),['agy','dsh']);
  // Two new plans on one local peer. A paused plan stays active until explicit cancellation.
  const create=()=>ui('plan',{tasks:[1,2].map(n=>({text:'task '+n,role:'通用编码',level:'常规',format:'js',after:n===2?[1]:[],privacy:'any'}))});
  const next=await create(),other=await create();
  const item=async id=>(await ui('state')).list.find(x=>x.preview.planId===id);
  const confirm=async(p,expected)=>ui('confirm',{id:p.planId,nonce:(await item(p.planId)).nonce,consent:true,consentOptions:p.decision.grant},expected);
  await confirm(next,200);
  let paused;
  for(let i=0;i<80;i++){
   paused=await item(next.planId);
   if(paused.job.state==='confirmation_required')break;
   await new Promise(r=>setTimeout(r,20));
  }
  assert.equal(paused.job.state,'confirmation_required');
  await confirm(other,400);
  const ref={id:next.planId,nonce:paused.nonce};
  assert.equal((await ui('cancel',ref)).state,'cancelled');
  assert.equal((await item(next.planId)).job.state,'cancelled');
  await ui('decide',{...ref,consent:true,consentOptions:paused.job.decision.grant},400);
 }finally{await service.close()}
}

(async()=>{
 await testPerPoolWindowsAndResetAlignment();
 await testCrossWindowMemoryCalibration();
 await testBorderlineSwingUserDecision();
 await testSubscriptionRedlineExhaustionAndFallback();
 await testLowWalletBalanceAndRechargeReminder();
 await testLocalServerDecideEndpoint();
 console.log('V2 保险丝 · 分池独立重置、跨窗用量记忆、摇摆请示、红线耗尽切换本地账本、低余额充值提醒与服务端决策通过。');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
