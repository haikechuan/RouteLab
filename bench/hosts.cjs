'use strict';
// No model turns. Both real client transports run exactly the same fixed fixture.
const path=require('node:path'),assert=require('node:assert/strict'),{pathToFileURL}=require('node:url');
const {spawn}=require('node:child_process'),{createInterface}=require('node:readline');
const root=path.resolve(__dirname,'..');
const args=[path.join(root,'mcp.cjs'),'--demo'];
const sample={tasks:[{text:'改按钮文案',level:'简单',role:'前端开发',after:[]},{text:'库存并发控制',level:'复杂',role:'后端开发',after:[]}]};
async function verify(label,invoke){
 const call=async(name,args)=>{
  const r=await invoke(name,args);
  const text=JSON.parse(r.content[0].text);
  if(r.structuredContent!=null)assert.deepEqual(r.structuredContent,text);
  return text;
 };
 const plan=await call('routelab_plan',sample);
 assert.deepEqual(plan.items.map(t=>t.assigned),['DeepSeek','Codex']);
 const again=await call('routelab_replan',{planId:plan.planId});
 assert.deepEqual(plan.items,again.items);assert.equal(again.executed,false);
 console.log(label,'OK · plan + replan',plan.items.map(t=>t.assigned));
}
async function dsh(){
 const dir=path.join(root,'.local-tools/dsh/node_modules/@deepseek-ai/dsh-mcp-client');
 const bridge=await import(pathToFileURL(path.join(dir,'lib/index.js')).href);
 const defs=new Map(),dispose=[];
 const tools={register(def){defs.set(def.name,def);return ()=>defs.delete(def.name)}};
 // Newer clients use Cordis fibers to own registrations and teardown.
 const resolveClient=require('node:module').createRequire(require('node:fs').realpathSync(path.join(dir,'lib/index.js')));
 let cordis;
 try{cordis=resolveClient.resolve('@deepseek-ai/cordis')}catch(e){if(e.code!=='MODULE_NOT_FOUND')throw e}
 let ctx;
 if(cordis){
  const {Context}=await import(pathToFileURL(cordis).href);
  ctx=new Context();
  ctx.provide('tools',tools);
  dispose.push(()=>ctx.fiber.dispose());
 }else{
  ctx={root:{},logger:console,tools,effect(f){dispose.push(f())}};
 }
 try{
  await bridge.apply(ctx,{transport:'stdio',serverName:'routelab',command:process.execPath,args,cwd:root,env:require('../probes.cjs').childEnv(),
    startupTimeoutMs:12000,toolCallTimeoutMs:12000,closeTimeoutMs:5000,failOnStartupError:true});
  await verify('DeepSeek Harness MCP client '+require(path.join(dir,'package.json')).version,
   (k,a)=>defs.get('mcp__routelab__'+k).execute(a,{signal:AbortSignal.timeout(12000)}));
 }finally{for(const close of dispose.reverse())await close()}
}
async function codex(){
 const bin=require('../telemetry.cjs').inventory().paths.codex;
 assert(bin,'Codex executable not detected');
 const config=['-c','mcp_servers.routelab.command='+JSON.stringify(process.execPath),'-c','mcp_servers.routelab.args='+JSON.stringify(args)];
 const proc=spawn(bin,['app-server','--stdio',...config],{windowsHide:true,env:require('../probes.cjs').childEnv(),stdio:['pipe','pipe','ignore']});
 let seq=0;const waiting=new Map();
 function request(method,params){
  return new Promise((resolve,reject)=>{
   const id=++seq,t=setTimeout(()=>reject(Error(method+' timed out')),22000);
   waiting.set(id,m=>{clearTimeout(t);if(m.error)reject(Error(method+' '+m.error.message));else resolve(m.result)});
   proc.stdin.write(JSON.stringify({id,method,params})+'\n');
  });
 }
 createInterface({input:proc.stdout}).on('line',l=>{try{const m=JSON.parse(l);if(!m.method)waiting.get(m.id)?.(m)}catch{}});
 try{
  await request('initialize',{clientInfo:{name:'routelab_check',version:require('../package.json').version},capabilities:{experimentalApi:true}});
  proc.stdin.write('{"method":"initialized"}\n');
  const {thread}=await request('thread/start',{ephemeral:true,sandbox:'read-only',cwd:root});
  const server=await request('mcpServerStatus/list',{threadId:thread.id,serverName:'routelab',detail:'toolsAndAuthOnly'});
  assert(server.data.some(x=>x.name==='routelab'&&x.tools.routelab_plan),'tools missing');
  await verify('Codex app-server',(tool,a)=>request('mcpServer/tool/call',{threadId:thread.id,server:'routelab',tool,arguments:a}));
 }finally{proc.stdin.end();proc.kill()}
}
(async()=>{
 for(const [key,fn]of Object.entries({dsh,codex})){
  if(process.argv[2]&&process.argv[2]!==key)continue;
  try{await fn()}catch(e){console.error(key,e.message.slice(0,260));process.exitCode=1}
 }
})();
