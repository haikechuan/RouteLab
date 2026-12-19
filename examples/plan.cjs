'use strict';
// A minimal sequential MCP client. Use --demo so no provider or host is contacted.
const {spawn}=require('node:child_process');
const {createInterface}=require('node:readline');
const path=require('node:path');
async function demo(){
 const server=spawn(process.execPath,[path.resolve(__dirname,'../mcp.cjs'),'--demo'],
  {windowsHide:true,stdio:['pipe','pipe','inherit'],env:require('../probes.cjs').childEnv()});
 const lines=createInterface({input:server.stdout})[Symbol.asyncIterator]();
 const timer=setTimeout(()=>server.kill(),10000);
 let id=0;
 const send=msg=>server.stdin.write(JSON.stringify({jsonrpc:'2.0',...msg})+'\n');
 async function request(method,params={}){
  send({id:++id,method,params});
  const reply=JSON.parse((await lines.next()).value);
  if(reply.id!==id||reply.error)throw Error(reply.error?.message||'Unexpected response');
  return reply.result;
 }
 try{
  await request('initialize',{protocolVersion:'2025-11-25',clientInfo:{name:'example',version:'1'},capabilities:{}});
  send({method:'notifications/initialized'});
  const {tools}=await request('tools/list');
  if(!tools.some(t=>t.name==='routelab_plan'))throw Error('Missing planning tool');
  const tasks=[
   {text:'修改按钮文案',role:'前端开发',level:'简单',after:[]},
   {text:'设计并发库存扣减逻辑',role:'后端开发',level:'复杂',after:[]}
  ];
  const reply=await request('tools/call',{name:'routelab_plan',arguments:{tasks}});
  if(reply.isError)throw Error(reply.content[0].text);
  const plan=reply.structuredContent??JSON.parse(reply.content[0].text);
  console.log(JSON.stringify({simulation:plan.simulation,executed:plan.executed,
   assignments:plan.items.map(t=>[t.role,t.assigned])},null,2));
 }finally{
  clearTimeout(timer);
  server.stdin.end();
 }
}
demo().catch(e=>{console.error(e.message);process.exitCode=1});
