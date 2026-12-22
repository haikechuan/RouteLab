'use strict';
// Isolated process. No installed CLI, provider account or network is used here.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {EventEmitter,getEventListeners}=require('node:events'),{PassThrough}=require('node:stream');
const {setImmediate:tick}=require('node:timers/promises');
const childProcess=require('node:child_process'),T=require('../telemetry.cjs'),P=require('../probes.cjs');
let handle,launch,inner,exe=true;
T.inventory=()=>({paths:{codex:'fixture',agy:'fixture'}});
P.resolveCli=()=>exe?{file:'fixture',args:[]}:null;
childProcess.spawn=(file,args,opts)=>{
 assert.equal(file,'fixture');assert.equal(opts.shell,false);
 assert(!args.join(' ').includes('fixture text'));
 const child=handle=Object.assign(new EventEmitter(),{cwd:opts.cwd,kill(){this.killed=true},
  stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough()});
 const nested=path.join(opts.cwd,'provider','state');
 fs.mkdirSync(nested,{recursive:true});fs.writeFileSync(path.join(nested,'state.txt'),'temporary');
 queueMicrotask(()=>launch(child));
 return child;
};
const W=require('../workers.cjs');
const tmp=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'rl-worker-test-'));
const ledger=require('../ledger.cjs').openLedger({dir:tmp,env:{ROUTELAB_POOL_CALLS:'100'},limits:{calls:100,tokens:100000,apiCents:100}});
async function authorized(options){
 const id=require('node:crypto').randomUUID()+':1:1';
 assert.equal(ledger.reserve({id,pool:options.id,tokens:60,apiCents:options.id==='ds'?1:0}),'reserved');
 return W.work({...options,grant:ledger.submit(id,options)});
}
function decode(id,...frames){return W.decode(id,frames.map(x=>JSON.stringify(x)).join('\n'))}
const reply={type:'item.completed',item:{type:'agent_message',text:'{"content":"ok"}'}};
const end={type:'turn.completed',usage:{input_tokens:3,output_tokens:5,reasoning_output_tokens:2}};
const agy={event:'result',result:{status:'SUCCESS',num_turns:1,structured_output:{content:'ok'},usage:end.usage}};
const opts=(id='codex',signal=new AbortController().signal)=>({id,signal,model:'fixture',effort:'medium',
 task:{request:'fixture text'},timeoutSeconds:2});
async function main(){
 for(const [msg,expected] of [['HTTP 402','quota_exhausted'],['ACCOUNT_QUOTA','quota_exhausted'],
  ['余额不足','quota_exhausted'],['HTTP 429 ACCOUNT_QUOTA','provider_limit'],['429 Too Many Requests','provider_limit'],
  ['RESOURCE_EXHAUSTED','provider_limit'],['HTTP 401','authentication'],['HTTP 403','authentication'],
  ['fetch failed ECONNRESET','transport'],['temporary error for 402 tokens','worker_failed']]){
  assert.equal(W.classifyFailure(msg),expected,msg);
 }
 assert.equal(W.classifyFailure('',JSON.stringify({type:'error',error:{status:429,message:'余额不足'}})),'provider_limit');
 assert.equal(W.classifyFailure('',JSON.stringify({type:'final',reason:{kind:'error',error:{code:'ACCOUNT_QUOTA'}}})),'quota_exhausted');
 assert.equal(W.classifyFailure('',JSON.stringify({type:'final',reason:{kind:'completed'},text:'HTTP 402 余额不足'})),'worker_failed');
 assert.equal(W.classifyFailure('',JSON.stringify({type:'status',usage:{total:402}})),'worker_failed');
 assert.deepEqual(await W.work(opts()),{error:'not_authorized',submitted:false});
 const base={prompt_tokens:3,completion_tokens:5};
 for(const extra of [{reasoning_output_tokens:2},{output_tokens_details:{reasoning_tokens:2}},
  {completion_tokens_details:{reasoning_tokens:2}},{reasoning_tokens:2}]){
  assert.deepEqual(W.tokens({...base,...extra}),{input:3,output:5,total:8,cached:null,reasoning:2});
 }
 assert.equal(W.tokens(base).reasoning,null);
 assert.equal(W.tokens({...base,reasoning_tokens:0}).reasoning,0);
 assert.equal(W.tokens({...base,reasoning_tokens:-1}).reasoning,null);
 assert.equal(W.tokens({...base,total_tokens:1}),null);
 assert.equal(W.tokens({...base,total_tokens:0}),null);
 assert.equal(W.tokens({...base,cached_input_tokens:4}),null);
 for(const result of [decode('codex',reply,end,end),decode('codex',reply,end,reply),
  decode('codex',reply,{type:'turn.failed'},end),decode('agy',agy,agy)]){
  assert(result.error);assert.equal(result.usage,null);assert(!result.content);
 }
 assert.equal(decode('codex',reply,end).usage.reasoning,2);
 assert.equal(decode('agy',agy).usage.reasoning,2);
 assert(!W.invocation('agy','safe','prompt',null).args.includes('--effort'));
 const args=W.invocation('agy','safe','prompt','high').args;
 assert.equal(args[args.indexOf('--effort')+1],'high');
 assert.throws(()=>W.invocation('agy','safe','prompt','--bad'));
 // Observe the composed signal, including a child that emits error but never close.
 const any=AbortSignal.any;
 AbortSignal.any=function(signals){return inner=any.call(this,signals)};
 const run=async(action,options=opts())=>{
  const changes=[];launch=action;handle=null;
  const result=await authorized({...options,onSubmission:value=>changes.push(value)});
  assert.equal(getEventListeners(inner,'abort').length,0);
  if(handle)assert(!fs.existsSync(handle.cwd));
  assert.equal(result.submitted,changes.at(-1));
  return result;
 };
 const launchError=await run(child=>child.emit('error',Error('synthetic failure')));
 assert.equal(launchError.error,'launch');assert.equal(launchError.submitted,false);
 handle.emit('close',1);
 const afterSpawn=await run(child=>{child.emit('spawn');child.emit('error',Error('transport'))});
 assert.equal(afterSpawn.submitted,true);assert.equal(afterSpawn.error,'transport');
 const ok=await run(child=>{
  child.emit('spawn');assert.match(child.stdin.read().toString(),/fixture text/);
  child.stdout.write(JSON.stringify(reply)+'\n'+JSON.stringify(end));
  child.emit('close',0);child.emit('close',0);
 });
 assert.equal(ok.submitted,true);assert.equal(ok.usage.total,8);assert.equal(ok.content,'ok');
 for(const started of [false,true]){
  const ac=new AbortController();
  const result=await run(child=>{
   if(started)child.emit('spawn');
   ac.abort();if(!started)child.emit('spawn');
  },opts('codex',ac.signal));
  assert.equal(result.error,'cancelled');assert.equal(result.submitted,started);
  assert(handle.killed);handle.emit('close',1);
 }
 exe=false;assert.equal((await run(null)).submitted,false);assert.equal(handle,null);
 assert.equal((await run(null,{...opts(),task:{request:'x'.repeat(64000)}})).submitted,false);
 AbortSignal.any=any;
 let requests=0;
 global.fetch=async()=>{requests++;return {ok:false,status:429}};
 delete process.env.DEEPSEEK_API_KEY;
 assert.equal((await authorized(opts('ds'))).submitted,false);assert.equal(requests,0);
 process.env.DEEPSEEK_API_KEY='fixture-only';
 const limit=await authorized(opts('ds'));
 assert.equal(limit.error,'provider_limit');assert.equal(limit.submitted,true);assert.equal(requests,1);
 global.fetch=async()=>{throw Error('offline')};
 const lost=await authorized(opts('ds'));assert.equal(lost.error,'transport');assert.equal(lost.submitted,true);
 await tick();
 console.log('执行适配器 · 提交边界、推理用量、重复终帧、信号解绑和临时目录清理通过。');
}
main().finally(()=>fs.rmSync(tmp,{recursive:true,force:true})).catch(e=>{console.error(e);process.exitCode=1});
