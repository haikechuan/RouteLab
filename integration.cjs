'use strict';
// Run with Node 24+. An optional argument points at an installed Agent Autoloop app directory.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const child=require('node:child_process'),{pathToFileURL}=require('node:url');
const assert=require('node:assert/strict'),R=require('./router.js');
const {createInterface}=require('node:readline');
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'routelab-'));
const host=process.argv[2]?path.resolve(process.argv[2]):null;
const profile=path.join(temp,'sample.profile.json');
const setScene=scene=>{
 const s=R.init();R.applyPreset(s,scene);
 fs.writeFileSync(profile,JSON.stringify(R.profile(s)));
};
async function mcp(){
 setScene('daily');
 const client=child.spawn(process.execPath,[path.join(__dirname,'mcp.cjs'),'--profile',profile],
   {cwd:temp,stdio:['pipe','pipe','inherit'],windowsHide:true});
 const lines=createInterface({input:client.stdout})[Symbol.asyncIterator]();
 let id=0;
 const send=o=>client.stdin.write(JSON.stringify({jsonrpc:'2.0',...o})+'\n');
 async function request(method,params){
   send({id:++id,method,params});
   const reply=JSON.parse((await lines.next()).value);
   assert.equal(reply.id,id);assert(!reply.error);return reply.result;
 }
 const timer=setTimeout(()=>client.kill(),10000);
 try{
  const initialized=await request('initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'test',version:'1'},capabilities:{}});
  assert(initialized.capabilities.tools);send({method:'notifications/initialized'});
  assert.equal((await request('tools/list')).tools.length,2);
  const call=async(name,args)=>JSON.parse((await request('tools/call',{name,arguments:args})).content[0].text);
  const first=await call('routelab_plan',{tasks:[
   {text:'改按钮文字',role:'前端开发',level:'简单',why:'仅调整文字'},
   {text:'库存一致性',role:'后端开发',level:'复杂',after:[1]}]});
  const picks=r=>r.items.map(t=>t.assigned);
  assert.deepEqual(picks(first),['DeepSeek','Codex']);
  const again=()=>call('routelab_replan',{planId:first.planId});
  setScene('apiZero');assert.deepEqual(picks(await again()),['Antigravity','Codex']);
  setScene('monthEnd');assert.deepEqual(picks(await again()),['Codex','Codex']);
  setScene('zero');assert.equal((await again()).paused,2);
  fs.writeFileSync(profile,'{}');
  assert((await request('tools/call',{name:'routelab_replan',arguments:{planId:first.planId}})).isError);
  console.log('MCP stdio · 一次拆解后依次读取 API 耗尽、月末、全部耗尽和错误配置，结果正确。');
 }finally{clearTimeout(timer);client.stdin.end();client.kill()}
}
async function autoloop(){
 setScene('daily');
 let plugin,contract;
 if(host){
  const dir=path.join(temp,'plugins','routelab');
  fs.mkdirSync(dir,{recursive:true});
  for(const name of ['agent.ts','cli.cjs','router.js','bridge.cjs','telemetry.cjs'])fs.copyFileSync(path.join(__dirname,name),path.join(dir,name));
  process.env.AGENT_AUTOLOOP_HOME=temp;
  const loader=await import(pathToFileURL(path.join(host,'host','plugins.ts')).href);
  plugin=await loader.loadPlugin('routelab','agent');
  contract=await import(pathToFileURL(path.join(host,'worker','contract.ts')).href);
 }else plugin=(await import('./agent.ts')).default;
 const contextFile=path.join(temp,'context.json');
 const events=[{subject:'示例',type:'test',sourceName:'test',summary:'修改前端文案；开发并发控制'}];
 fs.writeFileSync(contextFile,JSON.stringify({events}));
 for(const task of ['修改前端文案；开发并发控制','@event']){
  const rule={name:'分工预演',prompt:'ROUTELAB '+task};
  const prompt=contract?contract.promptFor({rule,askFirst:[],context:{events,answers:[],timers:[],waiting:[],open:[],decided:[]}},contextFile):rule.prompt;
  const [file,...args]=plugin.command({prompt,contextFile});
  assert.equal(file,process.execPath);
  const raw=child.spawnSync(file,args,{cwd:temp,encoding:'utf8',timeout:5000,windowsHide:true,env:{...process.env,ROUTELAB_PROFILE:profile,ROUTELAB_LIVE:'0'}});
  if(raw.error)throw raw.error;
  assert.equal(raw.status,0,raw.stderr);assert(!plugin.read(raw.stdout,null,'').text);
  const msg=plugin.read(raw.stdout,raw.status,raw.stderr);
  assert.match(msg.text,/#1 DeepSeek \/ #2 Codex/);
  if(contract){
   const seen=contract.readMessage(msg.text);
   assert.equal(seen.outcome,'done');assert.match(seen.summary,/#1 DeepSeek \/ #2 Codex/);
   assert(!seen.problem);
  }
 }
 console.log('AutoLoop · '+(host?'本机加载器、宿主提示词与回执解析':'插件命令与返回')+' 均通过，验证了固定任务和事件摘要。');
}
(async()=>{
 try{await mcp();await autoloop()}
 finally{fs.rmSync(temp,{recursive:true,force:true})}
})().catch(err=>{console.error(err);process.exitCode=1});
