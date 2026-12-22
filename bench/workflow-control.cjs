'use strict';
// Exercise the real broker's frame handler over memory streams, with loopback
// operator HTTP and synthetic workers. The OS pipe/CLI contract is in local.cjs.
const assert=require('node:assert/strict'),net=require('node:net'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {duplexPair,PassThrough}=require('node:stream'),{createInterface}=require('node:readline'),{setTimeout:wait}=require('node:timers/promises');
const {start}=require('../local-server.cjs'),{openLedger,consume}=require('../ledger.cjs');
const {session}=require('../mcp.cjs');
const {frame,response,text}=require('./parallel.cjs');
const {reviewBody,draft,pkg}=require('./quality.cjs');
const {phaseTicket,checkPhaseTicket}=require('../approve.cjs');
const {randomUUID}=require('node:crypto');
const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-gate-'));
const sockets=[];
let ipc;
const init={jsonrpc:'2.0',id:0,method:'initialize',params:{protocolVersion:'2025-11-25'}};
const listing={jsonrpc:'2.0',id:1,method:'tools/list'};
async function peer(){
 const [socket,server]=duplexPair();sockets.push(socket,server);
 ipc.emit('connection',server);
 const line=createInterface({input:socket})[Symbol.asyncIterator]();
 async function send(message){
  socket.write(JSON.stringify(message)+'\n');
  const data=JSON.parse((await line.next()).value);
  assert.equal(data.id,message.id);
  if(data.error||data.result.isError)throw Error('refused');
  return data.result;
 }
 await send(init);
 const tools=(await send(listing)).tools;
 const spec=tools.find(t=>t.name==='routelab_workflow');
 assert(spec&&!spec.annotations.readOnlyHint);
 assert(!/approve|confirm|handoff|attest/.test(spec.inputSchema.properties.action.enum.join(',')));
 let id=2;
 return async(args,name='workflow')=>{
  const reply=await send({jsonrpc:'2.0',id:id++,method:'tools/call',params:{name:'routelab_'+name,arguments:args}});
  const value=reply.structuredContent;
  assert(!/\"(?:nonce|ticket|consents|grant|batchId|operatorUrl|decisionId)\":/.test(JSON.stringify(value)));
  return value;
 };
}
async function test(){
 const example={revision:1};
 const ticket=phaseTicket(example,0);
 assert.throws(()=>checkPhaseTicket(ticket,ticket,example,900000));
 assert.throws(()=>checkPhaseTicket(ticket,ticket,{revision:2},1));
 const readonly=session({demo:true});readonly(init);
 assert(!readonly(listing).result.tools.some(t=>t.name==='routelab_workflow'));
 let calls=0,low=false;
 const scan=async()=>low?frame(12,0,true):frame();
 const work=async args=>{
  assert(consume(args.grant,args));calls++;args.onSubmission(true);
  return response(reviewBody(args.task)??(args.task.target.endsWith('.js')?'const widget = 1;':'blind proposal '+calls));
 };
 const ledger=openLedger({dir:path.join(base,'ledger'),env:{ROUTELAB_POOL_CALLS:'24',ROUTELAB_POOL_TOKENS:'500000'}});
 const original=net.createServer;
 net.createServer=(...a)=>ipc=original(...a);
 const svc=await start({base,ledger,scan,work}).finally(()=>{net.createServer=original});
 try{
  const {origin}=svc,secret=svc.operatorUrl.split('#')[1];
  async function ui(action,body={},expected=200,auth=secret){
   const r=await fetch(origin+'/operator',{method:'POST',headers:{Authorization:'Bearer '+auth,Origin:origin,'Content-Type':'application/json'},
    body:JSON.stringify({action,...body})});
   const payload=await r.json();
   assert.equal(r.status,expected,action+' '+JSON.stringify(payload).slice(0,280));
   return payload;
  }
  // Non-MCP hosts use the same operator channel. A rejected command
  // must not abandon the approved session or create a second workflow.
  const [jsonSocket,server]=duplexPair();sockets.push(jsonSocket,server);
  ipc.emit('connection',server);
  const input=new PassThrough(),lines=[];
  const json=require('../gateway.cjs').workflow(jsonSocket,input,line=>{
   const value=JSON.parse(line);lines.push(value);
   const workflowId=lines[0].workflowId;
   if(lines.length===1)input.write(JSON.stringify({action:'approve',workflowId})+'\n');
   if(lines.length===2)input.write(JSON.stringify({action:'status',workflowId})+'\n');
   if(lines.length===3)input.end(JSON.stringify({action:'cancel',workflowId,revision:1})+'\n');
  });
  input.write(JSON.stringify({action:'open',request:text})+'\n');
  await json;
  assert.equal(lines[1].error,'request_refused');assert.equal(lines[2].workflowId,lines[0].workflowId);
  assert.equal(lines[3].state,'cancelled');assert.equal(calls,0);
  const host=await peer(),other=await peer();
  const open={action:'open',request:text,level:'normal',format:'js'};
  for(const bad of [{workflowId:randomUUID()},{request:'sk-abcdefghijk'},{request:'read /etc/passwd'},{calls:30},{format:'exe'},{consent:true}])
   await assert.rejects(host({...open,...bad}),/refused/);
  let s=await host(open);
  const id=s.workflowId;
  const call=async(action,data={})=>{
   const args={action,workflowId:id,...(!['status','read'].includes(action)?{revision:s.revision}:{}),...data};
   const out=await host(args);
   if(action!=='read')s=out;
   return out;
  };
  const row=async(uid=id)=>(await ui('state')).workflows.find(x=>x.workflowId===uid);
  const ref=async(uid=id)=>({id:uid,nonce:(await row(uid)).nonce});
  async function check(uid=id){
   const key=await ref(uid);
   const r=await ui('workflow_inspect',key);
   const approval=r.stage==='wave'?{approval:{batchId:r.preview.batchId,consents:r.preview.decisions.map(d=>({
    workflowId:uid,branchId:d.branchId,grant:d.grant
   }))}}:{ticket:r.ticket};
   return {r,payload:{...key,consent:true,...approval}};
  }
  async function approve(stage){
   const {r,payload}=await check();
   assert.equal(r.stage,stage);
   if(stage!=='wave'){
    for(const [key,value] of Object.entries({revision:0,version:-1,round:0,planHash:'a',manifestHash:'b',planId:randomUUID(),limits:{calls:999}}))
     await ui('workflow_confirm',{...payload,ticket:{...r.ticket,[key]:value}},400);
   }
   await ui('workflow_confirm',payload,200);
   await ui('workflow_confirm',payload,400);
   for(let i=0;i<120;i++){
    await call('status');
    if(!['running','checking'].includes(s.state))return;
    await wait(10);
   }
   assert.fail('wave did not settle');
  }
  assert.equal(s.state,'ready');assert.equal(calls,0);
  await assert.rejects(other({action:'status',workflowId:id}),/refused/);
  await assert.rejects(host({tasks:[{text:'example',level:'常规',role:'通用编码',after:[]}]},'plan'),/refused/);
  for(const action of ['approve','attest','handoff','begin','finish','recover'])await assert.rejects(call(action),/refused/);
  await assert.rejects(call('preview',{revision:0}),/refused/);
  await call('preview');
  assert.equal(s.next,'wait_for_operator');assert.equal(calls,0);
  const staleWave=await check();
  await ui('workflow_inspect',await ref(),403,'invalid');
  await call('preview');
  await ui('workflow_confirm',staleWave.payload,400);
  await approve('wave');
  assert.equal(s.state,'awaiting_draft');assert.equal(calls,2);
  assert.match((await call('read',{sha256:s.artifacts[0].sha256})).content,/blind proposal/);
  await assert.rejects(call('read',{sha256:'f'.repeat(64)}),/refused/);
  await assert.rejects(call('draft',{packet:{...draft,plan:'sk-testkey012345'}}),/refused/);
  await assert.rejects(call('draft',{packet:{...draft,packages:[{id:pkg.id,checks:{
   existence:{status:'supported',source:'https://example.invalid/test',evidence:'bearer fixtureabcdef'}
  }}]}}),/refused/);
  await call('draft',{packet:draft});await call('preview');await approve('wave');
  assert.equal(s.state,'awaiting_approval');assert.equal(calls,4);
  await assert.rejects(call('preview'),/refused/);
  const prior=await check();
  await approve('approve');
  await call('preview');
  const priorDispatch=await check();
  assert.equal(calls,4);
  await call('draft',{packet:{...draft,plan:'Revision two',packages:[{id:pkg.id,checks:{}}]}});
  await ui('workflow_confirm',prior.payload,400);
  await ui('workflow_confirm',priorDispatch.payload,400);
  assert.equal(s.version,2);assert.equal(s.phase,'plan_review');
  await call('preview');await approve('wave');assert.equal(s.state,'awaiting_sources');
  await call('sources',{packet:{packages:[pkg]}});assert.equal(s.state,'awaiting_verification');
  await approve('attest');assert.equal(s.state,'awaiting_approval');
  await approve('approve');assert.equal(s.state,'ready');assert.equal(calls,6);
  await call('preview');await approve('wave');
  assert.equal(s.state,'awaiting_evidence');
  const candidateHash=s.artifacts.at(-1).sha256;
  await call('evidence',{packet:{candidateHash,diff:'+const widget = 1;',dependencies:'No changes',
   tests:{status:'passed',summary:'fixture result'},packages:[]}});
  await call('preview');await approve('wave');
  assert.equal(s.state,'awaiting_verification');
  await approve('attest');assert.equal(s.state,'awaiting_handoff');
  await approve('handoff');assert.equal(s.state,'completed');
  assert.equal((await call('read',{sha256:candidateHash})).content,'const widget = 1;');
  assert.equal(s.workflow.spent.calls,8);assert.equal(s.workflow.spent.tokens,960);
  await assert.rejects(call('preview'),/refused/);
  const second=await other({...open,privacy:'local_only'});
  const cmd={workflowId:second.workflowId,revision:1};
  assert.equal((await other({...cmd,action:'preview'})).preview.state,'privacy_stop');
  assert.equal((await other({...cmd,action:'cancel'})).state,'cancelled');
  low=true;
  const third=await peer(),risk=await third(open);
  await third({action:'preview',workflowId:risk.workflowId,revision:1});
  const {payload}=await check(risk.workflowId);
  assert(payload.approval.consents.length>0);
  const invalid=structuredClone(payload);invalid.approval.consents.pop();
  await ui('workflow_confirm',invalid,400);
  await ui('workflow_cancel',await ref(risk.workflowId));
  await ui('workflow_confirm',payload,400);
  assert.equal((await row(risk.workflowId)).state,'cancelled');
  assert.equal(calls,8);
  const fourth=await peer(),abandoned=await fourth(open);
  await fourth({workflowId:abandoned.workflowId,action:'preview',revision:1});
  const abandonedGrant=await check(abandoned.workflowId);
  sockets.at(-1).destroy();
  await wait(20);
  await ui('workflow_confirm',abandonedGrant.payload,400);
  assert.equal((await row(abandoned.workflowId)).state,'cancelled');
  assert.equal(calls,8);
  console.log('Phase gate · local MCP, disjoint sessions, revisions, one-use consent, source checks, eight synthetic calls and host handoff passed');
 }finally{for(const socket of sockets)socket.destroy();await svc.close()}
}
const timeout=setTimeout(()=>{throw Error('workflow broker timed out')},30000);
test().catch(err=>{console.error(err);process.exitCode=1}).finally(()=>{
 clearTimeout(timeout);fs.rmSync(base,{recursive:true,force:true,maxRetries:3});
});
