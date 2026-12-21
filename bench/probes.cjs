'use strict';
// Fake local shims and in-memory responses only. No real account or network traffic.
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const cp=require('node:child_process');
const launches=[];
const capture=(file,args,options)=>{launches.push({file,options});return ''};
const {execFileSync,execFile}=cp;
cp.execFileSync=cp.execFile=capture;
const P=require('../probes.cjs');
Object.assign(cp,{execFileSync,execFile});
const T=require('../telemetry.cjs'),R=require('../router.js'),B=require('../bridge.cjs');
const checkpoint=require('../checkpoint.cjs');
const now=Date.UTC(2030,6,12,10);
const iso=ms=>new Date(ms).toISOString();
const check=(remaining,reset=null)=>checkpoint({state:'ok',windows:[{minutes:300,remaining,reset}]},now).action;
assert.equal(check(100),'continue');assert.equal(check(99),'verify');
assert.equal(check(1,iso(now+1)),'checkpoint');assert.equal(check(2,iso(now+1)),'continue');
assert.equal(check(100,iso(now-1)),'verify');
assert.equal(P.allowedDir('c:\\TeSt\\work','C:\\test\\Work',true),false);
assert.equal(P.allowedDir('\\\\server\\share','C:\\work',true),false);
assert.equal(P.allowedDir('foo','C:\\work',true),false);assert.equal(P.allowedDir(process.cwd()),false);
const env=P.childEnv({DEEPSEEK_API_KEY:'private',OPENAI_API_KEY:'private',GH_TOKEN:'private',NODE_OPTIONS:'private',PATH:'.'});
assert(!JSON.stringify(env).includes('private'));assert.equal(env.PATH,'');
function windowsEnvironment(){
 const fixture={DEEPSEEK_API_KEY:'fixture-secret',OPENAI_API_KEY:'fixture-secret',GH_TOKEN:'fixture-secret',
  ROUTELAB_DSH_WALLET_KEY_SHA256:'fixture-secret',HTTPS_PROXY:'http://user:fixture-secret@localhost:8080'};
 const old=Object.fromEntries(Object.keys(fixture).map(k=>[k,process.env[k]]));
 try{
  Object.assign(process.env,fixture);
  P.refreshPath();P.executable('fake-probe',[]);
  assert.throws(()=>P.openOperator('invalid',()=>{}));
  P.openOperator('http://127.0.0.1:10000/#'+'a'.repeat(64),()=>{});
  const names=launches.map(x=>path.win32.basename(x.file));
  assert.deepEqual(names,process.platform==='win32'?['reg.exe','explorer.exe']:['explorer.exe']);
  for(const {file,options} of launches){
   assert(path.win32.isAbsolute(file));assert(options.windowsHide);
   assert.deepEqual(options.env,P.childEnv());
   assert(!JSON.stringify(options.env).includes('fixture-secret'));
  }
 }finally{
  for(const [k,v] of Object.entries(old))if(v===undefined)delete process.env[k];else process.env[k]=v;
 }
}
windowsEnvironment();
const root=fs.mkdtempSync(path.join(os.tmpdir(),'routelab-probe-'));
async function wrappers(){
 const bin=path.join(root,'node_modules','@openai','codex','bin');
 fs.mkdirSync(bin,{recursive:true});
 const entry=path.join(bin,'codex.js');
 fs.writeFileSync(entry,[
  "if(process.argv[2]!=='app-server')process.exit(1);",
  "const send=(id,result)=>console.log(JSON.stringify({id,result}));",
  "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{",
  "const {id}=JSON.parse(line);if(id===1)send(1,{});",
  "if(id===2)send(2,{rateLimits:{primary:{windowDurationMins:300,usedPercent:0},secondary:{windowDurationMins:10080,usedPercent:0}}});",
  "if(id===3)send(3,{data:[{model:'unit-model'}]});if(id===4)send(4,{});});"
 ].join('\n'));
 const cmd=path.join(root,'codex.cmd');
 for(const [ext,ref] of [['cmd','%dp0%\\'],['bat','%~dp0'],['ps1','$basedir/']]){
  const file=path.join(root,'codex.'+ext);
  fs.writeFileSync(file,'"node" "'+ref+'node_modules/@openai/codex/bin/codex.js" %*\nexit 1');
  assert.deepEqual(P.resolveCli(file),{file:process.execPath,args:[entry]});
 }
 if(process.platform==='win32'){
  assert.equal(T.executable('codex',[root]),cmd);
  assert.deepEqual(B.discover([root]),['codex']);
 }
 const result=await T.readCodex(cmd);
 assert.equal(result.state,'ok');assert.deepEqual(result.models,['unit-model']);
 fs.writeFileSync(cmd,'@echo this is not a known shim');
 assert.equal(P.resolveCli(cmd),null);
}
const agyData='Gemini 旗舰 & 快速\tFive Hour Limit Remaining\t94%\t2h 15m\nGemini 旗舰 & 快速\tWeekly Limit Remaining\t91%\t2030-07-15T12:30:00Z';
const agyJson=JSON.stringify({status:'SUCCESS',num_turns:0,response:agyData,session_id:'private-fixture',
 usage:{id:'private-fixture'},command:{name:'usage',data:{groups:[
  {name:'Gemini 旗舰 & 快速',description:'private-fixture',buckets:[
   {id:'private-fixture',window:'5h',remaining_fraction:0.29},
   {id:'private-fixture',window:'weekly',remaining_fraction:0.72}
  ]}
 ]}}});
async function agy(){
 for(const duration of ['2h 15m','2hr 15min','2hrs, 15mins','2h, 15m','2hr,15m','Resets in 2 HOURS, 15 minutes','2h,  15m']){
  assert.equal(T.resetAt(duration,now),iso(now+135*60000),duration);
  assert.equal(T.parseAgy(agyData.replace('2h 15m',duration),undefined,now).windows[0].reset,iso(now+135*60000));
 }
 assert.equal(T.resetAt('1d, 1hr, 2min, 3sec',now),iso(now+90123000));
 for(const invalid of ['2hr,','2hr,,15min','2hr 15hr','2hr 15min ago','2,000h'])assert.equal(T.resetAt(invalid,now),null);
 assert.equal(T.resetAt('2030/07/15 12:30:00',now),new Date(2030,6,15,12,30).toISOString());
 assert.equal(T.resetAt('2030年7月15日 12:30:00',now),new Date(2030,6,15,12,30).toISOString());
 assert.equal(T.resetAt('123',now),null);
 const x=T.parseAgy(agyData,['Other','Gemini 旗舰 & 快速'],now);
 assert.equal(x.state,'ok');assert.deepEqual(x.groups,['Gemini 旗舰 & 快速']);
 assert.equal(x.windows[0].reset,iso(now+135*60000));
 assert.equal(x.windows[1].reset,'2030-07-15T12:30:00.000Z');
 const probe=async(version,direct,num_turns,expectedJson=false,output=agyJson)=>{
  let calls=0;
  const answer=await T.readAgy('agy',async(file,args)=>{
   const [arg]=args;
   if(arg==='usage')assert.deepEqual(args,expectedJson?['usage','--json']:['usage']);
   const help='  models   list\n  --print --output-format --disable-slash-commands --input-format --json-schema --settings --sandbox --model\n'+(direct?' usage  stats':'');
   const out={'--version':version,'--help':help,models:'new-model:free\tSynthetic',usage:expectedJson?output:agyData,
     '-p':JSON.stringify({response:agyData,command:{name:'usage'},status:'SUCCESS',num_turns})}[arg];
   if(arg==='-p'||arg==='usage'){assert.equal(arg,direct?'usage':'-p');calls++}
   return {ok:true,out,help};
  });
  return {answer,calls};
 };
 const legacy=await probe('1.5.19',false,0);
 assert.deepEqual(legacy.answer.hints,[]);
 assert.equal(legacy.answer.state,'ok');assert.deepEqual(legacy.answer.models,['new-model:free']);
 for(const version of ['1.5.21','unknown']){
  const old=await probe(version,true,0);
  assert.equal(old.answer.state,'ok');assert.equal(old.answer.windows[0].remaining,94);
 }
 for(const version of ['1.5.22','1.6.0','2.0.0']){
  const modern=await probe(version,true,0,true);
  assert.equal(modern.answer.state,'ok');assert.equal(modern.answer.source,'agy usage --json');
  assert.equal(modern.calls,1);assert.equal(modern.answer.windows[0].remaining,29);
  assert(!JSON.stringify(modern.answer).includes('private-fixture'));
 }
 for(const bad of [agyData,'{private-fixture',JSON.stringify({status:'SUCCESS',num_turns:0,command:{name:'usage'},response:agyData}),
   agyJson.replace('SUCCESS','ERROR'),agyJson.replace('"num_turns":0','"num_turns":1'),agyJson.replace('"usage","data"','"other","data"')]){
  const broken=await probe('1.6.0',true,0,true,bad);
  assert.equal(broken.calls,1);assert.equal(broken.answer.state,'invalid');assert.deepEqual(broken.answer.windows,[]);
 }
 assert.equal((await probe('2.1.0',false,0)).calls,0);
 assert.equal((await probe('1.5.13',false,1)).answer.state,'invalid');
 let listing=false;
 async function slowUsage(file,args,deadline){
  const [arg]=args;
  if(arg==='--help')return {help:'  models   list\n  usage   stats'};
  if(arg==='--version')return {out:'1.6.0'};
  if(arg==='models'){
   listing=true;
   await new Promise(resolve=>setImmediate(resolve));
   listing=false;
   return {ok:true,out:'gemini-medium'};
  }
  assert.deepEqual(args,['usage','--json']);
  assert(listing,'dedicated quota and model probes must overlap');
  assert(deadline<=20000,'bounded wait');
  return deadline>=10000?{ok:true,out:agyJson}:{ok:false,error:'timeout'};
 }
 assert.equal((await T.readAgy('agy',slowUsage)).state,'ok');
 const mismatch=await T.readAgy('agy',(...args)=>args[1][0]==='models'?{ok:false,auth:true,error:'login'}:
   args[1][0]==='usage'?{ok:true,out:agyJson}:slowUsage(...args));
 assert.equal(mismatch.account,'check-account');assert.equal(mismatch.state,'ok');
 assert.equal(mismatch.models.length,0);assert.match(mismatch.hints[0],/账号/);
 const late=await T.readAgy('agy',(...args)=>args[1][0]==='usage'?{ok:false,error:'timeout'}:slowUsage(...args));
 assert.equal(late.state,'timeout');assert.deepEqual(late.windows,[]);
 assert(late.models.length);assert.equal(late.account,'unknown');
}
async function cache(){
 let clock=now,calls=0,release;
 const get=T.collector(async()=>{
  const n=++calls;
  if(n===1)await new Promise(resolve=>{release=resolve});
  return {n,codex:{windows:[{reset:iso(now-1)},{reset:iso(now+100)}]}};
 },()=>clock);
 const warm=get();await Promise.resolve();const a=get(true),b=get(true);
 release();assert.equal((await warm).n,1);assert.equal((await a).n,2);assert.equal((await b).n,2);
 clock+=200;assert.equal((await get()).n,2);
 clock+=400;assert.equal((await get()).n,3);
 clock+=2000;assert.equal((await get()).n,3);
 const fresh=await get.fresh(new AbortController().signal);assert.equal(fresh.n,4);assert.equal((await get()).n,4);
 let finish;
 const racing=T.collector(signal=>signal?{n:2}:new Promise(resolve=>{finish=resolve}),()=>clock);
 const old=racing();await Promise.resolve();
 await racing.fresh(new AbortController().signal);finish({n:1});
 assert.equal((await old).n,2);assert.equal((await racing()).n,2);
}
async function network(){
 const key=process.env.DEEPSEEK_API_KEY,fetch=global.fetch;
 try{
  process.env.DEEPSEEK_API_KEY='fixture-not-a-key';
  for(const [expected,fn] of [['login',()=>new Response('',{status:401})],['login',()=>new Response('',{status:403})],
   ['blocked',()=>new Response('',{status:402})],['limited',()=>new Response('',{status:429})],
   ['invalid',()=>new Response('{}')],['timeout',()=>{throw new DOMException('fixture-not-a-key','TimeoutError')}],
   ['network',()=>{throw Error('fixture-not-a-key')}]]){
   global.fetch=async url=>url.endsWith('/models')?Response.json({data:[]}):fn();
   assert.equal((await T.deepseek()).state,expected);
  }
 }finally{
  global.fetch=fetch;if(key===undefined)delete process.env.DEEPSEEK_API_KEY;else process.env.DEEPSEEK_API_KEY=key;
 }
}
(async()=>{
 const orig=console.error,logs=[];
 try{
  const telemetry={at:iso(Date.now()),codex:T.codexResult(),agy:T.parseAgy(''),ds:{models:[]},alma:{models:[],usage:[]}};
  for(const strict of [true,false]){
   const s=R.init(),id=R.addModel(s,'manual','api');
   T.apply(s,telemetry,{strict,profile:true});
   assert.equal(s.pools[id].enabled,!strict);assert.match(s.resourceNotes[id],/未核验/);
  }
  await wrappers();await cache();
  console.error=(...xs)=>logs.push(xs.join(' '));
  await agy();await network();
  assert(!/fixture-not-a-key|private-fixture/.test(logs.join('')));
  for(const label of ['401','429','结构异常','超时','网络错误'])assert(logs.join('').includes(label));
  console.log('探测入口、窗口、分组、刷新竞争、故障分类与诊断脱敏通过。');
 }finally{
  console.error=orig;
  fs.rmSync(root,{recursive:true,force:true});
 }
})().catch(e=>{console.error(e);process.exitCode=1});
