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
const open=(extra={})=>executor({dir,scan:async()=>scan(),work:async()=>success,ledger:require('../ledger.cjs').openLedger({dir:path.join(dir,randomUUID()),limits:{calls:100,tokens:500000,apiCents:100}}),...extra});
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
const one={parts:data.parts.slice(0,1)};
const hasNoOutput=job=>assert.deepEqual(fs.readdirSync(path.join(dir,job.planId)),[]);
const elapsed=n=>Number.isInteger(n)&&n>=0;
async function accounting(){
 for(const error of ['missing','launch','no_key','context_limit']){
  const job=await operators(open({limits:{maxCalls:1},work:async()=>({error})}),one);
  const [rec]=job.receipts;
  assert.equal(rec.usageStatus,'not_submitted');assert.equal(rec.usage,null);
  assert.equal(job.unaccountedCalls,0);assert.equal(job.tokens,0);hasNoOutput(job);
 }
 for(const result of [{error:'timeout'},{error:'cancelled'},{error:'provider_limit'},{error:'invalid_output'},
  {error:'launch',submitted:true},{error:'transport'},{content:success.content},{...success,usage:{total:0}},
  {...success,usage:{...usage,total:1}},{...success,usage:{total:'60'}},null]){
  const job=await operators(open({work:async()=>result}));
  assert.equal(job.receipts.length,1);assert.equal(job.unaccountedCalls,1);
  assert.equal(job.tokens,null);assert.equal(job.confirmedTokens,0);
  const [rec]=job.receipts;
  assert.equal(rec.usageStatus,'unknown');assert.equal(rec.usage,null);
  assert.equal(job.executed,false);hasNoOutput(job);
  if(result?.content)assert.equal(job.state,'missing_usage');
  if(result?.error)assert.equal(rec.state,result.error);
 }
 const conflict=await operators(open({work:async()=>({...success,submitted:false})}));
 assert.equal(conflict.state,'protocol');assert.equal(conflict.unaccountedCalls,1);hasNoOutput(conflict);
 const stale=await operators(open({work:async({onSubmission})=>{
  onSubmission(true);onSubmission(false);return {error:'launch',submitted:false};
 }}));
 assert.equal(stale.receipts.length,1);assert.equal(stale.unaccountedCalls,1);hasNoOutput(stale);
 const thrown=await operators(open({work:async()=>{throw Error('secret detail')}}));
 assert.equal(thrown.unaccountedCalls,1);assert(!JSON.stringify(thrown).includes('secret detail'));hasNoOutput(thrown);
 for(const first of [{error:'launch',submitted:false},{error:'provider_limit',usage}]){
  let n=0;
  const job=await operators(open({work:async()=>n++?success:first}),one);
  assert.equal(job.state,'completed');assert.equal(job.unaccountedCalls,0);
  assert.equal(job.tokens,first.usage?120:60);assert.deepEqual(job.receipts.map(r=>r.pool),['codex','agy']);
 }
 let n=0;
 const partial=await operators(open({work:async()=>n++?{error:'provider_limit'}:success}));
 assert.equal(partial.unaccountedCalls,1);assert.equal(partial.tokens,null);
 assert.equal(partial.confirmedTokens,60);assert.deepEqual(partial.completed,[1]);
 assert.deepEqual(fs.readdirSync(path.join(dir,partial.planId)),['task1.js']);
 const lateCharge=await operators(open({work:async()=>({error:'timeout',usage})}));
 assert.equal(lateCharge.state,'timeout');assert.equal(lateCharge.tokens,60);
 assert.equal(lateCharge.receipts.length,1);assert.equal(lateCharge.unaccountedCalls,0);hasNoOutput(lateCharge);
 const reported={...usage,reasoning:5};
 const runner=open({work:async()=>({content:success.content,usage:reported})});
 const completed=await operators(runner,one);
 reported.total=123;reported.reasoning=9;
 assert.equal(completed.receipts[0].usage.reasoning,5);
 assert.deepEqual(runner.begin(completed.planId,one),completed);
 assert.equal(completed.confirmedTokens,60);assert.equal(completed.tokens,60);
 assert.deepEqual(fs.readdirSync(path.join(dir,completed.planId)),['task1.js']);
}
async function interrupted(){
 for(const mode of ['before','during','timeout','scan']){
  let release,started,calls=0,reads=0;
  const ready=new Promise(resolve=>{started=resolve});
  const runner=open({limits:{timeoutSeconds:1},scan:async()=>{
   if(mode==='scan'&&++reads===2)return new Promise(resolve=>{release=()=>resolve(scan());started()});
   return scan();
  },work:({onSubmission})=>{
   if(calls++||mode==='scan')return success;
   onSubmission(mode!=='before');
   return new Promise(resolve=>{release=()=>{onSubmission(true);resolve(success)};started()});
  }});
  const id=randomUUID();approve(dir,id);runner.begin(id,one);
  await Promise.race([ready,runner.wait().then(()=>{throw Error('fixture did not start')})]);
  const before=runner.status(id);
  assert.equal(before.unaccountedCalls,+['during','timeout'].includes(mode));
  if(mode!=='timeout')runner.cancel(id);
  let timer;
  try{
   await Promise.race([runner.wait(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('ignored stop')),3000)})]);
  }finally{clearTimeout(timer)}
  const result=runner.status(id),[rec]=result.receipts;
  assert.equal(result.state,mode==='timeout'?'timeout':'cancelled');
  assert.equal(rec.usageStatus,mode==='before'?'not_submitted':mode==='scan'?'confirmed':'unknown');
  assert.equal(result.tokens,mode==='before'?0:mode==='scan'?60:null);
  assert.equal(result.unaccountedCalls,+(rec.usageStatus==='unknown'));
  assert(elapsed(rec.durationMs));assert(mode==='scan'?elapsed(rec.scanMs):rec.scanMs===null);
  hasNoOutput(result);assert.equal(calls,1);
  const next=await operators(runner,one);assert.equal(next.state,'completed');
  release();await new Promise(resolve=>setImmediate(resolve));
  hasNoOutput(result);assert.deepEqual(runner.status(next.planId),next);
  assert.equal(next.tokens,60);assert.equal(next.receipts.length,1);
 }
}
async function admission(){
 const B=require('../bridge.cjs'),R=require('../router.js');
 const small={parts:[{...one.parts[0],level:'easy',text:'1+1',role:2}]};
 const advise=(runner,plan,telemetry=scan(),profile)=>B.advise(plan,{runner,profile,telemetry,strict:true});
 const limited=open({limits:{stopAfterTokens:100}});
 const rejected=advise(limited,small);
 assert.equal(rejected.paused,1);assert.match(rejected.items[0].reason,/Token/);
 assert.equal(rejected.admission.nextTask,null);
 const denied=await operators(limited,small);
 assert.equal(denied.state,'budget_stop');assert.equal(denied.receipts.length,0);
 const mixed={parts:[one.parts[0],...small.parts]};
 // The least expensive available CLI still needs its startup context.
 const tiny=2400+125;
 const enough=open({limits:{stopAfterTokens:tiny}});
 const chosen=advise(enough,mixed);
 assert.equal(chosen.paused,1);assert.equal(chosen.admission.nextTask,2);
 assert.deepEqual((await operators(enough,mixed)).completed,[2]);
 const reversed={parts:[{...data.parts[0],after:[2]},data.parts[0]]};
 const single=open({limits:{maxCalls:1}});
 const rev=advise(single,reversed);
 assert.equal(rev.paused,1);assert.equal(rev.admission.nextTask,2);
 assert.deepEqual((await operators(single,reversed)).completed,[2]);
 const exact=open({limits:{stopAfterTokens:tiny*2}});
 const pair={parts:[...small.parts,...small.parts]};
 assert.equal(advise(exact,pair).paused,0);
 assert.equal(advise(open({limits:{stopAfterTokens:tiny*2-1}}),pair).paused,1);
 assert.throws(()=>open({limits:{apiCent:10}}));
 const old=process.env.DEEPSEEK_API_KEY,profile=path.join(dir,'admission.json');
 try{
  process.env.DEEPSEEK_API_KEY='fixture-only';
  const cfg=R.profile(R.init()),t=scan();
  t.ds={state:'ok',models:['deepseek-flash'],cents:100};
  // Isolate the admission boundary from low-balance and one-minute expiry preferences.
  cfg.rules={apiGuard:0,expiry:0};
  cfg.pools.ds.pricing={hit:0.1,miss:1,output:3};
  cfg.pools.agy.enabled=false;
  for(const [cash,allowCodex] of [[1,false],[1,true],[2,true]]){
   cfg.pools.codex.enabled=allowCodex;
   fs.writeFileSync(profile,JSON.stringify(cfg));
   const runner=open({profile,limits:{apiCents:cash},scan:async()=>t});
   const plan=advise(runner,small,t,profile),job=await operators(runner,small);
   const pick=cash===2?'ds':allowCodex?'codex':'stop';
   assert.equal(plan.items[0].routing.pool,pick);
   assert.equal(job.receipts[0]?.pool??'stop',pick);
   assert.equal(plan.admission.reservedApiCents,pick==='ds'?2:0);
   if(pick==='ds')assert.equal(plan.apiCents,1);
   if(pick==='stop')assert.match(plan.items[0].reason,/API/);
  }
  cfg.pools.codex.enabled=false;cfg.pools.ds.cash=2;
  fs.writeFileSync(profile,JSON.stringify(cfg));
  const two=open({profile,limits:{apiCents:10},scan:async()=>t});
  const planned=advise(two,pair,t,profile);assert.equal(planned.paused,1);
  const done=await operators(two,pair);
  assert.equal(done.receipts.length,1);assert.equal(done.estimatedCents,1);
  // Recompute the hold with the actual dependency, releasing the first task's unused reserve.
  cfg.pools.ds.cash=3;fs.writeFileSync(profile,JSON.stringify(cfg));
  const withDeps={parts:[small.parts[0],{...small.parts[0],after:[1]}]};
  const compact=open({profile,limits:{apiCents:10},scan:async()=>t});
  assert.equal(advise(compact,withDeps,t,profile).paused,1);
  assert.equal((await operators(compact,withDeps)).state,'completed');
  const large=open({profile,limits:{apiCents:10},scan:async()=>t,work:async()=>({...success,content:'//'+ 'x'.repeat(12000)})});
  const rechecked=await operators(large,withDeps);
  assert.deepEqual(rechecked.completed,[1]);assert.equal(rechecked.receipts.length,1);
  assert.equal(rechecked.state,'budget_stop');
  cfg.pools.ds.pricing={hit:0,miss:0.00001,output:0.00001};
  fs.writeFileSync(profile,JSON.stringify(cfg));
  assert.equal(advise(two,small,t,profile).paused,1);
 }finally{if(old===undefined)delete process.env.DEEPSEEK_API_KEY;else process.env.DEEPSEEK_API_KEY=old}
}
async function main(){
 await admission();
 await retries();await accounting();await interrupted();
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
 assert.equal(a.unaccountedCalls,0);assert(elapsed(a.initialScanMs));
 assert(a.receipts.every(x=>x.usageStatus==='confirmed'&&elapsed(x.scanMs)&&x.usage.reasoning===null));
 assert.equal(a.state,'completed');assert.equal(a.tokens,120);assert.equal(probes,3);
 assert.deepEqual(a.receipts.map(x=>x.pool),['codex','agy']);
 assert.deepEqual(a.receipts.map(x=>x.estimatedTokens),[20000,20000+Math.ceil(Buffer.byteLength(success.content)/3)]);
 assert(a.receipts.every(x=>Number.isInteger(x.durationMs)&&x.durationMs>=0&&x.usage.total===60));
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
   assert.equal(test.estimatedCents,1);assert.equal(test.unaccountedCalls,0);
  }
  const unknown=await operators(open({profile,limits:{apiCents:100},scan:async()=>live,
   work:async()=>({...success,usage:{total:60}})}),one);
  assert.equal(unknown.state,'missing_usage');assert.equal(unknown.tokens,null);
  assert.equal(unknown.estimatedCents,null);assert.equal(unknown.unaccountedCalls,1);hasNoOutput(unknown);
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
 console.log('隔离执行 · 确认、防重、升级、记账、迟到回执、超时、取消、隐私与预算保护通过。');
}
main().finally(()=>fs.rmSync(dir,{force:true,recursive:true}));
