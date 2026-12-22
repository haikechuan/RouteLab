'use strict';
// Synthetic six-task dependency graph. No private prompts, live quotas or real provider calls.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {openLedger,consume}=require('../ledger.cjs'),{approve}=require('../approve.cjs');
const {executor}=require('../execution.cjs');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rl-boundaries-'));
const now=Date.now;
const parts=[[],[1],[1,2],[2],[4],[3,5]].map((after,i)=>({
 text:'fixture '+i,role:[2,1,1,0,0,2][i],level:[1,2,4].includes(i)?'hard':'normal',format:'txt',after
}));
async function run(restore){
 const planId=randomUUID();
 const ledger=openLedger({dir:path.join(dir,randomUUID()),limits:{calls:6,tokens:160000,apiCents:0},
  env:{ROUTELAB_POOL_CALLS:'6',ROUTELAB_POOL_TOKENS:'160000'}});
 const time=now();
 let index=0;
 const iso=n=>new Date(time+n*60000).toISOString();
 const frame=(ok,reset)=>({state:ok?'ok':'blocked',windows:[{remaining:ok?90:0,minutes:300,reset:iso(reset)},
  {remaining:90,minutes:10080,reset:iso(3000)}]});
 const scan=async()=>{
  Date.now=()=>time+index*60000;
  return {at:iso(index),codex:{...frame(index>=5&&restore,index>=5?305:4.8),models:['gpt-sol']},
   agy:{...frame(index!==5||!restore,index>=2?302:1.5),models:['gemini-medium','gemini-high'],capabilities:{model:true,structured:true}},
   ds:{state:'noKey',models:[]}};
 };
 const runner=executor({dir,ledger,scan,limits:{maxCalls:6,stopAfterTokens:160000},work:async args=>{
  assert(consume(args.grant,args));
  assert.equal(args.task.dependencies.length,parts[index].after.length);
  index++;
  return {content:'fixture',usage:{total:100+index}};
 }});
 try{
  approve(dir,planId);runner.begin(planId,{parts});await runner.wait();
  const job=runner.status(planId);
  assert.equal(job.state,'completed');assert.equal(index,6);
  assert.deepEqual(job.completed,[1,2,3,4,5,6]);
  assert.deepEqual(job.receipts.flatMap(r=>r.resetBoundaries.map(w=>[r.task,w.pool])),[[2,'agy'],[5,'codex']]);
  assert.equal(job.decisions[2].resetBoundaries[0].pool,'agy');
  assert.equal(job.decisions[5].resetBoundaries[0].pool,'codex');
  assert.equal(job.receipts[5].pool,restore?'codex':'agy');
  assert.equal(job.shared.spent.tokens,621);
  assert.equal(job.shared.held.calls,0);
 }finally{Date.now=now}
}
async function underestimated(){
 const ledger=openLedger({dir:path.join(dir,randomUUID()),limits:{calls:4,tokens:80000,apiCents:0}});
 const scan=async()=>({at:new Date().toISOString(),codex:{state:'missing',models:[],windows:[]},
  agy:{state:'ok',windows:[300,10080].map(minutes=>({minutes,remaining:90,reset:null})),
   models:['gemini-medium'],capabilities:{model:true,structured:true}},ds:{state:'noKey',models:[]}});
 const request={parts:[parts[0]]};
 const run=async()=>{
  const runner=executor({dir,ledger,scan,work:async()=>({usage:{total:50000},content:'fixture'})});
  const id=randomUUID();approve(dir,id);runner.begin(id,request);await runner.wait();return runner.status(id);
 };
 const job=await run();
 assert.equal(job.receipts[0].reservedTokens,15000);assert.equal(job.receipts[0].overReservation,35000);
 assert.equal(ledger.view().floors.agy[15000],50000);
 assert.equal((await run()).state,'budget_stop');
 assert.equal(ledger.view().spent.calls,1);
 const R=require('../router.js');
 const st=R.init();st.parts=[parts[0],parts[0]];st.pools.ds.enabled=false;st.pools.codex.enabled=false;
 st.executionBudget={calls:4,tokens:60000,floors:{agy:{15000:50000}}};
 const planned=R.plan(st);assert.equal(planned.paused,1);
 const t=require('../telemetry.cjs');
 const caps=t.agyCapabilities('--model X --effort (low|high|xhigh)','1.6.0');
 const model='gemini-fixture-xhigh',row={id:'agy',level:'normal'};
 st.pools.agy.models=[model];st.telemetry={agy:{models:[model],capabilities:caps}};
 assert.equal(R.recommend(st,row,{automatic:true}).effort,'xhigh');
 caps.xhigh=false;assert.equal(R.recommend(st,row,{automatic:true}).effort,null);
 assert.throws(()=>require('../workers.cjs').invocation('codex',model,'fixture','xhigh'));
}
run(false).then(()=>run(true)).then(underestimated).then(()=>console.log('Six tasks · reset while tasks 2 / 5 were running; rechecked before 3 / 6; tested both retaining and switching.'))
 .finally(()=>fs.rmSync(dir,{recursive:true,force:true}));
