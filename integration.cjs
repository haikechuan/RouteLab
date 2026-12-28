'use strict';
// Run with Node 24+. An optional argument points at an installed Agent Autoloop app directory.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const child=require('node:child_process'),{pathToFileURL}=require('node:url');
const assert=require('node:assert/strict'),R=require('./router.js');
const {createInterface}=require('node:readline');
const {childEnv}=require('./probes.cjs');
const env=childEnv();
const adapterFiles=['agent.ts','cli.cjs','router.js','reason-catalog.js','freshness.cjs','bridge.cjs','telemetry.cjs','probes.cjs','package.json'];
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'routelab-'));
const host=process.argv[2]?path.resolve(process.argv[2]):null;
const profile=path.join(temp,'sample.profile.json');
const setScene=scene=>{
 const s=R.init();R.applyPreset(s,scene);
 fs.writeFileSync(profile,JSON.stringify(R.profile(s)));
};
function cli(){
 const fixture=path.join(temp,'cli');
 fs.mkdirSync(fixture);
 const copy=name=>fs.copyFileSync(path.join(__dirname,name),path.join(fixture,name));
 copy('cli.cjs');copy('package.json');
 const invoke=(args,input='',ok=true)=>{
  const result=child.spawnSync(process.execPath,[path.join(fixture,'cli.cjs'),...args],{
   env,cwd:temp,encoding:'utf8',timeout:5000,windowsHide:true,input
  });
  if(result.error)throw result.error;
  assert.equal(result.status,ok?0:1,result.stderr);
  return (ok?result.stdout:result.stderr).trim();
 };
 // Help, version and config work even with the entire probe stack absent.
 assert.match(invoke(['--help']),/标准输入/);
 assert.equal(invoke(['--version']),require('./package.json').version);
 const cfg=JSON.parse(invoke(['--profile',profile,'--config','--verified-only','--board'])).mcpServers.routelab;
 assert.deepEqual(cfg.args.slice(1),['--board','--verified-only','--profile',profile]);
 assert.match(invoke(['--demo','--dsh']),/--demo/);
 assert.match(invoke(['--codex']),/--live/);
 assert.doesNotMatch(invoke(['--config']),/--alma/);
 assert.deepEqual(JSON.parse(invoke(['--config','--alma'])).mcpServers.routelab.args.slice(1),['--alma','--live']);
 for(const bad of [['--alma','--demo'],['--demo','--verified-only'],['--scan','--desktop'],['--demo','--profile',profile],
   ['--live','--live'],['--profile'],['--config','--execute'],['--config','--unknown'],
   ['--config','--stdin'],['--board'],['--demo','private-text']]){
  const msg=invoke(bad,'',false);
  assert.doesNotMatch(msg,/Cannot find module|private-text/);
 }
 for(const name of adapterFiles)if(!['cli.cjs','package.json','telemetry.cjs'].includes(name))copy(name);
 setScene('apiTiny');
 assert.equal(JSON.parse(invoke(['--stdin','--demo'],'1+1')).items[0].tokens,500);
 assert.match(invoke(['--demo'],'a'.repeat(1801),false),/1800/);
 assert.match(invoke(['--demo'],'',false),/1800/);
 // Local doubles only. No writes to the real board or access to providers.
 fs.writeFileSync(path.join(fixture,'telemetry.cjs'),[
  'exports.scan=async()=>({at:new Date().toISOString()});',
  'exports.apply=(s,_,opts)=>{s.resourceNotes={strict:opts.strict,cash:s.pools.ds.cash};return {s}};'
 ].join('\n'));
 fs.writeFileSync(path.join(fixture,'build.cjs'),'module.exports=(_,v)=>console.log(JSON.stringify(v.state.resourceNotes));');
 const desktop=invoke(['--desktop','--profile',profile]);
 assert.equal(JSON.parse(desktop).cash,5);
 assert.equal(invoke(['--profile='+profile,'--desktop']),desktop);
 const scan=JSON.parse(invoke(['--profile',profile,'--scan','--verified-only']));
 assert.deepEqual(scan.notes,{strict:true,cash:5});
 console.log('CLI · 帮助与版本无需探针，标准输入、配置白名单、参数顺序、互斥和本机预览配置通过。');
}
async function mcp(){
 setScene('daily');
 const client=child.spawn(process.execPath,[path.join(__dirname,'mcp.cjs'),'--profile',profile],
   {cwd:temp,stdio:['pipe','pipe','inherit'],windowsHide:true,env});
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
  for(const name of adapterFiles)fs.copyFileSync(path.join(__dirname,name),path.join(dir,name));
  process.env.AGENT_AUTOLOOP_HOME=temp;
  const loader=await import(pathToFileURL(path.join(host,'host','plugins.ts')).href);
  plugin=await loader.loadPlugin('routelab','agent');
  contract=await import(pathToFileURL(path.join(host,'worker','contract.ts')).href);
 }else plugin=(await import('./agent.ts')).default;
 const contextFile=path.join(temp,'context.json');
 const events=[{subject:'示例',type:'test',sourceName:'test',summary:'修改前端文案；开发并发控制'}];
 fs.writeFileSync(contextFile,JSON.stringify({events}));
 assert.throws(()=>plugin.command({prompt:'ROUTELAB one\n  ROUTELAB two',contextFile}),/多行 ROUTELAB/);
 for(const prompt of ['ROUTELAB','ROUTELAB '+'a'.repeat(1801),'no directive']){
  assert.throws(()=>plugin.command({prompt,contextFile}),/ROUTELAB/);
 }
 const run=(file,args,context=contextFile)=>child.spawnSync(file,args,{
  cwd:temp,encoding:'utf8',timeout:5000,windowsHide:true,
  env:{...env,AGENT_AUTOLOOP_CONTEXT:context,ROUTELAB_PROFILE:profile,ROUTELAB_LIVE:'0'}
 });
 for(const task of ['修改前端文案；开发并发控制','@event','修改前端文案'+'界'.repeat(1600)+'；开发并发控制']){
  const rule={name:'分工预演',prompt:'ROUTELAB '+task};
  const prompt=contract?contract.promptFor({rule,askFirst:[],context:{events,answers:[],timers:[],waiting:[],open:[],decided:[]}},contextFile):rule.prompt;
  const [file,...args]=plugin.command({prompt,contextFile});
  assert.equal(file,process.execPath);
  assert.equal(args.length,3);
  assert.equal(args[1],'--autoloop');
  assert.match(args[2],/^(event|0-easy-auto,1-hard-auto)$/);
  assert(!args.includes(task)&&!args.includes(Buffer.from(task).toString('base64url')));
  if(task==='@event'){
   const bad=run(file,args,profile);
   assert.match(plugin.read(bad.stdout,bad.status,bad.stderr).error,/未生成建议/);
  }
  const raw=run(file,args);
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
 console.log('AutoLoop · '+(host?'本机加载器、宿主提示词与回执解析':'插件命令与返回')+' 均通过，已检查长任务、重复指令和事件摘要。');
}
(async()=>{
 try{cli();await mcp();await autoloop()}
 finally{fs.rmSync(temp,{recursive:true,force:true})}
})().catch(err=>{console.error(err);process.exitCode=1});
