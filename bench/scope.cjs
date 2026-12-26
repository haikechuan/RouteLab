'use strict';
// Filesystem approval and real executor state machine with synthetic scans/work only.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {approve,approveContinue}=require('../approve.cjs');
const {executor}=require('../execution.cjs');
const {openLedger,consume}=require('../ledger.cjs');
const {advise}=require('../bridge.cjs');
const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-scope-'));
const task={text:'helper',role:2,level:'normal',after:[],format:'js'};
const pair={parts:[task,{...task,after:[1]}]},one={parts:[task]};
const ok={content:'const fixture = 1;',usage:{input:500,output:100,total:600}};
const mock=id=>({state:'ok',models:[id==='dsh'?'deepseek-flash':id+'-default'],quotaMode:'ledger',
 cliReady:true,loginState:'operator_confirmed',walletBinding:'unbound',capabilities:{structured:true}});
const frame=()=>({at:new Date().toISOString(),codex:{state:'blocked',models:[],windows:[]},
 agy:{state:'missing',models:[],windows:[]},dsh:mock('dsh'),ds:{state:'noKey',models:[]}});
function fixture({get=frame,answer=()=>ok,limits,env={}}={}){
 const planId=randomUUID(),dir=path.join(root,planId+'-out'),calls=[];
 fs.mkdirSync(dir);
 const ledger=openLedger({dir:path.join(root,planId+'-journal'),env});
 const runner=executor({dir,limits,ledger,scan:async()=>get(),work:async args=>{
  assert(consume(args.grant,args));calls.push(args.id);args.onSubmission(true);return answer(args.id);
 }});
 const status=()=>runner.status(planId);
 const start=async(data=one)=>{
  approve(dir,planId);runner.begin(planId,data);await runner.wait();return status();
 };
 const resume=async()=>{
  approveContinue(dir,planId,status().decision.grant);
  runner.begin(planId);runner.begin(planId);await runner.wait();return status();
 };
 return {dir,ledger,planId,runner,status,start,resume,calls};
}
async function scope(){
 const f=fixture(),{dir,planId,runner}=f;
 assert.throws(()=>approve(dir,planId,{allowLedgerFallback:true}));
 const first=await f.start(pair),grant=first.decision.grant;
 assert.equal(first.state,'confirmation_required');assert.equal(grant.pool,'dsh');
 assert.equal(grant.maxTokens,15000);assert.equal(grant.calls,1);assert.match(first.decision.prompt,/1 次/);
 const other=randomUUID();approve(dir,other);
 assert.throws(()=>runner.begin(other,one),/等待确认/);
 assert.throws(()=>approveContinue(dir,planId,{...grant,planId:other}));
 assert.throws(()=>approveContinue(dir,planId,{...grant,allowLowBalanceContinue:true}));
 const file=path.join(dir,'.continue-'+planId+'-'+grant.decisionId);
 // A stale round cannot match, and a mismatched body cannot advance or consume the job.
 approveContinue(dir,planId,{...grant,decisionId:randomUUID()});
 assert.equal(runner.begin(planId).state,'confirmation_required');
 for(const bad of [{pool:'qoder'},{pool:'opencode'},{task:2},{attempt:2},{calls:2},
   {maxTokens:14999},{expectedTokens:16000},{kind:'near_redline'},{decisionId:randomUUID()},{planId:other},{extra:true}]){
  fs.writeFileSync(file,JSON.stringify({...grant,...bad}),{flag:'wx'});
  assert.throws(()=>runner.begin(planId));
  assert.equal(f.status().decision.decisionId,grant.decisionId);assert.equal(f.calls.length,0);
 }
 const cli=(...args)=>require('node:child_process').spawnSync(process.execPath,[
  path.resolve(__dirname,'../approve.cjs'),dir,planId,...args
 ],{env:require('../probes.cjs').childEnv(),windowsHide:true,timeout:5000});
 assert.equal(cli('--continue','--allow-ledger-fallback').status,1);
 assert.equal(cli('--continue',grant.decisionId,grant.pool,grant.kind,String(grant.task),String(grant.attempt),
  String(grant.maxTokens),String(grant.expectedTokens)).status,0);
 assert.throws(()=>approveContinue(dir,planId,grant));
 const alias=path.join(dir,'alias');fs.linkSync(file,alias);
 assert.throws(()=>runner.begin(planId));fs.unlinkSync(alias);
 const expired=new Date(Date.now()-305000);fs.utimesSync(file,expired,expired);
 assert.throws(()=>runner.begin(planId),/失效/);
 const next=await f.resume();
 assert.deepEqual(f.calls,['dsh']);assert.equal(next.state,'confirmation_required');
 assert.notEqual(next.decision.decisionId,grant.decisionId);assert.equal(next.decision.grant.task,2);
 assert.deepEqual(next.receipts[0].grants,[grant]);
 approveContinue(dir,planId,grant);assert.equal(runner.begin(planId).state,'confirmation_required');
 approveContinue(dir,planId,next.decision.grant);
 const cancelled=runner.cancel(planId);
 assert.equal(cancelled.state,'cancelled');assert(!cancelled.decision);
 assert.equal(runner.begin(planId,one).state,'cancelled');assert.deepEqual(f.calls,['dsh']);
 assert.equal(runner.begin(other,one).state,'running');await runner.wait();
 assert.equal(runner.cancel(other).state,'cancelled');
}
async function changes(){
 for(const id of ['qoder','opencode']){
  let changed=false;
  const f=fixture({get:()=>{
   const t=frame();
   if(changed){delete t.dsh;t[id]=mock(id)}
   return t;
  }});
  await f.start();changed=true;
  const job=await f.resume();assert.equal(job.state,'paused');
  assert.deepEqual(f.calls,[]);assert.equal(f.ledger.view().revision,0);
 }
 const reprice=fixture(),initial=await reprice.start();
 const k=randomUUID()+':1:1';
 assert.equal(reprice.ledger.reserve({id:k,pool:'dsh',tokens:15000,level:'normal'}),'reserved');
 reprice.ledger.submit(k,{id:'dsh'});reprice.ledger.settle(k,'confirmed',21000);
 assert.equal(initial.decision.grant.expectedTokens,15000);
 assert.equal((await reprice.resume()).state,'paused');assert.equal(reprice.calls.length,0);
 const switched=fixture({get:()=>({...frame(),mcode:{...mock('mcode'),models:['MiniMax-M4']}}),answer:()=>({error:'provider_limit',usage:ok.usage})});
 const before=await switched.start();const after=await switched.resume();
 assert.equal(after.state,'confirmation_required');assert.equal(after.decision.grant.attempt,2);
 assert.notEqual(after.decision.pool,before.decision.pool);assert.equal(switched.calls.length,1);
 assert(!after.rechargeReminder);
 for(const limits of [{maxCalls:1},{stopAfterTokens:15000}]){
  const f=fixture({limits});await f.start(pair);const job=await f.resume();
  assert.equal(job.state,'budget_stop');assert(!job.decision);assert.deepEqual(f.calls,['dsh']);
 }
 const capped=fixture({limits:{stopAfterTokens:14500}});
 assert.equal((await capped.start()).state,'budget_stop');assert.equal(capped.calls.length,0);
 // Ten percent remains in this local pool, just above the lower bound for this task.
 const tight=fixture({get:()=>({...frame(),codex:{state:'missing',windows:[],models:[]}}),env:{ROUTELAB_DSH_TOKENS:'100000'}});
 const key=randomUUID()+':1:1';
 assert.equal(tight.ledger.reserve({id:key,pool:'dsh',tokens:90000,level:'hard'}),'reserved');
 tight.ledger.submit(key,{id:'dsh'});tight.ledger.settle(key,'confirmed',90000);
 const swing=await tight.start();
 assert.equal(swing.decision.kind,'borderline_budget');
 assert.equal(swing.decision.reservedTokens,10000);
 assert.equal(swing.decision.estimateBand.expected,15000);
 const actual=await tight.resume();assert.equal(actual.state,'completed');
 assert.equal(actual.receipts[0].reservedTokens,swing.decision.reservedTokens);
 assert(actual.receipts[0].reservedTokens>=swing.decision.estimateBand.low);
 let missing=false;
 const refresh=fixture({get:()=>missing?{...frame(),codex:{state:'missing',windows:[],models:[]}}:frame()});
 await refresh.start(pair);missing=true;
 const pause=await refresh.resume();assert.equal(pause.decision.kind,'fallback_to_ledger_agent');
 assert.equal(refresh.calls.length,1);
 const stacked=fixture({env:{ROUTELAB_DSH_TOKENS:'14500'},get:()=>({...frame(),
  dsh:{...mock('dsh'),walletBinding:'operator_confirmed'},ds:{state:'ok',cents:95,models:[]}})});
 let j=await stacked.start();
 for(const expected of ['borderline_budget','fallback_to_ledger_agent','low_wallet_balance']){
  assert.equal(j.decision.kind,expected);assert.equal(j.decision.grant.maxTokens,14500);
  assert.equal(stacked.calls.length,0);j=await stacked.resume();
 }
 assert.equal(j.state,'completed');assert.equal(j.receipts[0].grants.length,3);
 assert.equal(j.receipts[0].reservedTokens,14500);
}
async function uncertain(){
 for(const error of ['quota_exhausted','provider_limit','authentication','transport','timeout','cancelled','invalid_output']){
  const f=fixture({get:()=>({...frame(),opencode:mock('opencode')}),answer:()=>({error,submitted:true})});
  await f.start();const job=await f.resume();
  assert(job.reconciliationRequired);assert.equal(job.unaccountedCalls,1);assert.equal(job.tokens,null);
  assert.equal(job.rechargeReminder,error==='quota_exhausted');assert.equal(job.state==='exhausted',error==='quota_exhausted');
  assert.equal(job.receipts[0].usageStatus,'unknown');assert.equal(f.calls.length,1);
  assert.equal(f.ledger.view().pending[0].state,'unknown');
  assert.equal(f.runner.begin(f.planId).receipts.length,1);
 }
 // A key from an unrelated account cannot mark DSH exhausted, ready or low.
 const f=fixture(),t={...frame(),ds:{state:'ok',cents:0,models:['deepseek-flash']}};
 const preview=()=>advise(one,{runner:f.runner,telemetry:t,strict:true});
 assert.equal(preview().decision.walletVerified,false);
 t.dsh.loginState='unverified';assert.equal(preview().paused,1);assert(!preview().decision);
}
function waveScope(){
 const {strictWaveGrant}=require('../approve.cjs');
 const batchId=randomUUID(),workflowId=randomUUID(),planId=randomUUID();
 const decisions=['codex','dsh'].map((pool,i)=>({branchId:i+1,grant:{planId,decisionId:randomUUID(),pool,kind:i?'fallback_to_ledger_agent':'near_redline',
  task:i+1,attempt:1,calls:1,maxTokens:500,expectedTokens:500}}));
 const preview={batchId,workflowId,decisions},consents=decisions.map(x=>({...x,workflowId}));
 assert(strictWaveGrant({batchId,consents},preview));
 for(const patch of [{branchId:2},{workflowId:randomUUID()},{grant:{...consents[0].grant,pool:'agy'}}])
  assert.throws(()=>strictWaveGrant({batchId,consents:[{...consents[0],...patch},consents[1]]},preview));
 assert.throws(()=>strictWaveGrant({batchId,consents:[consents[0],consents[0]]},preview));
 assert.throws(()=>strictWaveGrant({batchId:randomUUID(),consents},preview));
}
(async()=>{
 waveScope();await scope();await changes();await uncertain();
 console.log('作用域 · 单次单池、过期/重放、暂停取消、计划防覆盖、叠加确认、未知用量禁止改派通过。');
})().catch(err=>{console.error(err);process.exitCode=1}).finally(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
