'use strict';
// Task 0.3 regression tests: hostToken vs operatorApprovalToken physical isolation,
// run modes (live_human_gated vs replay_benchmark), standalone human operator CLI,
// and write-only isolated candidate staging (<base>/candidates/<runId>/<stepId>/<filename>).
const assert=require('node:assert/strict'),net=require('node:net'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {duplexPair}=require('node:stream'),{createInterface}=require('node:readline'),{setTimeout:wait}=require('node:timers/promises');
const {randomUUID}=require('node:crypto');
const {start}=require('../local-server.cjs');
const {createWorkflowControl,RUN_MODES}=require('../workflow-control.cjs');
const {openWorkflowStore,writeIsolatedCandidate}=require('../workflow-store.cjs');
const {openLedger,consume}=require('../ledger.cjs');
require('./offline-catalog.cjs');
const {operatorWorkflowCli}=require('../approve.cjs');
const {frame,response,text}=require('./parallel.cjs');
const {reviewBody,draft}=require('./quality.cjs');

async function post(url,headers,body){
 const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
 return {status:r.status,body:await r.json()};
}

function testCandidateIsolation(base){
 const wfId=randomUUID(),runId=randomUUID(),stepId='implementation-r1-s1';
 const trapFile=path.join(base,'should-not-exist.txt');
 const trapCode=`require('node:fs').writeFileSync(${JSON.stringify(trapFile)},'EXECUTED');throw Error('MUST_NOT_EXECUTE');`;
 const store=openWorkflowStore({base,workflowId:wfId});
 const info=store.saveCandidate({runId,stepId,filename:'candidate.js',content:trapCode});
 assert.equal(info.isolated,true);
 assert.equal(info.executed,false);
 assert.equal(info.relativePath,`candidates/${runId}/${stepId}/candidate.js`);
 assert(fs.existsSync(info.path));
 assert.equal(fs.readFileSync(info.path,'utf8'),trapCode);
 assert.equal(fs.existsSync(trapFile),false);

 // Reject traversal, forbidden keys, and unsafe extensions.
 for(const bad of [
  {runId:'../escape',stepId,filename:'candidate.js'},
  {runId,stepId:'../escape',filename:'candidate.js'},
  {runId,stepId,filename:'../evil.js'},
  {runId:'__proto__',stepId,filename:'candidate.js'},
  {runId,stepId:'constructor',filename:'candidate.js'},
  {runId,stepId,filename:'candidate.exe'}
 ]){
  assert.throws(()=>writeIsolatedCandidate({base,...bad,content:'const x = 1;'}));
 }
}

async function testReplayBenchmarkMode(base){
 assert.deepEqual(RUN_MODES,['live_human_gated','replay_benchmark']);
 const replayBase=path.join(base,'replay');
 fs.mkdirSync(replayBase,{recursive:true});
 const ledger=openLedger({dir:path.join(replayBase,'ledger'),env:{ROUTELAB_POOL_CALLS:'16',ROUTELAB_POOL_TOKENS:'500000'}});
 // Must refuse replay_benchmark without injected synthetic work (prevents accidental live calls).
 await assert.rejects(()=>start({base:replayBase,ledger,scan:async()=>frame(),mode:'replay_benchmark'}));
 assert.throws(()=>createWorkflowControl({base:replayBase,ledger,scan:async()=>frame(),mode:'replay_benchmark'}));
 assert.throws(()=>createWorkflowControl({base:replayBase,ledger,scan:async()=>frame(),mode:'invalid_mode'}));
 // With explicit synthetic work, replay_benchmark stamps non_human_verified: true.
 const svc=await start({
  base:replayBase,ledger,scan:async()=>frame(),mode:'replay_benchmark',
  work:async args=>{assert(consume(args.grant,args));args.onSubmission(true);return response('synthetic')}
 });
 try{
  const opToken=svc.operatorUrl.split('#')[1];
  const st=await post(svc.origin+'/operator',{Authorization:'Bearer '+opToken,Origin:svc.origin},{action:'state'});
  assert.equal(st.status,200);
  assert.equal(st.body.runMode,'replay_benchmark');
  assert.equal(st.body.non_human_verified,true);
  const h=await post(svc.origin+'/host',{Authorization:'Bearer '+svc.hostToken},{action:'status'});
  assert.equal(h.status,200);
  assert.equal(h.body.runMode,'replay_benchmark');
  assert.equal(h.body.non_human_verified,true);
 }finally{
  await svc.close();
 }
}

async function testHostOperatorPhysicalIsolation(base){
 const liveBase=path.join(base,'live');
 fs.mkdirSync(liveBase,{recursive:true});
 const ledger=openLedger({dir:path.join(liveBase,'ledger'),env:{ROUTELAB_POOL_CALLS:'24',ROUTELAB_POOL_TOKENS:'500000'}});
 const trapFile=path.join(liveBase,'trap-exec.txt');
 const trapCode=`require('node:fs').writeFileSync(${JSON.stringify(trapFile)},'EXECUTED');const ok = 1;`;

 // Defense-in-depth check on createWorkflowControl.operator directly.
 const ctrl=createWorkflowControl({
  base:path.join(base,'direct'),ledger,scan:async()=>frame(),
  work:async()=>response('x'),mode:'live_human_gated',
  hostToken:'host-secret-1',operatorApprovalToken:'op-secret-1'
 });
 assert.throws(()=>ctrl.operator({action:'workflow_inspect',id:randomUUID(),nonce:'x'},{token:'host-secret-1',role:'host'}),
  err=>err.statusCode===403&&err.code==='HOST_TOKEN_FORBIDDEN');
 assert.throws(()=>ctrl.operator({action:'workflow_inspect',id:randomUUID(),nonce:'x'},{token:'wrong'}),
  err=>err.statusCode===403&&err.code==='OPERATOR_AUTH_REQUIRED');
 await ctrl.close();

 let ipc,calls=0;
 const origCreate=net.createServer;
 net.createServer=(...a)=>ipc=origCreate(...a);
 const svc=await start({
  base:liveBase,ledger,scan:async()=>frame(),mode:'live_human_gated',
  work:async args=>{
   assert(consume(args.grant,args));calls++;args.onSubmission(true);
   return response(reviewBody(args.task)??(args.task.target.endsWith('.js')?trapCode:'blind proposal '+calls));
  }
 }).finally(()=>{net.createServer=origCreate});

 const sockets=[];
 try{
  const opToken=svc.operatorUrl.split('#')[1];
  const hostToken=svc.hostToken;
  assert.match(opToken,/^[a-f0-9]{64}$/);
  assert.match(hostToken,/^[a-f0-9]{64}$/);
  assert.notEqual(opToken,hostToken);

  // 1) hostToken calling /operator on ANY action MUST return 403 HOST_TOKEN_FORBIDDEN.
  for(const action of ['state','workflow_inspect','workflow_confirm','confirm','decide']){
   const res=await post(svc.origin+'/operator',{Authorization:'Bearer '+hostToken,Origin:svc.origin},{action,id:randomUUID(),nonce:'x'});
   assert.equal(res.status,403,action);
   assert.equal(res.body.code,'HOST_TOKEN_FORBIDDEN',action);
  }

  // 2) operatorApprovalToken calling /host MUST return 403.
  const wrongHost=await post(svc.origin+'/host',{Authorization:'Bearer '+opToken},{action:'status'});
  assert.equal(wrongHost.status,403);

  // 3) hostToken calling /host on approval actions MUST return 403 HOST_APPROVAL_FORBIDDEN.
  for(const action of ['workflow_inspect','workflow_confirm','workflow_cancel','confirm','decide','approve','attest','handoff']){
   const res=await post(svc.origin+'/host',{Authorization:'Bearer '+hostToken},{action});
   assert.equal(res.status,403,action);
   assert.equal(res.body.code,'HOST_APPROVAL_FORBIDDEN',action);
  }

  // Connect a synthetic MCP host peer.
  const [socket,server]=duplexPair();sockets.push(socket,server);
  ipc.emit('connection',server);
  const lines=createInterface({input:socket})[Symbol.asyncIterator]();
  let seq=0;
  async function rpc(method,params){
   socket.write(JSON.stringify({jsonrpc:'2.0',id:++seq,method,params})+'\n');
   const data=JSON.parse((await lines.next()).value);
   if(data.error||data.result?.isError)throw Error('refused');
   return data.result;
  }
  await rpc('initialize',{protocolVersion:'2025-11-25'});
  const wf=async args=>(await rpc('tools/call',{name:'routelab_workflow',arguments:args})).structuredContent;

  let s=await wf({action:'open',request:text,level:'normal',format:'js'});
  const id=s.workflowId;
  assert.equal(s.runMode,'live_human_gated');
  assert.equal(s.non_human_verified,false);

  // /host status returns sanitized view with ZERO secrets/nonces/tickets.
  const hostStatus=await post(svc.origin+'/host',{Authorization:'Bearer '+hostToken},{action:'status'});
  assert.equal(hostStatus.status,200);
  const rawHost=JSON.stringify(hostStatus.body);
  assert(!rawHost.includes(opToken));
  assert(!rawHost.includes('"nonce"'));
  assert(!rawHost.includes('"ticket"'));
  assert(!rawHost.includes('"grant"'));
  assert.equal(hostStatus.body.workflows[0].workflowId,id);

  // Reach P1 wave gate -> reliably suspends.
  s=await wf({action:'preview',workflowId:id,revision:s.revision});
  assert.equal(s.next,'wait_for_operator');
  assert.equal(calls,0);

  // Standalone operatorWorkflowCli MUST refuse hostToken, missing --human-verified, and wrong stage.
  await assert.rejects(()=>operatorWorkflowCli(['--workflow-list'],{env:{ROUTELAB_OPERATOR_ORIGIN:svc.origin,ROUTELAB_OPERATOR_TOKEN:hostToken}}),
   err=>err.statusCode===403&&err.code==='HOST_TOKEN_FORBIDDEN');
  const opEnv={ROUTELAB_OPERATOR_URL:svc.operatorUrl};
  const listed=await operatorWorkflowCli(['--workflow-list'],{env:opEnv});
  assert.equal(listed.workflows[0].workflowId,id);
  const nonce1=listed.workflows[0].nonce;
  await assert.rejects(()=>operatorWorkflowCli(['--workflow-confirm',id,'--stage','wave','--nonce',nonce1],{env:opEnv}));
  await assert.rejects(()=>operatorWorkflowCli(['--workflow-confirm',id,'--stage','approve','--nonce',nonce1,'--human-verified'],{env:opEnv}));
  assert.equal(calls,0);

  // Confirm P1 wave via standalone human operator CLI.
  const confirmWave=async()=>{
   const l=await operatorWorkflowCli(['--workflow-list'],{env:opEnv});
   const row=l.workflows.find(w=>w.workflowId===id);
   await operatorWorkflowCli(['--workflow-confirm',id,'--stage','wave','--nonce',row.nonce,'--human-verified'],{env:opEnv});
   for(let i=0;i<120;i++){
    s=await wf({action:'status',workflowId:id});
    if(!['running','checking'].includes(s.state))return s;
    await wait(10);
   }
   assert.fail('wave did not settle');
  };

  await confirmWave();
  assert.equal(s.state,'awaiting_draft');assert.equal(calls,2);

  // Draft -> P2 review -> awaiting_approval human gate.
  s=await wf({action:'draft',workflowId:id,revision:s.revision,packet:{...draft,packages:[]}});
  s=await wf({action:'preview',workflowId:id,revision:s.revision});
  await confirmWave();
  assert.equal(s.state,'awaiting_approval');
  assert.equal(s.next,'wait_for_operator');
  assert.equal(calls,4);

  // Confirm awaiting_approval gate via standalone operator CLI.
  const approveList=await operatorWorkflowCli(['--workflow-list'],{env:opEnv});
  const approveRow=approveList.workflows.find(w=>w.workflowId===id);
  const insp=await operatorWorkflowCli(['--workflow-inspect',id],{env:opEnv});
  assert.equal(insp.stage,'approve');
  await operatorWorkflowCli(['--workflow-confirm',id,'--stage','approve','--nonce',approveRow.nonce,'--human-verified'],{env:opEnv});
  s=await wf({action:'status',workflowId:id});
  assert.equal(s.phase,'implementation');assert.equal(s.state,'ready');

  // Implementation wave writes isolated candidate (NEVER executes trap code).
  s=await wf({action:'preview',workflowId:id,revision:s.revision});
  await confirmWave();
  assert.equal(s.state,'awaiting_evidence');
  assert.equal(calls,5);
  assert.equal(fs.existsSync(trapFile),false);
  const candRoot=path.join(liveBase,'candidates',s.last.planId,'implementation-r1-s1','candidate.js');
  assert(fs.existsSync(candRoot));
  assert.equal(fs.readFileSync(candRoot,'utf8'),trapCode);
 }finally{
  for(const sock of sockets)sock.destroy();
  await svc.close();
 }
}

async function main(){
 const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-p0-iso-'));
 try{
  testCandidateIsolation(base);
  await testReplayBenchmarkMode(base);
  await testHostOperatorPhysicalIsolation(base);
  console.log('P0-0.3 · host/operator token isolation, run modes, standalone human CLI and candidate staging passed.');
 }finally{
  fs.rmSync(base,{recursive:true,force:true,maxRetries:3});
 }
}
main().catch(err=>{console.error(err);process.exitCode=1});
