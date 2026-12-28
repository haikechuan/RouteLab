'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {fixture,task}=require('./support.cjs'),{lifecycleView}=require('../job-lifecycle.cjs');
const pause=[task(),task('按截图调整页面')];
const bytes=dir=>fs.readdirSync(dir,{recursive:true,withFileTypes:true}).filter(f=>f.isFile()).map(f=>[path.relative(dir,path.join(f.parentPath,f.name)),fs.readFileSync(path.join(f.parentPath,f.name))]);
for(const [a,b] of [['paused','new'],['completed','completed'],['paused','completed']]){
 test('TTL '+a+' then '+b,async t=>{
  let now=Date.now();
  const f=await fixture(t,{clock:()=>now}),host=await f.peer();
  const x=await f.run(host,a==='paused'?pause:[task()]);
  assert.equal(x.job.state,a);
  const id=x.preview.planId,ref={planId:id};
  now+=120000;
  const second=b==='new'?await host('plan',{tasks:[task()]}):(await f.run(host,[task()])).preview;
  const before=await f.find(second.planId),original=bytes(f.base),calls=f.calls;
  const previous=await host('progress',ref);
  assert.equal(previous.state,a);assert.equal(previous.canCancel,false);assert.equal(previous.writtenCount,1);
  assert.equal(previous.lifecycleState,a==='paused'?'paused_terminal':'completed');
  assert.equal((await (await f.peer()).raw('progress',ref)).error.code,-32602);
  now+=14*60000;
  for(const name of ['execute','replan','progress','cancel'])assert.equal((await host.raw(name,ref)).error.code,-32602);
  await f.ui('state');await f.ui('state');await f.ui('draft',{text:'测试'});
  assert.equal(await f.find(id),undefined);
  await f.ui('confirm',{id,nonce:x.nonce,consent:true},400);
  assert.deepEqual(await f.find(second.planId),before);
  assert.equal(f.calls,calls);assert.deepEqual(bytes(f.base),original);
 });
}
test('dismiss invalidates even the owning session',async t=>{
 const f=await fixture(t),h=await f.peer(),a=await f.run(h,pause);
 const id=a.preview.planId,ref={id,nonce:a.nonce};
 await f.ui('cancel',ref,400);await f.ui('decide',{...ref,consent:true},400);
 await f.ui('dismiss',ref);
 assert.equal((await h.raw('progress',{planId:id})).error.code,-32602);
 assert.equal(f.calls,1);
});
test('simultaneous expiry removes both snapshots; classify pause and grant states',async t=>{
 let now=Date.now();
 const f=await fixture(t,{clock:()=>now}),h=await f.peer();
 await f.run(h,pause);await f.run(h,[task()]);
 now+=16*60000;
 assert.equal((await f.ui('state')).list.length,0);
 for(const state of ['paused','budget_stop','missing_usage','timeout','interrupted'])assert.equal(lifecycleView({state}).canCancel,false);
 for(const state of ['budget_stop','confirmation_required'])assert.equal(lifecycleView({state,decision:{grant:{}}}).lifecycleState,'awaiting_grant');
 assert.equal(lifecycleView({state:'running'}).canCancel,true);
});

test('running work cannot be removed even when the queue clock advances',async t=>{
 let now=Date.now(),release,started;
 const ready=new Promise(resolve=>{started=resolve});
 const f=await fixture(t,{clock:()=>now,work:async args=>{
  assert(require('../ledger.cjs').consume(args.grant,args));args.onSubmission(true);
  await new Promise(resolve=>{release=resolve;started()});
  return {usage:{input:11,output:9,total:20},content:'fixture'};
 }});
 const h=await f.peer(),{planId:id}=await h('plan',{tasks:[task()]}),{nonce}=await f.find(id);
 await f.ui('confirm',{id,nonce,consent:true});await ready;
 try{
  now+=16*60000;
  const x=await f.find(id);assert.equal(x.lifecycleState,'running');assert(x.canCancel);
  await f.ui('dismiss',{id,nonce},400);
 }finally{release()}
 const result=await h('progress',{planId:id,waitSeconds:3});
 assert.equal(result.state,'completed');assert.equal(result.writtenCount,1);
});
