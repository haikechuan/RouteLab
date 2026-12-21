'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {permit,approve}=require('../approve.cjs');
const {executor}=require('../execution.cjs');
const {queue,session}=require('../mcp.cjs');
const R=require('../router.js'),T=require('../telemetry.cjs');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rl-control-'));
process.env.ROUTELAB_HOME=path.join(dir,'home');
const init={id:0,jsonrpc:'2.0',method:'initialize',params:{protocolVersion:'2025-11-25'}};
const rpc=(id,method,params)=>({id,jsonrpc:'2.0',method,params});
const call=(id,name,args)=>rpc(id,'tools/call',{name:'routelab_'+name,arguments:args});
const plan=(text,role='通用编码')=>call(1,'plan',{tasks:[{role,text,level:'简单',after:[]}]});
const data={parts:[{role:2,level:'easy',text:'test',after:[]}]};
function tickets(){
 const expire=file=>fs.utimesSync(file,1,1);
 const id=randomUUID(),file=permit(dir,id),runner=executor({dir});
 approve(dir,id);assert.throws(()=>approve(dir,id));
 expire(file);assert.throws(()=>runner.begin(id,data),/失效/);
 approve(dir,id);assert(Date.now()-fs.statSync(file).mtimeMs<5000);
 expire(file);fs.writeFileSync(file,'keep');expire(file);
 assert.throws(()=>approve(dir,id));assert.equal(fs.readFileSync(file,'utf8'),'keep');
 fs.unlinkSync(file);approve(dir,id);expire(file);
 const alias=path.join(dir,'alias');fs.linkSync(file,alias);
 assert.throws(()=>approve(dir,id));fs.unlinkSync(alias);
 const other=randomUUID(),link=permit(dir,other);
 try{
  fs.symlinkSync(file,link);
  assert.throws(()=>approve(dir,other));assert.throws(()=>runner.begin(other,data));
  assert(fs.lstatSync(link).isSymbolicLink());
 }catch(e){if(e.code!=='EPERM'||process.platform!=='win32')throw e}
 fs.mkdirSync(path.join(dir,id));assert.throws(()=>approve(dir,id),/已经启动/);
 assert(fs.statSync(file).mtimeMs<2000);
}
function profile(){
 const profile=path.join(dir,'test.json'),write=x=>fs.writeFileSync(profile,JSON.stringify(x));
 write(null);
 const h=session({profile});h(init);
 const roles=()=>h(rpc(2,'tools/list')).result.tools[0].inputSchema.properties.tasks.items.properties.role.enum;
 assert.deepEqual(roles(),R.roles);
 assert(h(plan('demo')).result.isError);
 const s=R.init();s.roleIds=[...R.defaultRoles,'tester'];s.roleLabels={tester:'用例设计'};
 s.prefer.push('agy');s.tokens.push(1000);s.locked.push(false);
 for(const a of Object.values(s.abilities))a.push(90);
 write(R.profile(s));assert.equal(roles().at(-1),'用例设计');
 assert.match(h(rpc(4,'prompts/get',{name:'plan'})).result.messages[0].content.text,/用例设计/);
 const {planId}=h(plan('demo','用例设计')).result.structuredContent;
 const replan=()=>h(call(5,'replan',{planId})).result;
 assert.equal(replan().structuredContent.items[0].role,'用例设计');
 write(null);assert(replan().isError);
 s.roleIds[R.defaultRoles.length]='design';write(R.profile(s));assert(replan().isError);
 write(R.profile(R.init()));assert(replan().isError);
 for(const text of ['实现 GET /api/orders 接口','修复 /usage 输出解析','支持 https:// 网址校验','PUT /v2/path/:id']){
  assert(h(plan(text)).result.structuredContent,text);
 }
 for(const text of ['C:\\temp\\out','本机D:/demo','\\\\host\\file','/home/u','/etc/passwd','~/.ssh','../tmp',
   'https://example.org','http://localhost:3030','http://[::1]','file:///tmp/out','cmd /c test','bash -lc test',
   'powershell -NoProfile -Command test','sh -c test','node -e test','$(id)','ghp_'+'a'.repeat(16),'sk-'+'a'.repeat(20)]){
  const m=plan(text);assert(h(m).result.isError,text);
  const other=plan('ok');other.params.arguments.tasks[0].why=text;assert(h(other).result.isError,text);
 }
}
async function cancel(){
 let signal,release;
 const runner=executor({dir,scan:s=>{signal=s;return new Promise(()=>{})}});
 const h=session({runner,demo:true});h(init);
 const {planId}=h(plan('test')).result.structuredContent;
 approve(dir,planId);
 const sent=[],enqueue=queue(h,()=>new Promise(r=>{release=r}),x=>sent.push(x));
 const push=x=>enqueue(JSON.stringify(x));
 await push(call(2,'execute',{planId}));
 const waiting=push(call(3,'progress',{planId,waitSeconds:15}));
 const blocked=push(call(4,'status',{}));
 await Promise.resolve();
 const ping=push(rpc(5,'ping')),cancelled=push(call(6,'cancel',{planId}));
 assert.equal(signal.aborted,true);
 let timer;
 try{
  await Promise.race([Promise.all([waiting,ping,cancelled]),new Promise((_,fail)=>{timer=setTimeout(()=>fail(Error('blocked')),1000)})]);
 }finally{clearTimeout(timer);release({})}
 assert(sent.some(x=>x.id===5));assert.equal(sent.find(x=>x.id===3).result.structuredContent.state,'cancelled');
 const result=runner.status(planId);
 assert.equal(result.unaccountedCalls,0);assert.equal(result.tokens,0);
 assert.deepEqual(result.receipts,[]);assert(Number.isInteger(result.initialScanMs));
 await blocked;
 const ac=new AbortController();ac.abort();await assert.rejects(T.scan(ac.signal),{name:'AbortError'});
}
async function errors(){
 const id=randomUUID(),r=executor({dir,scan:async()=>{throw Error('private data')}});
 approve(dir,id);r.begin(id,data);await r.wait();assert.equal(r.status(id).state,'interrupted');
 let scans=0;
 const other=randomUUID(),after=executor({dir,scan:async()=>{
  if(scans++)throw Error('private data');
  return {at:new Date().toISOString(),codex:{state:'ok',models:['gpt-sol'],
   windows:[300,10080].map(minutes=>({minutes,remaining:90,reset:null}))},
   agy:{state:'missing',models:[],windows:[]},ds:{state:'noKey',models:[]}};
 },work:async()=>({content:'fixture',usage:{total:15}})});
 approve(dir,other);after.begin(other,data);await after.wait();
 const job=after.status(other);
 assert.equal(job.state,'interrupted');assert.equal(job.tokens,15);
 assert.equal(job.unaccountedCalls,0);assert.equal(job.receipts[0].usageStatus,'confirmed');
 assert(Number.isInteger(job.receipts[0].scanMs));assert.deepEqual(fs.readdirSync(path.join(dir,other)),[]);
 const syncId=randomUUID(),sync=executor({dir,scan:()=>{sync.cancel(syncId);throw Error('private data')}});
 approve(dir,syncId);sync.begin(syncId,data);await sync.wait();
 assert.equal(sync.status(syncId).state,'cancelled');
}
async function main(){
 const stderr=[],log=console.error;
 try{
  console.error=(...args)=>stderr.push(args.join(' '));
  tickets();profile();await cancel();await errors();
 }finally{console.error=log}
 assert.match(stderr.join(' '),/profile · invalid/);assert.match(stderr.join(' '),/execution · scan/);
 assert(!stderr.join(' ').includes(dir));assert.doesNotMatch(stderr.join(' '),/private data/);
 console.log('控制通道、探针中止、审批续期、热更新、输入边界和脱敏日志通过。');
}
main().finally(()=>fs.rmSync(dir,{recursive:true,force:true}));
