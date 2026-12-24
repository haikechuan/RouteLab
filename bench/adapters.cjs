'use strict';
// Pluggable Coding Agent adapter contract, dsh/qoder/opencode codecs, and ledger-tracked multi-agent routing.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const A=require('../adapters.cjs'),R=require('../router.js'),T=require('../telemetry.cjs'),W=require('../workers.cjs');
const {executor}=require('../execution.cjs'),{openLedger,consume}=require('../ledger.cjs'),{approve}=require('../approve.cjs');

const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-adapters-'));

async function testCodecs(){
 // DeepSeek Harness (dsh) patch sandboxing & NDJSON decoding
 const req=W.invocation('dsh','deepseek-v4-pro','PRIVATE PROMPT','high',dir);
 assert.deepEqual(req.args,['--profile','headless','--patch','worker.patch.yml','--json','-']);
 assert.equal(req.stdin,'PRIVATE PROMPT');
 assert(req.files['worker.patch.yml'].includes('id: credentials\n  disabled: false'));
 assert(req.files['worker.patch.yml'].includes('provider: "deepseek-official"'));
 assert(req.files['worker.patch.yml'].includes('model: "deepseek-v4-pro"'));
 assert(req.files['worker.patch.yml'].includes('reasoningEffort: "high"'));
 assert(req.files['worker.patch.yml'].includes('id: tool-pwsh\n  disabled: true'));
 assert(req.files['worker.patch.yml'].includes('id: session-title-llm\n  disabled: true'));
 assert(req.files['worker.patch.yml'].includes('dsh-sessions'));
 assert.throws(()=>W.invocation('dsh','deepseek-flash','x','invalid',dir));

 const dshStream=(...events)=>W.decode('dsh',events.map(e=>JSON.stringify(e)).join('\n'));
 const ok=dshStream(
  {type:'session',sessionId:'s1',cwd:dir},
  {type:'status',phase:'step_end',turn:1,step:1,usage:{inputTokens:120,outputTokens:30,cacheReadTokens:10,totalTokens:150}},
  {type:'status',phase:'step_end',turn:1,step:2,usage:{inputTokens:80,outputTokens:20,cacheReadTokens:5,totalTokens:100}},
  {type:'status',phase:'turn_end',turn:1,reason:{kind:'completed'}},
  {type:'final',sessionId:'s1',reason:{kind:'completed'},text:'{"content":"const x = 1;"}'}
 );
 assert.equal(ok.content,'const x = 1;');
 assert.deepEqual(ok.usage,{input:200,output:50,cached:15,total:250,reasoning:null});
 assert.equal(ok.stream.steps,2);

 // Reject tool usage, missing step usage, or error frames in dsh stream
 const withTool=dshStream(
  {type:'tool_call',callId:'c1',tool:'bash',input:{}},
  {type:'status',phase:'step_end',turn:1,step:1,usage:{inputTokens:10,outputTokens:5,totalTokens:15}},
  {type:'final',sessionId:'s1',reason:{kind:'completed'},text:'{"content":"ok"}'}
 );
 assert.equal(withTool.error,'worker_tool');
 const missingUsage=dshStream(
  {type:'status',phase:'step_end',turn:1,step:1},
  {type:'final',sessionId:'s1',reason:{kind:'completed'},text:'{"content":"ok"}'}
 );
 assert.equal(missingUsage.usage,null);
 assert.equal(missingUsage.content,'ok');

 // Qoder CLI & OpenCode adapters
 const qReq=W.invocation('qoder','qoder-default','hi');
 assert.deepEqual(qReq.args,['-p','--output-format','stream-json']);
 const qOk=W.decode('qoder',JSON.stringify({type:'result',status:'success',text:'{"content":"qoder ok"}',usage:{input_tokens:50,output_tokens:10}}));
 assert.equal(qOk.content,'qoder ok');assert.equal(qOk.usage.total,60);
 const qTool=W.decode('qoder',[JSON.stringify({type:'tool_use',name:'shell'}),JSON.stringify({type:'result',status:'success',text:'{"content":"x"}',usage:{total_tokens:5}})].join('\n'));
 assert.equal(qTool.error,'worker_tool');

 const ocReq=W.invocation('opencode','opencode-default','hi');
 assert.deepEqual(ocReq.args,['run','--format','json']);
 const ocOk=W.decode('opencode',[
  JSON.stringify({type:'text',part:{text:'{"content":"oc ok"}'}}),
  JSON.stringify({type:'step_finish',part:{tokens:{input:40,output:12,reasoning:3,cache:{read:8}}}})
 ].join('\n'));
 assert.equal(ocOk.content,'oc ok');
 assert.deepEqual(ocOk.usage,{input:40,output:12,cached:8,total:52,reasoning:3});
 const ocTool=W.decode('opencode',[
  JSON.stringify({type:'tool_use',part:{tool:'bash'}}),
  JSON.stringify({type:'step_finish',part:{tokens:{input:10,output:5}}})
 ].join('\n'));
 assert.equal(ocTool.error,'worker_tool');

 // MiniMax Code (mcode) sandboxed invocation, stream-json / json decoding, split-cache usage & probes
 const mReq=W.invocation('mcode','MiniMax-M4','PRIVATE PROMPT','medium',dir);
 assert.deepEqual(mReq.args,['exec','--input','-','--mode','lightweight','--no-ptc','--max-steps','1',
  '--output-format','stream-json','--output-schema','answer.json','--model','minimax_api/MiniMax-M4','--effort','medium','--cwd',dir]);
 assert.equal(mReq.stdin,'PRIVATE PROMPT');
 assert(mReq.files['answer.json'].includes('"content"'));
 const prevMcodeProvider=process.env.ROUTELAB_MCODE_PROVIDER;
 try{
  process.env.ROUTELAB_MCODE_PROVIDER='custom_mm';
  const mCustom=W.invocation('mcode','MiniMax-M3.1-Flash','msg','low',dir);
  assert(mCustom.args.includes('custom_mm/MiniMax-M3.1-Flash'));
  const mQual=W.invocation('mcode','minimax_oauth/MiniMax-M4','msg','high',dir);
  assert(mQual.args.includes('minimax_oauth/MiniMax-M4'));
 }finally{
  if(prevMcodeProvider===undefined)delete process.env.ROUTELAB_MCODE_PROVIDER;
  else process.env.ROUTELAB_MCODE_PROVIDER=prevMcodeProvider;
 }
 assert.throws(()=>W.invocation('mcode','MiniMax-M4','msg','off',dir));
 assert.throws(()=>W.invocation('mcode','MiniMax-M3','msg','low',dir));
 assert.throws(()=>W.invocation('mcode','MiniMax-M4#xhigh','msg','low',dir));

 const mStream=(...events)=>W.decode('mcode',events.map(e=>JSON.stringify(e)).join('\n'));
 const mOk=mStream(
  {schemaVersion:1,sequence:1,type:'exec.started'},
  {schemaVersion:1,sequence:2,type:'item.completed',item:{id:'m1:message',type:'agent_message',content:'{"content":"mcode ok"}'}},
  {schemaVersion:1,sequence:3,type:'turn.completed',usage:{inputTokens:40,outputTokens:60,cacheReadTokens:120,cacheWriteTokens:10,reasoningTokens:25,totalTokens:230}},
  {schemaVersion:1,sequence:4,type:'exec.completed',result:{schemaVersion:1,type:'exec.result',runId:'r1',sessionId:'s1',turnId:'t1',status:'succeeded',output:{content:'mcode ok'},usage:{inputTokens:40,outputTokens:60,cacheReadTokens:120,cacheWriteTokens:10,reasoningTokens:25,totalTokens:230},usageSource:'completed_responses',usageIncomplete:false,usageTotalIncludesCacheRead:true,durationMs:100}}
 );
 assert.equal(mOk.content,'mcode ok');
 assert.deepEqual(mOk.usage,{input:170,output:60,cached:120,total:230,reasoning:25});
 assert.equal(mOk.stream.usageSource,'completed_responses');

 const mBare=W.decode('mcode',JSON.stringify({
  schemaVersion:1,type:'exec.result',runId:'r2',sessionId:'s2',turnId:'t2',status:'succeeded',
  output:JSON.stringify({content:'bare ok'}),
  usage:{inputTokens:20,outputTokens:10,totalTokens:30},usageSource:'completed_responses',usageIncomplete:false,durationMs:50
 }));
 assert.equal(mBare.content,'bare ok');
 assert.deepEqual(mBare.usage,{input:20,output:10,cached:null,total:30,reasoning:null});

 const mTool=mStream(
  {type:'item.started',item:{id:'t1',type:'tool_call',toolCall:{name:'bash'}}},
  {type:'exec.completed',result:{schemaVersion:1,type:'exec.result',status:'succeeded',output:{content:'x'},usage:{inputTokens:10,output:5,totalTokens:15},usageSource:'completed_responses',usageIncomplete:false}}
 );
 assert.equal(mTool.error,'worker_tool');

 const mIncomplete=mStream(
  {type:'exec.completed',result:{schemaVersion:1,type:'exec.result',status:'succeeded',output:{content:'x'},usage:{inputTokens:10,output:5,totalTokens:15},usageSource:'completed_responses',usageIncomplete:true}}
 );
 assert.equal(mIncomplete.usage,null);
 assert.equal(mIncomplete.diagnostic.reason,'usage_incomplete');

 const mUnavailable=mStream(
  {type:'exec.completed',result:{schemaVersion:1,type:'exec.result',status:'succeeded',output:{content:'x'},usageSource:'unavailable',usageIncomplete:true}}
 );
 assert.equal(mUnavailable.usage,null);

 const mFailLine=JSON.stringify({type:'exec.completed',result:{schemaVersion:1,type:'exec.result',status:'failed',error:{category:'runtime',code:'account_on_hold',message:'Your account is on hold'}}});
 assert.equal(mStream(JSON.parse(mFailLine)).error,'worker_failed');
 assert.equal(W.classifyFailure('',mFailLine,'worker_failed'),'quota_exhausted');

 const mProbeRun=async(_,args)=>args[0]==='--version'?{ok:true,out:'0.9.2'}:{ok:true,out:'--input --output-format --mode --no-ptc --max-steps --output-schema --effort --model'};
 const mUnconfirmed=await T.readMcode('mcode',mProbeRun,{});
 assert.equal(mUnconfirmed.cliReady,true);
 assert.equal(mUnconfirmed.state,'login');
 assert.equal(mUnconfirmed.loginState,'unverified');
 const mConfirmed=await T.readMcode('mcode',mProbeRun,{ROUTELAB_MCODE_LOGIN_CONFIRMED:'1'});
 assert.equal(mConfirmed.state,'ok');
 assert.equal(mConfirmed.version,'0.9.2');
 assert.deepEqual(mConfirmed.models,['MiniMax-M3.1-Flash','MiniMax-M4']);
 assert.deepEqual(mConfirmed.protocolCheck,{headless:true,disableToolsVerified:true,officialUsageReceipt:true});
 const mUnsupported=await T.readMcode('mcode',async()=>({ok:true,out:'basic help only'}),{ROUTELAB_MCODE_LOGIN_CONFIRMED:'1'});
 assert.equal(mUnsupported.state,'unsupported');
}

async function testMultiAgentRouting(){
 // The probe only sees CLI capabilities and operator attestations, never a credentials file.
 const key='fixture-check-only';
 const pin=require('node:crypto').createHash('sha256').update(key).digest('hex');
 const probe=env=>T.readDsh('dsh',async(file,args)=>args[0]==='--version'?
  {ok:true,out:'0.3.0-rc.4'}:{ok:true,out:'Usage: dsh --profile headless --patch <path> --json'},env);
 const onlyKey=await probe({DEEPSEEK_API_KEY:key,ROUTELAB_DSH_WALLET_KEY_SHA256:pin});
 assert.equal(onlyKey.cliReady,true);assert.equal(onlyKey.state,'login');assert.equal(onlyKey.walletBinding,'unbound');
 const login={ROUTELAB_DSH_LOGIN_CONFIRMED:'1'};
 const bad=await T.readDsh('dsh',async()=>({out:'headless --json --patch',auth:true,error:'login'}),login);
 assert.equal(bad.loginState,'login_required');assert.equal(bad.state,'login');
 assert.equal((await T.readDsh(null,null,login)).cliReady,false);
 const probed=await probe(login);
 assert.equal(probed.state,'ok');assert.equal(probed.walletBinding,'unbound');
 assert.equal(probed.quotaMode,'ledger');assert.deepEqual(probed.models,['deepseek-flash','deepseek-v4-pro']);
 const bound={...login,DEEPSEEK_API_KEY:key,ROUTELAB_DSH_WALLET_KEY_SHA256:pin};
 assert.equal((await probe(bound)).walletBinding,'operator_confirmed');
 assert.equal((await probe({...bound,DEEPSEEK_API_KEY:'other'})).walletBinding,'unbound');
 assert.equal((await probe({...bound,ROUTELAB_DSH_PROVIDER:'custom'})).walletBinding,'unbound');
 assert(!JSON.stringify(await probe(bound)).includes(pin));
 assert(!JSON.stringify(await probe(bound)).includes(key));

 // End-to-end 3-Agent execution: Codex unavailable -> dsh handles task 1 -> token_threshold switches task 2 to agy
 const frame=(left=80)=>({state:'ok',windows:[300,10080].map(minutes=>({minutes,remaining:left,reset:null}))});
 const scan=async()=>({
  at:new Date().toISOString(),
  codex:{state:'missing',models:[],windows:[]},
  agy:{...frame(70),models:['gemini-medium','gemini-high'],capabilities:{model:true,effort:true,structured:true}},
  dsh:probed,
  ds:{state:'noKey',models:[]}
 });
 const ledger=openLedger({dir:path.join(dir,'ledger-dsh'),limits:{calls:4,tokens:80000,apiCents:0}});
 const parts=[
  {text:'implement splitCents',role:2,level:'easy',after:[],format:'js'},
  {text:'build calculator script',role:2,level:'normal',after:[1],format:'js'}
 ];
 const runner=executor({
  dir,ledger,scan,limits:{maxCalls:4,switchAfterTokens:50,stopAfterTokens:80000},
  work:async args=>{
   assert(consume(args.grant,args));
   if(args.id==='dsh'){
    assert.equal(args.model,'deepseek-flash');
    assert.equal(args.effort,'off');
   }
   return {content:'function f(){return 1;}',usage:{input:40,output:20,cached:0,total:60}};
  }
 });
 const planId=randomUUID();
 approve(dir,planId);
 runner.begin(planId,{parts});
 await runner.wait();
 const job=runner.status(planId);
 assert.equal(job.state,'completed');
 assert.equal(job.unaccountedCalls,0);
 assert.equal(job.tokens,120);
 assert.deepEqual(job.receipts.map(r=>r.pool),['dsh','agy']);
 assert.equal(job.decisions[1].changes[0].from,'dsh');
 assert.equal(job.decisions[1].changes[0].to,'agy');
 assert.equal(job.decisions[1].changes[0].reason,'token_threshold');
 assert.equal(ledger.view().byPool.dsh.tokens,60);
 assert.equal(ledger.view().byPool.agy.tokens,60);

 // Verify dynamic third-party adapter registration via adapters.register()
 A.register({
  id:'custom_agent',name:'Custom Agent',cli:'custom_agent',kind:'subscription',quotaMode:'ledger',
  abilities:[98,98,98],models:['custom-v1'],
  invocation(model,message){return {args:['--json'],stdin:message}},
  decode(raw){return {content:A.parseContent(raw),usage:{input:10,output:5,cached:0,total:15,reasoning:null}}}
 });
 assert(A.has('custom_agent'));
 assert.equal(A.get('custom_agent').startupTokens,2400);
 assert.throws(()=>A.register({...A.get('custom_agent'),startupTokens:-1}));
 assert.equal(A.register({...A.get('custom_agent'),startupTokens:3100}).startupTokens,3100);
 assert.deepEqual(A.get('custom_agent').abilities,[98,98,98,98,98,98,98]);
 for(const a of A.all())assert.equal(a.abilities.length,7);
 assert.throws(()=>A.register({...A.get('custom_agent'),abilities:[1,2,3,4]}));
 const ledger2=openLedger({dir:path.join(dir,'ledger-custom'),limits:{calls:2,tokens:50000,apiCents:0}});
 const scan2=async()=>({
  at:new Date().toISOString(),
  codex:{state:'missing',models:[],windows:[]},
  agy:{state:'missing',models:[],windows:[]},
  ds:{state:'noKey',models:[]},
  custom_agent:{state:'ok',version:'1.0.0',models:['custom-v1'],quotaMode:'ledger',capabilities:{model:true,structured:true}}
 });
 const runner2=executor({
  dir,ledger:ledger2,scan:scan2,
  work:async args=>{
   assert(consume(args.grant,args));
   assert.equal(args.id,'custom_agent');
   assert.equal(args.model,'custom-v1');
   return {content:'// custom',usage:{input:10,output:5,cached:0,total:15}};
  }
 });
 const p2=randomUUID();approve(dir,p2);runner2.begin(p2,{parts:[parts[0]]});await runner2.wait();
 const job2=runner2.status(p2);
 assert.equal(job2.state,'completed');
 assert.equal(job2.receipts[0].pool,'custom_agent');
 assert.equal(ledger2.view().byPool.custom_agent.tokens,15);
}

(async()=>{
 await testCodecs();
 await testMultiAgentRouting();
 console.log('多 Agent 适配器 · dsh 沙箱补丁、qoder/opencode 解码、本地账本配额切换与动态注册通过。');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
