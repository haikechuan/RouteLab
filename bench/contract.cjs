'use strict';
// Exercise the real stdio entry point with a separate, host-independent JSON-RPC client.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawn}=require('node:child_process'),{createInterface}=require('node:readline');
const {once}=require('node:events');
const {childEnv}=require('../probes.cjs');
const {approve}=require('../approve.cjs');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rl-contract-'));
const tasks=['Define an interface','Document the interface'].map((text,i)=>({
 text,role:'后端开发',level:'常规',after:i?[1]:[]
}));
async function connect(args,check,limits={}){
 const child=spawn(process.execPath,['--require',path.join(__dirname,'fixture.cjs'),path.resolve(__dirname,'../mcp.cjs'),...args],
  {env:{...childEnv(),ROUTELAB_HOME:path.join(dir,require('node:crypto').randomUUID()),...limits},cwd:dir,windowsHide:true,stdio:['pipe','pipe','inherit']});
 let sequence=0;
 const pending=new Map(),closed=once(child,'close');
 const timeout=setTimeout(()=>child.kill(),12000);
 createInterface({input:child.stdout}).on('line',line=>{
  const msg=JSON.parse(line);
  assert.equal(msg.jsonrpc,'2.0');assert(pending.has(msg.id),'unexpected message');
  pending.get(msg.id)(msg);pending.delete(msg.id);
 });
 child.on('close',()=>{for(const done of pending.values())done({error:{message:'stdio closed'}})});
 const send=o=>child.stdin.write(JSON.stringify({jsonrpc:'2.0',...o})+'\n');
 const request=(method,params={})=>new Promise((resolve,reject)=>{
  const id=++sequence;
  pending.set(id,msg=>msg.error?reject(Error(msg.error.message)):resolve(msg.result));
  send({method,params,id});
 });
 async function tool(name,params){
  const reply=await request('tools/call',{name:'routelab_'+name,arguments:params});
  assert(!reply.isError,reply.content[0].text);
  assert.equal(reply.content[0].type,'text');
  const text=JSON.parse(reply.content[0].text);
  assert.deepEqual(text,reply.structuredContent);
  return text;
 }
 try{
  const init=await request('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'neutral',version:'1'}});
  assert.deepEqual(Object.keys(init.capabilities).sort(),['prompts','resources','tools']);
  assert.equal(init.serverInfo.version,require('../package.json').version);
  send({method:'notifications/initialized'});
  const {tools}=await request('tools/list');
  for(const x of tools)assert.equal(x.inputSchema.additionalProperties,false);
  assert.equal(tools[0].inputSchema.properties.tasks.items.additionalProperties,false);
  await check({request,tool,tools});
 }finally{
  child.stdin.end();
  const [code]=await closed;
  clearTimeout(timeout);
  assert.equal(code,0,'server failed or hung');
 }
}
async function main(){
 await connect([],async({request,tool,tools})=>{
  assert.deepEqual(tools.map(t=>t.name),['routelab_plan','routelab_replan','routelab_status']);
  assert(tools.every(t=>t.annotations.readOnlyHint));
  const {uri}=(await request('resources/list')).resources[0];
  assert.equal((await request('resources/read',{uri})).contents[0].mimeType,'text/markdown');
  await assert.rejects(request('resources/read',{uri:'invalid'}),/Unknown resource/);
  const {name}=(await request('prompts/list')).prompts[0];
  assert.match((await request('prompts/get',{name})).messages[0].content.text,/routelab_plan/);
  const status=await tool('status',{});
  assert(!('alma' in status));
  assert.deepEqual(status.shared.global.remaining,{calls:null,tokens:null});
  assert.equal(status.shared.pools.codex.remaining.calls,null);
 assert.equal(status.shared.pools.codex.remaining.tokens,null);
  assert(!('pending' in status.shared));
  const first=await tool('plan',{tasks});
  assert.equal(first.execution.mode,'plan_only');assert.equal(first.execution.directAgentCalls,false);
  assert.equal(first.executed,false);assert.equal(first.paused,2);
  const args={planId:first.planId};
  assert.deepEqual((await tool('replan',args)).items,first.items);
  await assert.rejects(tool('execute',args),/Unknown tool/);
  assert.deepEqual(fs.readdirSync(dir),[]);
 });
 await connect(['--alma','--live'],async({tool})=>{
  const status=await tool('status',{});
  assert.equal(status.alma.usage[0].tokens,42);
  assert.equal(status.ds.state,'noKey');
 });
 await connect(['--demo'],async({tool,tools})=>{
  assert.equal(tools.length,2);assert.equal((await tool('plan',{tasks})).simulation,true);
 });
 const execute=['--execute',dir];
 await connect(execute,async({tool,tools})=>{
  assert.equal(tools.length,6);
  const plan=await tool('plan',{tasks});
  assert.equal(plan.execution.mode,'controlled');assert.equal(plan.admission.shared.revision,0);
  const ref={planId:plan.planId};
  for(const extra of [{consent:true},{allowLedgerFallback:true},{consentOptions:{}},{grant:{}},{decisionId:ref.planId}])
   await assert.rejects(tool('execute',{...ref,...extra}));
  assert.equal((await tool('execute',ref)).state,'awaiting_confirmation');
  assert(!fs.existsSync(path.join(dir,ref.planId)));
  approve(dir,ref.planId);
  assert.equal((await tool('execute',ref)).state,'running');
  const result=await tool('progress',{...ref,waitSeconds:2});
  assert.equal(result.state,'completed');
  assert.deepEqual(result.receipts.map(r=>r.pool),['codex','agy']);
  assert.equal(result.shared.spent.tokens,120);assert.equal(result.shared.held.calls,0);
  assert.equal(result.tokens,120);assert.equal(result.confirmedTokens,120);
  assert.equal(result.unaccountedCalls,0);
  assert(result.receipts.every(r=>r.usageStatus==='confirmed'&&r.usage.reasoning===4&&Number.isInteger(r.scanMs)));
  assert.deepEqual(await tool('execute',ref),result);
  assert.equal(result.decisions[1].changes[0].reason,'fresh_quota_or_reservation');
  assert.equal((await tool('status',{})).codex.windows[0].remaining,0);
  assert.equal(fs.readFileSync(path.join(dir,ref.planId,'task2.md'),'utf8'),'fixture');
 });
 for(const [text,expected] of [['Rate limited','provider_limit'],['Missing usage','missing_usage'],['Launch failed','completed']]){
  await connect(execute,async({tool})=>{
   const {planId}=await tool('plan',{tasks:[{...tasks[0],text}]});
   approve(dir,planId);await tool('execute',{planId});
   const result=await tool('progress',{planId,waitSeconds:2});
   assert.equal(result.state,expected);
   if(expected==='completed'){
    assert.deepEqual(result.receipts.map(r=>r.usageStatus),['not_submitted','confirmed']);
    assert.equal(result.tokens,60);assert.equal(result.unaccountedCalls,0);
   }else{
    assert.equal(result.receipts.length,1);assert.equal(result.receipts[0].usageStatus,'unknown');
    assert(result.reconciliationRequired);assert.equal(result.rechargeReminder,false);
    assert.equal(result.tokens,null);assert.equal(result.unaccountedCalls,1);
    assert.deepEqual(fs.readdirSync(path.join(dir,planId)),[]);
   }
   assert.deepEqual(await tool('execute',{planId}),result);
  });
 }
 await connect(execute,async({request,tool})=>{
  const {planId}=await tool('plan',{tasks:[{...tasks[0],text:'Wait for cancellation'}]});
  approve(dir,planId);await tool('execute',{planId});
  assert.equal((await tool('progress',{planId})).receipts[0].state,'running');
  const start=performance.now(),pending=tool('progress',{planId,waitSeconds:15});
  const [ping,cancel,final]=await Promise.all([request('ping'),tool('cancel',{planId}),pending]);
  assert.deepEqual(ping,{});assert.equal(cancel.planId,planId);
  assert.equal(final.unaccountedCalls,1);assert.equal(final.tokens,null);
  assert.equal(final.receipts[0].usageStatus,'unknown');assert.equal(final.receipts[0].scanMs,null);
  assert.equal(final.state,'cancelled');assert.deepEqual(final.completed,[]);
  assert(performance.now()-start<2000,'cancel blocked by progress');
 });
 for(const limits of [{ROUTELAB_MAX_CALLS:'1'},{ROUTELAB_STOP_TOKENS:'20000'}]){
  await connect(execute,async({tool})=>{
   const preview=await tool('plan',{tasks});
   assert.equal(preview.paused,1);assert.equal(preview.admission.nextTask,1);
   assert.equal(preview.items[1].assigned,'暂停');
   const {planId}=preview;
   approve(dir,planId);await tool('execute',{planId});
   const job=await tool('progress',{planId,waitSeconds:2});
   assert.equal(job.state,'budget_stop');assert.equal(job.receipts.length,1);
   assert.deepEqual(job.completed,[1]);
  },limits);
 }
 await connect([],async({tools,tool})=>{
  assert.equal(tools.length,3);
  await assert.rejects(tool('execute',{}),/Unknown tool/);
 });
 console.log('独立 MCP stdio 客户端 · 默认只读、可选宿主、双回执、三态记账、资源、提示、重排、即时取消与两种预算限制通过。');
}
main().finally(()=>fs.rmSync(dir,{force:true,recursive:true}));
