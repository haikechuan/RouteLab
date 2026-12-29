'use strict';
// Synthetic accounting only. No provider, account or production journal is needed.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto'),{spawnSync}=require('node:child_process');
const {openLedger,taskBand,consume,PERIOD}=require('../ledger.cjs');
const {executor}=require('../execution.cjs'),{advise}=require('../bridge.cjs');
const {approve}=require('../approve.cjs'),{childEnv}=require('../probes.cjs');
// Failed second reservation must release the first before a worker can start.
{
 const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-joint-'));
 try{
  const b=openLedger({dir:tmp,env:{}}),scope={workflowId:randomUUID(),workflowLimits:{calls:1,tokens:5000}};
  const plan=randomUUID(),pair=['codex','agy'].map((pool,i)=>({...scope,id:plan+':'+(i+1)+':1',pool,tokens:1000}));
  assert.equal(b.reserveWave(pair,0),'denied');
  assert.equal(b.view(scope).workflow.remaining.calls,1);
  assert.equal(b.view().held.calls,0);
  assert.equal(b.view().revision,2);
  assert.equal(b.reserveWave(pair,0),'duplicate');
  assert.throws(()=>b.reserveWave([pair[0],{...pair[1],workflowId:randomUUID()}],2));
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
}
const key=()=>randomUUID()+':1:1',epoch=1780000000000;
if(process.argv[2]==='peer'){
 // A fresh process with no total configured must inherit the active ceiling.
 const b=openLedger({dir:process.argv[3],clock:()=>epoch+100,env:{}});
 assert.deepEqual(b.view().global.remaining,{calls:1,tokens:1700});
 assert.equal(b.reserve({id:key(),pool:'agy',tokens:1701}),'denied');
 const id=key();
 assert.equal(b.reserve({id,pool:'agy',tokens:1700}),'reserved');
 b.submit(id,{id:'agy'});b.settle(id,'confirmed',650);
}else{
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-budget-'));
 main(root).finally(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}));
}
async function main(root){
 let time=epoch;
 const make=(dir,env={})=>openLedger({dir:path.join(root,dir),clock:()=>time,env});
 const env={ROUTELAB_SHARED_CALLS:'2',ROUTELAB_SHARED_TOKENS:'3000',ROUTELAB_CODEX_CALLS:'1'};
 const b=make('gate',env),id=key();
 assert.equal(b.poolIsolated,true);
 assert.equal(b.reserve({id,pool:'codex',tokens:1300,resets:{codex:time+50}}),'reserved');
 b.submit(id,{id:'codex'});b.settle(id,'unknown');
 time+=100;
 const reset=b.view({resets:{codex:time+PERIOD}});
 assert.equal(reset.pools.codex.remaining.tokens,null); // Live subscription has no hardcoded local token cap.
 assert.equal(reset.pools.codex.held.tokens,1300); // Unknown holds survive a reset.
 assert.equal(reset.pools.codex.remaining.calls,0);
 assert.equal(reset.pools.dsh.remaining.tokens,80000);
 assert.equal(reset.pools.codex.resetSource,'official');
 assert.equal(reset.global.until,new Date(epoch+PERIOD).toISOString());
 const peer=spawnSync(process.execPath,[__filename,'peer',path.join(root,'gate')],{
  env:childEnv(),windowsHide:true,timeout:10000});
 assert.equal(peer.status,0,peer.stderr?.toString());
 const loose=make('gate',{ROUTELAB_SHARED_CALLS:'99',ROUTELAB_SHARED_TOKENS:'90000'});
 assert.deepEqual(loose.view().global.remaining,{calls:0,tokens:1050});
 assert.equal(loose.reserve({id:key(),pool:'dsh',tokens:500}),'denied');
 b.settle(id,'confirmed',800,0,true);
 assert.deepEqual(b.view().global.remaining,{calls:0,tokens:1550});
 time=epoch+PERIOD;
 assert.deepEqual(b.view().global.remaining,{calls:2,tokens:3000});
 assert.equal(b.view().pools.agy.spent.tokens,650); // A later local pool keeps its window.
 assert.equal(b.view().pools.codex.spent.tokens,800);
 assert.equal(b.reserve({id:key(),pool:'dsh',tokens:1000}),'reserved');
 const tight=make('gate',{ROUTELAB_SHARED_TOKENS:'2000'});
 assert.equal(tight.reserve({id:key(),pool:'agy',tokens:1000}),'reserved');
 assert.deepEqual(loose.view().global.limits,{calls:2,tokens:2000});
 const counts=make('counts',{ROUTELAB_SHARED_CALLS:'3'});
 assert.equal(counts.reserve({id:key(),pool:'dsh',tokens:70000}),'reserved');
 assert.equal(counts.reserve({id:key(),pool:'agy',tokens:70000}),'reserved');
 assert.deepEqual(counts.view().global.remaining,{calls:1,tokens:null});
 assert.deepEqual(counts.view().overrun,[]);
 const tokens=make('tokens',{ROUTELAB_SHARED_TOKENS:'5000',ROUTELAB_POOL_CALLS:'1'});
 for(const pool of ['dsh','codex','agy','qoder','opencode']){
  assert.equal(tokens.reserve({id:key(),pool,tokens:1000}),'reserved');
 }
 assert.deepEqual(tokens.view().global.remaining,{calls:null,tokens:0});
 assert.equal(make('zero',{ROUTELAB_SHARED_CALLS:'0'}).reserve({id:key(),pool:'dsh',tokens:1000}),'denied');
 const free=make('free');
 assert.deepEqual(free.view().global.remaining,{calls:null,tokens:null});
 assert.equal(free.reserve({id:key(),pool:'dsh',tokens:70000}),'reserved');
 assert.equal(free.reserve({id:key(),pool:'agy',tokens:70000}),'reserved');
 assert.equal(make('free',{ROUTELAB_SHARED_TOKENS:'160000'}).view().global.remaining.tokens,20000);
 const replay=make('over',{ROUTELAB_SHARED_TOKENS:'3000'});
 const unsent=key(),charged=key();
 assert.equal(replay.reserve({id:unsent,pool:'codex',tokens:3000}),'reserved');
 replay.settle(unsent,'not_submitted');
 assert.equal(replay.view().global.remaining.tokens,3000);
 assert.equal(replay.reserve({id:charged,pool:'dsh',tokens:2800}),'reserved');
 replay.submit(charged,{id:'dsh'});replay.settle(charged,'confirmed',3300);
 assert.deepEqual(replay.view().overrun,['tokens']);
 assert.equal(replay.view().pools.codex.remaining.tokens,null);
 assert.equal(replay.reserve({id:key(),pool:'codex',tokens:500}),'denied');
 const raw=taskBand({},'codex','easy',1000,0,283);
 assert.deepEqual([raw.startupTokens,raw.dependencyTokens,raw.outputTokens,raw.expected],[13200,283,250,13733]);
 const hist={'codex:easy':{samples:3,weightedMean:14100,weightedStd:0,p25:14100,p50:14100,p85:14100}};
 assert.equal(taskBand(hist,'codex','easy',1000,0,0).expected,14100);
 assert(taskBand(hist,'codex','easy',1000,0,5000).expected>=18200);
 assert.equal(taskBand(hist,'codex','easy',1000,17000,0).expected,17000);
 await dispatch(root);
 console.log('Budgets · independent windows, shared caps, adapter priors and dependency repricing passed.');
}
async function dispatch(root){
 const scan=async()=>({at:new Date().toISOString(),codex:{state:'missing',models:[],windows:[]},
  agy:{state:'missing',models:[],windows:[]},ds:{state:'noKey',models:[]},
  dsh:{state:'ok',models:['deepseek-flash'],cliReady:true,loginState:'operator_confirmed',capabilities:{structured:true}}});
 const first={text:'helper',role:2,level:'easy',after:[],format:'txt'};
 const parts=[first,{...first,after:[1]}];
 function rig(env,body){
  const dir=fs.mkdtempSync(path.join(root,'test-'));
  const ledger=openLedger({dir:path.join(dir,'ledger'),env});
  const runner=executor({dir,ledger,scan,work:async args=>{
   assert(consume(args.grant,args));
   return {content:body,usage:{input:400,output:100,total:500}};
  }});
  const plan=async()=>advise({parts},{runner,strict:true,telemetry:await scan()});
  const run=async()=>{
   const id=randomUUID();approve(dir,id);runner.begin(id,{parts});await runner.wait();return runner.status(id);
  };
  return {plan,run,ledger};
 }
 const guard=rig({ROUTELAB_DSH_TOKENS:'2600',ROUTELAB_SHARED_TOKENS:'2700'},'fixture');
 const stopped=await guard.plan();
 assert.equal(stopped.paused,2);assert(!stopped.decision);
 assert.equal((await guard.run()).state,'budget_stop');
 assert.equal(guard.ledger.reserve({id:key(),pool:'dsh',tokens:2600,estimate:1500,level:'easy',
  dependencyTokens:0,override:'borderline'}),'denied');
 assert.equal(guard.ledger.view().revision,0);
 const pool=rig({ROUTELAB_DSH_TOKENS:'2600',ROUTELAB_SHARED_TOKENS:'3000'},'fixture');
 const risk=(await pool.plan()).decision;
 assert.equal(risk.kind,'borderline_budget');assert.equal(risk.expectedTokens,2775);
 assert.equal(risk.reservedTokens,2600);
 const env={ROUTELAB_SHARED_TOKENS:'5925'};
 const small=rig(env,'分账ab');
 const preview=await small.plan();
 assert.deepEqual(preview.items.map(x=>x.reservedTokens),[2775,3150]);
 assert.equal(preview.items[1].estimateBand.dependencyTokens,375);
 const done=await small.run();
 assert.equal(done.state,'completed');
 assert.deepEqual(done.receipts.map(x=>x.reservedTokens),[2775,2778]);
 assert.equal(done.receipts[1].estimateBand.dependencyTokens,3);
 const large=rig(env,'分'.repeat(3000));
 const blocked=await large.run();
 assert.equal(blocked.state,'budget_stop');assert(!blocked.decision);
 assert.deepEqual(blocked.completed,[1]);assert.equal(large.ledger.view().revision,3);
}
