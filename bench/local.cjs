'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {once}=require('node:events'),{spawn}=require('node:child_process');
const {createInterface}=require('node:readline'),{setTimeout:wait}=require('node:timers/promises');
const {start}=require('../local-server.cjs'),{openLedger,consume}=require('../ledger.cjs');
const base=fs.mkdtempSync(path.join(os.tmpdir(),'rl-host-'));
const env={...require('../probes.cjs').childEnv(),ROUTELAB_HOME:base};
const children=new Set();
const gateway=path.resolve(__dirname,'../gateway.cjs');
const startChild=(args=[])=>{
 const child=spawn(process.execPath,[gateway,...args],{windowsHide:true,cwd:base,env,stdio:['pipe','pipe','pipe']});
 children.add(child);child.once('close',()=>children.delete(child));return child;
};
async function peer(){
 const child=startChild(),lines=createInterface({input:child.stdout})[Symbol.asyncIterator]();
 let n=0;
 async function rpc(method,params){
  child.stdin.write(JSON.stringify({id:++n,jsonrpc:'2.0',method,params})+'\n');
  const msg=JSON.parse((await lines.next()).value);
  assert.equal(msg.id,n);
  if(msg.error||msg.result.isError)throw Error('refused');
  return msg.result;
 }
 await rpc('initialize',{protocolVersion:'2025-11-25'});
 const {tools}=await rpc('tools/list');
 assert(!tools.some(t=>/approve|confirm|shell|spend|resolve/.test(t.name)));
 assert.match(tools.find(t=>t.name==='routelab_plan').description,/routelab_execute/);
 return async(name,args)=>{const x=await rpc('tools/call',{name:'routelab_'+name,arguments:args});return x.structuredContent};
}
const task=(i=0)=>({text:'local fixture '+i,role:'后端开发',level:'常规',after:i?[1]:[],format:'js'});
const timeout=setTimeout(()=>{console.error('broker test timed out');process.exitCode=1;for(const c of children)c.kill()},18000);
async function test(){
 let calls=0,release,probe=0;
 const frame=remaining=>({state:'ok',windows:[300,10080].map(minutes=>({minutes,remaining,reset:null}))});
 const scan=async()=>{
  probe++;
  return {at:new Date().toISOString(),codex:{...frame(calls?0:82),models:['gpt-sol']},
   agy:{...frame(85),models:['gemini-medium'],capabilities:{model:true,structured:true}},
   ds:{state:'noKey',models:[]}};
 };
 const work=async args=>{
  assert(consume(args.grant,args));
  calls++;args.onSubmission(true);
  if(calls===1)await new Promise(resolve=>{release=resolve});
  if(args.task.dependencies.length)assert.equal(args.task.dependencies[0].content,'const f = 1;');
  return {usage:{input:21,output:9,total:30},content:'const f = 1;'};
 };
 const ledger=openLedger({dir:path.join(base,'ledger'),env:{ROUTELAB_SHARED_CALLS:'3',ROUTELAB_SHARED_TOKENS:'60000'}});
 const service=await start({base,scan,work,ledger});
 const {origin,operatorUrl}=service,auth=operatorUrl.split('#')[1];
 async function ui(action,body={},header={},expected=200){
  const r=await fetch(origin+'/operator',{method:'POST',headers:{Authorization:'Bearer '+auth,Origin:origin,'Content-Type':'application/json',...header},
   body:JSON.stringify({action,...body})});
  const x=await r.json();
  assert.equal(r.status,expected,x.error);
  return x;
 }
 const pending=async id=>(await ui('state')).list.find(x=>x.preview.planId===id);
 const confirm=(id,nonce,code)=>ui('confirm',{id,nonce,consent:true},{},code);
 const closed=async id=>{
  for(let i=0;i<120;i++){
   const current=await pending(id);
   if(current?.job&&current.job.state!=='running')return current.job;
   await wait(12);
  }
  throw Error('missing job');
 };
 try{
  await assert.rejects(start({base,scan,work,ledger}));
  for(const file of ['/','/local.js','/local.css']){
   const r=await fetch(origin+file);
   assert.equal(r.status,200);assert(!((await r.text()).includes(auth)));
   assert.match(r.headers.get('Content-Security-Policy'),/frame-ancestors 'none'/);
  }
  await ui('state',{},{Origin:'http://example.invalid'},403);
  await ui('state',{},{Authorization:''},403);
  await ui('state',{},{'Content-Type':'text/plain'},403);
  await ui('confirm',{id:'invalid',consent:true},{},400);
  await ui('resolve',{},{},400);
  assert.equal((await ui('draft',{text:'1+1'}))[0].level,'简单');
  assert.deepEqual((await ui('state')).roles,require('../router.js').roles);
  const draft=await ui('draft',{text:'系统架构设计；对 Diff 做红队审查；回归测试；翻译接口文档'});
  assert.deepEqual(draft.map(t=>t.role),['架构与方案','审查与红队','测试与排错','文档与文案']);
  assert.equal(draft.at(-1).level,'简单');
  const demo=await ui('demo',{tasks:[task()]});
  assert.equal(demo.execution.mode,'plan_only');
  assert.equal((await ui('state')).list.length,0);
  const first=await peer(),second=await peer();
  const plan=await first('plan',{tasks:[task(),task(1)]});
  const ref={planId:plan.planId},id=ref.planId;
  assert.equal(plan.execution.directAgentCalls,false);
  assert(!JSON.stringify(plan).includes(auth));
  await assert.rejects(second('execute',ref));
  await assert.rejects(first('confirm',ref));
  await assert.rejects(first('execute',{...ref,approved:true}));
  await assert.rejects(first('plan',{tasks:[{...task(),command:'agy'}]}));
  assert.equal((await first('execute',ref)).state,'awaiting_confirmation');
  const stale=await pending(id);
  await first('replan',ref);
  await confirm(id,stale.nonce,400);
  assert.equal(calls,0);assert.equal(ledger.view().revision,0);
  const snapshot=await pending(id);
  await ui('replan',{id,nonce:snapshot.nonce});
  await confirm(id,snapshot.nonce,400);
  const request=await pending(id);
  await confirm(id,request.nonce);
  await confirm(id,request.nonce,400);
  for(let i=0;!release&&i<100;i++)await wait(5);
  assert.equal(calls,1);
  const concurrent=await second('plan',{tasks:[task()]});
  assert.equal(concurrent.admission.shared.held.calls,1);
  const during=(await second('status',{})).shared;
  assert.equal(during.poolIsolated,true);
  assert.deepEqual(during.global.remaining,{calls:2,tokens:40000});
  assert.equal(during.pools.codex.remaining.tokens,null);
  assert.equal(during.pools.codex.held.tokens,20000);
  assert.equal(during.pools.agy.remaining.calls,null);
  assert.deepEqual((await ui('state')).budget.global,during.global);
  assert.equal(concurrent.items[0].routing.pool,'agy');
  assert.equal((await first('execute',ref)).state,'running');
  release();
  const job=await closed(id);
  assert.equal(job.state,'completed');assert.equal(job.confirmedTokens,60);
  assert.deepEqual(job.receipts.map(r=>r.pool),['codex','agy']);
  assert.equal(job.decisions.at(-1).changes[0].from,'codex');
  assert.equal((await first('progress',ref)).state,'completed');
  assert.equal((await second('status',{})).shared.spent.tokens,60);
  assert.equal(fs.readFileSync(path.join(base,'outputs',id,'task2.js'),'utf8'),'const f = 1;');
  assert.equal(ledger.view().held.calls,0);
  const batch=startChild(['--submit','--wait']),done=once(batch,'exit');
  const stream=createInterface({input:batch.stdout})[Symbol.asyncIterator]();
  batch.stdin.end(JSON.stringify({tasks:[task()]}));
  const next=JSON.parse((await stream.next()).value);
  const entry=await pending(next.planId);
  assert.equal(entry.source,'harness');assert.equal(next.admission.calls,1);
  await confirm(next.planId,entry.nonce);
  assert.equal(JSON.parse((await stream.next()).value).state,'completed');
  assert.equal((await done)[0],0);
  assert.equal(calls,3);
  const extra=await second('plan',{tasks:[task()]});
  assert.equal((await second('cancel',{planId:extra.planId})).state,'cancelled');
  await assert.rejects(second('execute',{planId:extra.planId}));
  const final=await ui('plan',{tasks:[task()]});
  const blocked=startChild(['--submit','--wait']),exit=once(blocked,'exit');
  blocked.stdout.resume();blocked.stdin.end(JSON.stringify({tasks:[task()]}));
  assert.equal((await exit)[0],2);assert.equal(calls,3);
  assert.equal(final.paused,1);
  assert.equal(final.admission.shared.remaining.calls,0);
  assert.deepEqual(final.admission.shared.global.remaining,{calls:0,tokens:59910});
  assert.equal(final.admission.shared.pools.agy.remaining.calls,null);
  assert.equal(final.admission.shared.pools.agy.spent.calls,2);
  assert.equal(final.decision,undefined);
  await confirm(final.planId,(await pending(final.planId)).nonce,400);
  assert.equal(ledger.view().spent.tokens,90);
  for(const f of fs.readdirSync(path.join(base,'ledger'))){
   const raw=fs.readFileSync(path.join(base,'ledger',f),'utf8');
   assert(!raw.includes('local fixture')&&!raw.includes(auth)&&!raw.includes('const f'));
  }
  // A non-MCP host keeps the same JSON-line session through multiple turns.
  const live=startChild(['--workflow']),completed=once(live,'exit');
  const replies=createInterface({input:live.stdout})[Symbol.asyncIterator]();
  const ask=async data=>{
   live.stdin.write(JSON.stringify(data)+'\n');
   return JSON.parse((await replies.next()).value);
  };
  const project=await ask({action:'open',request:'mock widget'});
  const workflowId=project.workflowId;
  assert.equal(project.state,'ready');
  assert.equal((await ask({action:'approve',workflowId})).error,'request_refused');
  assert.equal((await ask({action:'status',workflowId})).workflowId,workflowId);
  assert.equal((await ask({action:'cancel',workflowId,revision:project.revision})).state,'cancelled');
  live.stdin.end();
  assert.equal((await completed)[0],0);assert.equal(calls,3);
  assert(probe>=4);
  console.log('Broker · two stdio peers + JSON stdin + operator API; consent, isolation, shared holds, reroute and budget stop passed.');
 }finally{release?.();await service.close()}
 const down=startChild(['--submit']);
 const done=once(down,'exit');down.stdin.end(JSON.stringify({tasks:[task()]}));
 assert.notEqual((await done)[0],0);
}
test().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>{
 clearTimeout(timeout);for(const c of children)c.kill();
 fs.rmSync(base,{recursive:true,force:true,maxRetries:3});
});
