'use strict';
// No external calls. Workers and quota probes are injected at the process boundary.
const assert=require('node:assert/strict'),path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const {executor}=require('../execution.cjs'),{approve}=require('../approve.cjs'),{session}=require('../mcp.cjs');
const W=require('../workers.cjs');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rl-execution-'));
const frame=(left=75)=>({state:'ok',windows:[300,10080].map(minutes=>({minutes,remaining:left,reset:new Date(Date.now()+60000).toISOString()}))});
function scan(left=75){
 return {at:new Date().toISOString(),codex:{...frame(left),models:['gpt-mini','gpt-codex','gpt-pro']},
  agy:{...frame(),models:['gemini-low','gemini-medium','gemini-high'],capabilities:{model:true,effort:true,structured:true}},
  ds:{state:'noKey',models:[]},alma:{models:[],usage:[]}};
}
const data={parts:[0,1].map(i=>({text:'build a fixture',role:1,level:'normal',after:i?[1]:[],format:'js'}))};
const usage={input:40,output:20,cached:5,total:60},success={usage,content:'function split() {return 42}'};
const open=(extra={})=>executor({dir,scan:async()=>scan(),work:async()=>success,...extra});
const operators=async(runner,plan=data)=>{
 const id=randomUUID();
 assert.equal(runner.begin(id,plan).state,'awaiting_confirmation');
 approve(dir,id);
 assert.equal(runner.begin(id,plan).state,'running');
 runner.begin(id,plan);
 await runner.wait();
 return runner.status(id);
};
async function retries(){
 const front={parts:[{...data.parts[0],role:0}]};
 for(const mode of ['same','removed','effort','model','blocked']){
  let calls=0;
  const r=await operators(open({scan:async()=>{
   const t=scan(mode==='blocked'?0:75);
   t.agy.capabilities.effort=mode==='effort';
   t.agy.models=['gemini-medium'];
   if(mode==='model'||mode==='removed'&&!calls)t.agy.models.push('gemini-high');
   return t;
  },work:async()=>calls++?success:{error:'invalid_output',usage}}),front);
  const [first,second]=r.receipts;
  assert.equal(first.pool,'agy');assert.equal(first.model,'gemini-medium');
  if(mode==='blocked'){
   assert.equal(calls,1);assert.equal(r.state,'paused');assert(!r.executed);
   continue;
  }
  assert.equal(calls,2);assert.equal(r.state,'completed');
  if(mode==='effort'){
   assert.equal(second.model,first.model);assert.equal(second.effort,'high');
  }else if(mode==='model'){
   assert.equal(second.model,'gemini-high');assert.equal(second.effort,null);
  }else{
   assert.equal(second.pool,'codex',mode);
   assert.equal(r.decisions.at(-1).changes[0].reason,'worker_unavailable');
  }
 }
}
async function main(){
 await retries();
 const stdout=JSON.stringify({content:'ok'});
 assert.equal(W.decode('agy',JSON.stringify({event:'result',result:{status:'SUCCESS',num_turns:1,structured_output:{content:'ok'},usage:{input_tokens:4,output_tokens:3}}})).usage.total,7);
 const step=(step_index,state='DONE',step_type='user_input')=>({event:'step_update',step_update:{step_index,state,step_type}});
 const final={event:'result',result:{status:'SUCCESS',num_turns:2,structured_output:{content:'ok'},usage:{input_tokens:7,output_tokens:2}}};
 const stream=(...events)=>W.decode('agy',events.map(e=>JSON.stringify(e)).join('\n'));
 const single={event:'result',result:{...final.result,num_turns:1}};
 assert.equal(stream(step(0,'ACTIVE'),step(0),single).content,'ok');
 const schemaSteps=[{event:'init'},step(0),step(2,'DONE','agent_response'),step(3),step(5,'DONE','finish')];
 assert.deepEqual(stream(...schemaSteps,final).stream,{userSteps:2,results:1,providerTurns:2});
 assert.equal(stream(...schemaSteps,final).content,'ok');
 const wrapped={...stream(...schemaSteps,final),content:JSON.stringify({content:success.content})};
 assert.equal(W.artifact(wrapped,'task1.js').content,success.content);
 assert.equal(W.artifact(wrapped,'task1.js').stream.unwrapped,true);
 assert.equal(W.artifact(wrapped,'index.html').content,success.content);
 for(const name of ['task3.json','task1.md','task2.txt'])assert.equal(W.artifact(wrapped,name),wrapped);
 const ambiguous={...wrapped,content:JSON.stringify({content:'x',other:1})};
 assert.equal(W.artifact(ambiguous,'task1.js'),ambiguous);
 const unchanged={content:wrapped.content,stream:{...wrapped.stream,providerTurns:1}};
 assert.equal(W.artifact(unchanged,'task1.js'),unchanged);
 assert.equal(stream(step(0),{event:'result',result:{...single.result,structured_output:null,response:stdout}}).content,'ok');
 for(const extra of [step(6),step(6,'DONE','tool'),final,{event:'init'}])assert(stream(...schemaSteps,extra,final).error);
 for(const change of [{num_turns:3},{structured_output:null,response:stdout},{usage:null},{status:'ERROR'}]){
  assert(stream(...schemaSteps,{event:'result',result:{...final.result,...change}}).error);
 }
 for(const frames of [[final],[step(0),step(1),final],[step(0),final,final],[step(0,'ACTIVE'),final],
  [step(0),{...final,result:{...final.result,usage:null}}],[step(0),{...final,result:{...final.result,status:'ERROR'}}],
  [step(0),final,step(2)],[step(0),step(1,'DONE','tool'),final]])assert(stream(...frames).error);
 const events=[{type:'item.completed',item:{type:'agent_message',text:stdout}},{type:'turn.completed',usage:{input_tokens:3,output_tokens:2}}];
 assert.equal(W.decode('codex',events.map(e=>JSON.stringify(e)).join('\n')).content,'ok');
 assert.equal(W.decode('ds',{choices:[{message:{content:stdout},finish_reason:'stop'}],usage:{prompt_tokens:5,completion_tokens:2,prompt_cache_hit_tokens:3}}).usage.cached,3);
 for(const id of ['codex','agy']){
  const req=W.invocation(id,'safe','PRIVATE');
  assert(!req.args.join(' ').includes('PRIVATE'));assert(req.stdin.includes('PRIVATE'));
  if(id==='agy'){
   const message='line 1\nline 2\n{"event":"user"}';
   const stdin=W.invocation(id,'safe',message).stdin;
   assert.equal(stdin.split('\n').length,2);assert.equal(JSON.parse(stdin).message.content,message);
  }
 }
 let probes=0;
 const a=await operators(open({scan:async()=>scan(probes++?0:75),work:async({task})=>{
  if(task.target==='task2.js')assert.equal(task.dependencies[0].content,success.content);
  return success;
 }}));
 assert.equal(a.state,'completed');assert.equal(a.tokens,120);assert.equal(probes,3);
 assert.deepEqual(a.receipts.map(x=>x.pool),['codex','agy']);
 assert(a.receipts.every(x=>x.estimatedTokens===20000&&Number.isInteger(x.durationMs)&&x.durationMs>=0&&x.usage.total===60));
 assert.equal(a.decisions[1].changes[0].from,'codex');
 assert.throws(()=>open().begin(a.planId,data),/不可重复/);
 const b=await operators(open({limits:{switchAfterTokens:50}}));
 assert.equal(b.decisions[1].changes[0].reason,'token_threshold');
 let reads=0;
 const low=await operators(open({limits:{switchAfterTokens:50},scan:async()=>scan(reads++?0:75)}));
 assert.equal(low.decisions[1].changes[0].reason,'fresh_quota_or_reservation');
 const both=await operators(open({limits:{switchAfterTokens:5},work:async({id,task})=>{
  if(id==='agy')return wrapped;
  assert.equal(task.dependencies[0].content,success.content);
  return {usage,content:'<html></html>'};
 }}),{parts:[{...data.parts[0],role:0},{...data.parts[1],role:0,format:'html'}]});
 assert.deepEqual(both.receipts.map(x=>x.pool),['agy','codex']);
 assert.equal(both.state,'completed');assert.equal(both.receipts[0].stream.unwrapped,true);
 const c=await operators(open({limits:{stopAfterTokens:20000}}));assert.equal(c.state,'budget_stop');assert.equal(c.completed.length,1);
 let attempt=0;
 const d=await operators(open({work:async()=>attempt++?success:{usage,error:'invalid_output'}}));
 assert.equal(d.state,'completed');assert.equal(d.receipts[1].tier,'deep');assert.equal(d.tokens,180);
 const e=await operators(open({work:async()=>({error:'timeout'})}));assert.equal(e.state,'timeout');assert.equal(e.receipts.length,1);
 const f=await operators(open(),{parts:[{...data.parts[0],privacy:'local_only'}]});
 assert.equal(f.state,'paused');assert(!f.executed);
 const g=open(),id=randomUUID();approve(dir,id);g.begin(id,data);g.cancel(id);await g.wait();assert.equal(g.status(id).state,'cancelled');
 const live=scan();
 live.agy.groups=['Gemini','Partner'];
 live.agy.selectedGroup='Gemini';
 live.agy.groupWindows=frame().windows.map(w=>({...w,group:'Partner'}));
 live.agy.models.push('claude-high');
 live.ds={state:'ok',models:['deepseek-flash'],cents:100};
 live.ollama={models:['offline']};
 const previous=process.env.DEEPSEEK_API_KEY;
 const profile=path.join(dir,'profile.json');
 const R=require('../router.js'),B=require('../bridge.cjs');
 try{
  const config=R.profile(R.init()),price={hit:0.1,miss:1,output:2};
  config.pools.codex.enabled=config.pools.agy.enabled=false;
  const prepare=(models,pricing)=>{
   live.ds.models=models;
   config.pools.ds.pricing=pricing;
   fs.writeFileSync(profile,JSON.stringify(config));
   const s=B.resources({profile,telemetry:live,strict:true}).s;
   open({profile,limits:{apiCents:100}}).prepare(s);return s.pools.ds;
  };
  delete process.env.DEEPSEEK_API_KEY;
  assert(!prepare(['deepseek-chat'],price).enabled);
  process.env.DEEPSEEK_API_KEY='fixture-only';
  assert(!prepare(['deepseek-chat']).enabled);
  assert(!prepare(['deepseek-chat'],{...price,miss:0}).enabled);
  assert(!prepare(['deepseek-chat-other'],price).enabled);
  for(const model of ['deepseek-flash','deepseek-v4-pro','deepseek-chat','deepseek-reasoner']){
   assert(prepare([model],price).enabled);
   const test=await operators(open({profile,limits:{apiCents:100},scan:async()=>live,work:async req=>{
    assert.equal(req.id,'ds');assert.equal(req.model,model);return success;
   }}),{parts:[{...data.parts[0],level:'easy'}]});
   assert.equal(test.state,'completed');assert.equal(test.receipts[0].model,model);
  }
 }finally{
  if(previous===undefined)delete process.env.DEEPSEEK_API_KEY;else process.env.DEEPSEEK_API_KEY=previous;
 }
 const r=open(),dispatch=session({runner:r,live:true,strict:true,telemetry:live});
 const call=(method,params)=>dispatch({id:1,jsonrpc:'2.0',method,params}).result;
 call('initialize',{protocolVersion:'2025-11-25'});
 assert.equal(call('tools/list').tools.length,6);
 assert.equal(call('resources/list').resources.length,1);assert.equal(call('prompts/list').prompts.length,1);
 const invoke=(name,args)=>call('tools/call',{name,arguments:args});
 const tooLong=invoke('routelab_plan',{tasks:[{text:'A'.repeat(501),role:'通用编码',level:'简单',after:[]}]});
 assert(tooLong.isError);assert.match(tooLong.content[0].text,/第 1 项 text 超过 500/);
 const privatePlan=invoke('routelab_plan',{tasks:[{text:'private',role:'通用编码',level:'简单',after:[],privacy:'local_only'}]});
 assert.equal(privatePlan.structuredContent.paused,1);
 const plan=invoke('routelab_plan',{tasks:[{text:'write a function',role:'后端开发',level:'常规',after:[],format:'js'}]}).structuredContent;
 const ref={planId:plan.planId};
 assert.deepEqual(plan.candidates,['Codex','Antigravity']);
 assert.equal(plan.limits.apiCents,0);assert.equal(plan.limits.maxCalls,4);
 assert.match(plan.resources.agyPartner,/不可执行/);
 assert.match(plan.resources.ollama,/不可执行/);
 live.agy.capabilities.structured=false;
 assert.deepEqual(invoke('routelab_replan',ref).structuredContent.candidates,['Codex']);
 assert(invoke('routelab_execute',{...ref,apiKey:'x'}).isError);
 approve(dir,ref.planId);invoke('routelab_execute',ref);await r.wait();
 assert.equal(invoke('routelab_progress',ref).structuredContent.state,'completed');
 console.log('隔离执行 · 计划确认、防重、实测反馈模拟、升级、取消、隐私、熔断与 MCP 回执通过。');
}
main().finally(()=>fs.rmSync(dir,{force:true,recursive:true}));
