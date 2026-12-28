'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const net=require('node:net'),{createInterface}=require('node:readline');
const {setTimeout:delay}=require('node:timers/promises');
const {address}=require('../gateway.cjs'),{start}=require('../local-server.cjs');
const {consume}=require('../ledger.cjs'),R=require('../router.js');
const frame=(models=[],remaining=80)=>({state:models.length?'ok':'missing',windows:[300,10080].map(minutes=>({minutes,remaining,reset:null})),models,capabilities:{model:true,structured:true}});
const inventory=(c=['gpt-6.2-sol'],a=[])=>({at:new Date().toISOString(),codex:frame(c),agy:frame(a),ds:{state:'noKey',models:[]}});
const task=(text='整理数据',extra={})=>({text,role:R.roles[2],level:'常规',after:[],...extra});
function temp(t){
 const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-offline-'));
 t.after(()=>fs.rmSync(base,{recursive:true,force:true,maxRetries:6,retryDelay:80}));
 return base;
}
async function fixture(t,options={}){
 const base=options.base??fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-svc-')),clients=new Set();
 let calls=0,probes=0;
 const service=await start({base,mode:'replay_benchmark',scan:async()=>{probes++;return {...inventory(),at:new Date(options.clock?.()??Date.now()).toISOString()}},work:async args=>{
  assert(consume(args.grant,args));calls++;args.onSubmission(true);
  return {usage:{input:21,output:9,total:30},content:'offline test'};
 },...options});
 t.after(async()=>{for(const c of clients)c.destroy();await service.close();if(!options.base)fs.rmSync(base,{recursive:true,force:true,maxRetries:6})});
 async function ui(action,params={},expected=200){
  const r=await fetch(service.origin+'/operator',{method:'POST',headers:{Origin:service.origin,Authorization:'Bearer '+service.operatorUrl.split('#')[1],'Content-Type':'application/json'},body:JSON.stringify({action,...params})});
  const x=await r.json();assert.equal(r.status,expected,x.error||action);return x;
 }
 async function peer(initialize=true){
  const socket=net.connect(address(base));clients.add(socket);
  const lines=createInterface({input:socket})[Symbol.asyncIterator]();
  let id=0;
  const rpc=async(method,params)=>{
   socket.write(JSON.stringify({jsonrpc:'2.0',method,id:++id,params})+'\n');
   const reply=JSON.parse((await lines.next()).value);assert.equal(reply.id,id);return reply;
  };
  if(initialize)assert((await rpc('initialize',{protocolVersion:'2025-11-25'})).result);
  const raw=(name,args={})=>rpc('tools/call',{name:'routelab_'+name,arguments:args});
  const tool=async(name,args)=>{const r=await raw(name,args);assert(!r.error&&!r.result.isError,r.error?.message||r.result?.content?.[0]?.text);return r.result.structuredContent};
  return Object.assign(tool,{rpc,raw,close:()=>socket.destroy()});
 }
 const find=async id=>(await ui('state')).list.find(x=>x.preview.planId===id);
 async function run(host,tasks){
  const {planId:id}=await host('plan',{tasks});
  const {nonce}=await find(id);
  await ui('confirm',{id,nonce,consent:true});
  for(let i=0;i<150;i++){
   const x=await find(id);
   if(x.job&&x.job.state!=='running')return x;
   await delay(10);
  }
  throw Error('offline job timeout');
 }
 return {base,service,ui,peer,run,find,get calls(){return calls},get probes(){return probes}};
}
module.exports={fixture,temp,inventory,task,frame};
