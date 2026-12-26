'use strict';
// Only this local operator channel can bind phase decisions. The MCP peer
// receives a capability for its own session's materials and progress only.
const {randomUUID,timingSafeEqual}=require('node:crypto');
const {openWorkflowStore}=require('./workflow-store.cjs');
const {createWave}=require('./workflow.cjs');
const {checkWorkflow}=require('./ledger.cjs');
const {phaseScope,phaseTicket,checkPhaseTicket,strictWaveGrant,validPlanId}=require('./approve.cjs');
const {workflowView}=require('./bridge.cjs');
const R=require('./router.js');
const TTL=15*60000;
const RUN_MODES=Object.freeze(['live_human_gated','replay_benchmark']);
const formats=['js','json','html','css','txt','md','py'];
const actions=['open','preview','status','read','draft','evidence','sources','cancel'];
const checkpoints={awaiting_approval:'approve',awaiting_verification:'attest',awaiting_handoff:'handoff'};
const closedStates=['completed','interrupted','cancelled','reconciliation_required','round_limit','paused'];
function sameSecret(a,b){
 if(typeof a!=='string'||typeof b!=='string'||!a||!b)return false;
 const ba=Buffer.from(a,'utf8'),bb=Buffer.from(b,'utf8');
 return ba.length===bb.length&&timingSafeEqual(ba,bb);
}
function authError(message,code){
 const err=Error(message);err.statusCode=403;err.code=code;return err;
}
function check(ok){
 if(!ok)throw Error('当前工作流、操作或确认范围不匹配，请刷新后核对。');
}
function exact(input,keys){
 check(input&&typeof input==='object'&&!Array.isArray(input)&&Object.keys(input).length===keys.length&&keys.every(k=>Object.hasOwn(input,k)));
}
function workflowLimits(env){
 return {calls:Number(env.ROUTELAB_WORKFLOW_CALLS??10),tokens:Number(env.ROUTELAB_WORKFLOW_TOKENS??160000)};
}

function createWorkflowControl({base,limits,profile,ledger,scan,work,env=process.env,mode='live_human_gated',hostToken=null,operatorApprovalToken=null}){
 if(!RUN_MODES.includes(mode))throw Error('无效运行模式。');
 if(mode==='replay_benchmark'&&(typeof work!=='function'||work===require('./workers.cjs').work))
  throw Error('离线回放模式必须注入合成执行器，禁止触达真实模型。');
 const entries=new Map(),budget=workflowLimits(env);
 let closed=false;
 checkWorkflow({workflowId:randomUUID(),workflowLimits:budget});
 function touch(x){
  x.nonce=randomUUID();x.at=Date.now();x.ticket=null;
 }
 function inspect(x){
  const s=x.store.snapshot();
  const scope={workflowId:s.workflowId,workflowLimits:s.workflowLimits};
  const {workflow}=ledger.view(scope);
  return {s,workflow};
 }
 function status(x,operator=false){
  const {s,workflow}=inspect(x);
  const preview=x.preview?.batchId&&Date.now()-x.at>=TTL?{state:'expired'}:x.preview;
  const value={...workflowView(s,workflow,{busy:!!x.active,stopping:x.stopping,preview,result:x.result}),
   runMode:mode,non_human_verified:mode==='replay_benchmark'};
  return operator?{...value,nonce:x.nonce}:value;
 }
 function prune(){
  for(const [id,x] of entries){
   if(x.active||x.connected||Date.now()-x.at<TTL)continue;
   entries.delete(id);
  }
 }
 // An in-flight worker owns its final settlement. Cancellation can only
 // signal it, never manufacture a verdict or assume zero consumption.
 function stop(x){
  x.stopping=true;x.preview=null;touch(x);
  if(x.active){x.controller.abort();return}
  const s=x.store.snapshot();
  if(!closedStates.includes(s.state)&&s.state!=='running')x.store.append(s.revision,{type:'cancel'});
 }
 function launch(x,fn){
  check(!closed&&!x.active&&!x.stopping);
  x.controller=new AbortController();
  touch(x);
  const pending=Promise.resolve().then(()=>fn(x.controller.signal)).finally(()=>{
   x.active=null;touch(x);
   if(x.stopping)stop(x);
  });
  x.active=pending;
  return pending;
 }
 function open(args,unsafe){
  const allowed=['action','request','level','privacy','format','highRisk','zeroDependencies'];
  check(Object.keys(args).every(k=>allowed.includes(k))&&typeof args.request==='string'&&
   args.request.trim()&&args.request.length<=500&&!unsafe(args.request)&&!args.request.includes('\0'));
  const {level='normal',privacy='any',highRisk=false,zeroDependencies=false,format='js'}=args;
  check(Object.hasOwn(R.levels,level)&&typeof level==='string'&&formats.includes(format)&&
   ['any','local_only'].includes(privacy)&&typeof highRisk==='boolean'&&typeof zeroDependencies==='boolean');
  prune();check(entries.size<64);
  const workflowId=randomUUID(),store=openWorkflowStore({base,workflowId});
  const x={store,format,connected:true,stopping:false};
  const requestHash=store.save(args.request).sha256;
  store.append(0,{type:'create',workflowId,workflowLimits:budget,requestHash,privacy,zeroDependencies,
   level:R.detect(args.request).level==='hard'?'hard':level,highRisk});
  x.runner=createWave({store,ledger,limits,profile,scan,work:work??require('./workers.cjs').work,
   authorize(plan){
    const approval=x.approval;x.approval=null;
    return !closed&&x.connected&&!x.stopping&&approval?.batchId===plan.batchId?approval:null;
   }});
  touch(x);entries.set(workflowId,x);return x;
 }
 function peer(){
  let x,connected=true;
  async function call(args,unsafe){
   check(!closed&&connected&&args&&typeof args==='object'&&!Array.isArray(args)&&actions.includes(args.action));
   const {action,workflowId,revision}=args;
   if(action==='open'){
    check(!x);x=open(args,unsafe);return status(x);
   }
   validPlanId(workflowId);
   check(x&&entries.get(workflowId)===x);
   const keys=['action','workflowId'];
   if(action==='status'){
    exact(args,keys);return status(x);
   }
   const s=x.store.snapshot();
   if(action==='read'){
    exact(args,[...keys,'sha256']);
    // Only references published by a completed wave. No paths, arbitrary
    // digests, intermediate writes or authorization data leave this peer.
    check(!x.active&&!['running','reconciliation_required','interrupted','cancelled','paused'].includes(s.state));
    const refs=[...s.artifacts.map(a=>a.sha256),...s.reviews.map(a=>a.reportHash)];
    check(refs.includes(args.sha256));
    return {sha256:args.sha256,content:x.store.byHash(args.sha256)};
   }
   keys.push('revision');
   check(revision===s.revision&&!closedStates.includes(s.state)&&!x.stopping);
   if(action==='cancel'){
    exact(args,keys);stop(x);return status(x);
   }
   check(!x.active);
   if(action==='preview'){
    exact(args,keys);check(s.state==='ready');
    x.preview=null;x.result=null;
    await launch(x,async signal=>{
     const plan=await x.runner.preview(x.store.byHash(s.requestHash),{format:x.format,signal});
     signal.throwIfAborted();
     check(x.store.snapshot().revision===revision);
     x.preview=plan;
    });
    return status(x);
   }
   exact(args,[...keys,'packet']);
   // URLs are allowed only as non-executable citations. Diff prose may
   // contain relative source paths. Refuse secrets throughout the packet.
   const packet=require('./quality.cjs').validatePacket(action,args.packet);
   const clean=v=>typeof v==='string'?!unsafe(v,true):v&&typeof v==='object'?Object.values(v).every(clean):true;
   check(clean(packet));
   if(action==='draft')check(!unsafe(packet.plan)&&!unsafe(packet.repository));
   x.store.material(revision,action,packet);
   x.preview=null;touch(x);return status(x);
  }
  return {call,bound:()=>!!x,disconnect(){
   connected=false;
   if(x){x.connected=false;stop(x)}
  }};
 }
 function materials(x,s){
  const read=h=>h?JSON.parse(x.store.byHash(h)):null;
  return {request:x.store.byHash(s.requestHash),format:x.format,draft:read(s.draftHash),
   evidence:read(s.evidenceHash),sources:read(s.sourcesHash),report:read(s.reviews.at(-1)?.reportHash),
   candidates:s.artifacts.filter(a=>a.phase==='implementation'&&a.round===s.executionRound)
    .map(a=>({sha256:a.sha256,content:x.store.content(a)}))};
 }
 function scope(x,s,workflow,docs){
  return phaseScope(s,checkpoints[s.state],{docs,workflow},workflow.limits);
 }
 function operator(body,auth){
  if(operatorApprovalToken){
   const token=auth?.token;
   if(auth?.role==='host'||(hostToken&&sameSecret(token,hostToken)))
    throw authError('宿主凭证禁止调用人工审批端点。','HOST_TOKEN_FORBIDDEN');
   if(!sameSecret(token,operatorApprovalToken))
    throw authError('请使用独立人工审批凭证。','OPERATOR_AUTH_REQUIRED');
  }else if(auth?.role==='host'||(hostToken&&sameSecret(auth?.token,hostToken))){
   throw authError('宿主凭证禁止调用人工审批端点。','HOST_TOKEN_FORBIDDEN');
  }
  const {action,id,nonce}=body,x=entries.get(id);
  check(!closed&&x&&x.connected&&!x.stopping&&nonce===x.nonce);
  const {s,workflow}=inspect(x),keys=['action','id','nonce'];
  check(!closedStates.includes(s.state));
  if(action==='workflow_cancel'){
   exact(body,keys);stop(x);return status(x);
  }
  check(!x.active);
  const docs=materials(x,s),stage=checkpoints[s.state];
  if(action==='workflow_inspect'){
   exact(body,keys);
   check(stage||x.preview?.batchId&&Date.now()-x.at<TTL);
   if(stage)x.ticket=phaseTicket(scope(x,s,workflow,docs));
   return {stage:stage??'wave',docs,ticket:x.ticket,preview:x.preview,view:status(x)};
  }
  check(action==='workflow_confirm'&&body.consent===true);
  if(stage){
   exact(body,[...keys,'consent','ticket']);
   const digest=checkPhaseTicket(x.ticket,body.ticket,scope(x,s,workflow,docs));
   const event={approve:{type:'approve',version:s.version,planHash:s.planHash},
    attest:{type:'attest',reportHash:s.reviews.at(-1).reportHash},handoff:{type:'handoff',evidenceHash:digest}}[stage];
   touch(x);x.store.append(s.revision,event);
   if(stage==='attest'&&mode==='live_human_gated')x.runner.recordAcceptance();
   return status(x);
  }
  exact(body,[...keys,'consent','approval']);
  const p=x.preview;
  check(s.state==='ready'&&p?.batchId&&p.revision===s.revision&&Date.now()-x.at<TTL);
  strictWaveGrant(body.approval,p);
  x.approval=structuredClone(body.approval);x.preview=null;x.result=null;
  // Invalidate the nonce and mark busy before the first await. The worker
  // will independently re-quote, check grants and acquire all ledger holds.
  launch(x,async signal=>{
   try{
    signal.throwIfAborted();
    x.result=await x.runner.run(p.batchId,{signal});
   }catch{
    x.result={state:'interrupted'};
    const current=x.store.snapshot();
    if(current.state==='running')x.store.recover(current.revision);
   }finally{x.approval=null}
  }).catch(()=>{x.result={state:'interrupted'}});
  return status(x);
 }
 function list(){
  prune();
  return [...entries.values()].map(x=>{
   try{return status(x,true)}
   catch{return {state:'interrupted',error:'无法核验该工作流，请停止并核对本机记录。'}}
  });
 }
 function hostStatus(){
  prune();
  return [...entries.values()].map(x=>{
   try{return status(x,false)}
   catch{return {state:'interrupted',runMode:mode,non_human_verified:mode==='replay_benchmark',error:'无法核验该工作流，请停止并核对本机记录。'}}
  });
 }
 function close(){
  closed=true;
  const all=[];
  for(const x of entries.values()){
   if(x.active)all.push(x.active);
   try{stop(x)}catch{console.error('[RouteLab] workflow · check local state')}
  }
  return Promise.allSettled(all);
 }
 return {peer,list,hostStatus,operator,close,mode};
}
module.exports={createWorkflowControl,sameSecret,actions,formats,RUN_MODES};
