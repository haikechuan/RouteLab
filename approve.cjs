'use strict';
// Operator-side only. MCP cannot set the root or create an approval.
const path=require('node:path'),fs=require('node:fs');
const {randomUUID}=require('node:crypto');
const risks=Object.freeze({borderline_budget:'allowBorderline',near_redline:'allowExhaustSubscription',
 fallback_to_ledger_agent:'allowLedgerFallback',low_wallet_balance:'allowLowBalanceContinue'});
const fields=['planId','decisionId','pool','kind','task','attempt','calls','maxTokens','expectedTokens'];
function strictGrant(value,expected){
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==fields.length||
  !fields.every(k=>Object.hasOwn(value,k)&&(!expected||value[k]===expected[k]))||
  !require('./adapters.cjs').validPoolId(value.pool)||
  typeof value.kind!=='string'||!Object.hasOwn(risks,value.kind)||
  !Number.isSafeInteger(value.task)||value.task<1||value.task>99||
  !Number.isSafeInteger(value.attempt)||value.attempt<1||value.attempt>99||value.calls!==1||
  !Number.isSafeInteger(value.maxTokens)||value.maxTokens<=0||
  !Number.isSafeInteger(value.expectedTokens)||value.expectedTokens<value.maxTokens)
  throw Error('放行范围与当前决策不一致。');
 validPlanId(value.planId);validPlanId(value.decisionId);
 return Object.freeze(Object.fromEntries(fields.map(k=>[k,value[k]])));
}
// The operator must approve the exact batch and each risk independently.
// This interface is internal: no host transport accepts these fields.
function strictWaveGrant(reply,preview){
 const fail=()=>{throw Error('工作流确认范围已变化。')};
 if(!reply||typeof reply!=='object'||Array.isArray(reply)||Object.keys(reply).length!==2||
    reply.batchId!==preview.batchId||!Array.isArray(reply.consents)||
    reply.consents.length!==preview.decisions.length)fail();
 const used=new Set();
 for(const item of reply.consents){
  const expected=preview.decisions.find(d=>d.grant.decisionId===item?.grant?.decisionId);
  if(!expected||used.has(expected)||!item||Object.keys(item).length!==3||
     item.workflowId!==preview.workflowId||item.branchId!==expected.branchId)fail();
  strictGrant(item.grant,expected.grant);
  used.add(expected);
 }
 return true;
}
// A phase decision never carries a worker grant. The local operator sees the
// snapshot and must return the entire challenge. It is consumed by the broker.
function phaseScope(state,action,manifest,limits){
 const phases={approve:'awaiting_approval',attest:'awaiting_verification',handoff:'awaiting_handoff'};
 if(!Object.hasOwn(phases,action)||state.state!==phases[action])throw Error('当前阶段不能确认。');
 const report=state.reviews.at(-1);
 if(!report||report.planId!==state.plans.at(-1))throw Error('缺少本轮审查记录。');
 const snapshot={workflowId:state.workflowId,revision:state.revision,phase:state.phase,
  planId:report.planId,version:state.version,round:report.round,action,planHash:state.planHash,
  draftHash:state.draftHash,reportHash:report.reportHash,evidenceHash:state.evidenceHash??null,
  limits:{calls:limits.calls,tokens:limits.tokens}};
 const digest=require('node:crypto').createHash('sha256');
 snapshot.manifestHash=digest.update(JSON.stringify(manifest)).digest('hex');
 return snapshot;
}
function phaseTicket(scope,now=Date.now()){
 return {...scope,decisionId:randomUUID(),expires:now+900000};
}
function checkPhaseTicket(expected,received,scope,now=Date.now()){
 const {isDeepStrictEqual}=require('node:util');
 if(!expected||!isDeepStrictEqual(received,expected)||now>=expected.expires||
    !isDeepStrictEqual(expected,{...scope,decisionId:expected.decisionId,expires:expected.expires}))
  throw Error('审批范围已变化或已过期，请重新核对。');
 return require('node:crypto').createHash('sha256').update(JSON.stringify(expected)).digest('hex');
}
function rootOf(dir){
 if(!path.isAbsolute(dir)||/^[\\/]{2}/.test(dir)||!fs.lstatSync(dir).isDirectory())throw Error('请选择独立输出目录的绝对路径。');
 const root=fs.realpathSync(dir);
 if(root===path.parse(root).root||/^[\\/]{2}/.test(root))throw Error('无效输出目录。');
 return root;
}
function validPlanId(id){
 if(typeof id!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))throw Error('无效计划编号。');
}
function permit(root,id){validPlanId(id);return path.join(root,'.approve-'+id)}
function checkTicket(st,renew=false,continuation=false){
 const age=Date.now()-st.mtimeMs;
 if(!st.isFile()||st.nlink!==1||(continuation?!st.size||st.size>1024:st.size!==0)||age< -1000||(age>300000)!==renew)
  throw Error('本地确认无效、已失效或尚未过期。');
}
function continuation(root,id,round){validPlanId(id);validPlanId(round);return path.join(root,'.continue-'+id+'-'+round)}
// Claim by rename before reading. Only the winner can consume this exact round.
function claim(root,id,expected){
 if(rootOf(root)!==root)throw Error('确认目录已改变。');
 const file=expected?continuation(root,id,expected.decisionId):permit(root,id);
 const st=fs.lstatSync(file,{throwIfNoEntry:false});
 if(!st)return null;
 checkTicket(st,false,!!expected);
 const owned=path.join(root,'.claim-'+randomUUID());
 fs.renameSync(file,owned);
 try{
  const same=x=>{
   checkTicket(x,false,!!expected);
   if(x.dev!==st.dev||x.ino!==st.ino||x.size!==st.size)throw Error('确认文件已更换。');
  };
  same(fs.lstatSync(owned));
  const fd=fs.openSync(owned,fs.constants.O_RDONLY|(fs.constants.O_NOFOLLOW||0));
  try{
   same(fs.fstatSync(fd));
   if(!expected)return true;
   const raw=fs.readFileSync(fd,'utf8');
   const grant=strictGrant(JSON.parse(raw),expected);
   if(grant.planId!==id||raw!==JSON.stringify(grant))throw Error('无效续跑票据。');
   return grant;
  }finally{fs.closeSync(fd)}
 }finally{fs.unlinkSync(owned)}
}
function approve(dir,id,consent){
 if(consent!==undefined)throw Error('启动票据不允许预先放行风险。');
 const root=rootOf(dir),file=permit(root,id);
 const unstarted=()=>{
  if(fs.lstatSync(path.join(root,id),{throwIfNoEntry:false}))throw Error('计划已经启动，不可重复批准。');
 };
 unstarted();
 try{
  fs.writeFileSync(file,'',{flag:'wx',mode:0o600});
  return;
 }catch(e){if(e.code!=='EEXIST')throw e}
 // Renew only the same expired inode. Never unlink or truncate another file.
 const before=fs.lstatSync(file);
 checkTicket(before,true);
 const fd=fs.openSync(file,fs.constants.O_RDWR|(fs.constants.O_NOFOLLOW||0));
 try{
  const st=fs.fstatSync(fd);
  checkTicket(st,true);
  if(st.dev!==before.dev||st.ino!==before.ino)throw Error('确认文件已更换。');
  unstarted();
  const now=new Date();
  fs.futimesSync(fd,now,now);
 }finally{fs.closeSync(fd)}
}
function approveContinue(dir,id,consent){
 const root=rootOf(dir);
 validPlanId(id);
 if(!fs.lstatSync(path.join(root,id),{throwIfNoEntry:false})?.isDirectory())throw Error('计划尚未启动，请先批准执行。');
 const grant=strictGrant(consent);
 if(grant.planId!==id)throw Error('票据与计划不一致。');
 const file=continuation(root,id,grant.decisionId),tmp=path.join(root,'.pending-'+randomUUID());
 fs.writeFileSync(tmp,JSON.stringify(grant),{flag:'wx',mode:0o600,flush:true});
 try{
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(st){
   checkTicket(st,true,true);
   const fd=fs.openSync(file,fs.constants.O_RDWR|(fs.constants.O_NOFOLLOW||0));
   try{
    const now=fs.fstatSync(fd);checkTicket(now,true,true);
    if(now.dev!==st.dev||now.ino!==st.ino||fs.readFileSync(fd,'utf8')!==JSON.stringify(grant))throw Error('禁止替换其他票据。');
    const time=new Date();fs.futimesSync(fd,time,time);
   }finally{fs.closeSync(fd)}
  }else fs.linkSync(tmp,file);
 }finally{fs.unlinkSync(tmp)}
}
function resolveOperatorCredentials(env=process.env){
 if(env.ROUTELAB_OPERATOR_URL){
  let parsed;
  try{parsed=new URL(env.ROUTELAB_OPERATOR_URL)}catch{throw Error('无效实验台操作端链接。')}
  const token=parsed.hash.startsWith('#')?parsed.hash.slice(1):'';
  if(!['http:','https:'].includes(parsed.protocol)||parsed.hostname!=='127.0.0.1'||!token)
   throw Error('操作端链接必须指向本机且包含审批凭证。');
  return {origin:parsed.origin,token};
 }
 const origin=env.ROUTELAB_OPERATOR_ORIGIN,token=env.ROUTELAB_OPERATOR_TOKEN;
 if(origin&&token){
  let parsed;
  try{parsed=new URL(origin)}catch{throw Error('无效实验台地址。')}
  if(!['http:','https:'].includes(parsed.protocol)||parsed.hostname!=='127.0.0.1')
   throw Error('操作端地址必须指向本机 127.0.0.1。');
  return {origin:parsed.origin,token};
 }
 throw Error('请设置 ROUTELAB_OPERATOR_URL 或 ROUTELAB_OPERATOR_ORIGIN + ROUTELAB_OPERATOR_TOKEN（严禁使用宿主凭证）。');
}
async function operatorWorkflowCli(args,{env=process.env,fetchImpl=globalThis.fetch}={}){
 const cmd=args[0];
 if(!['--workflow-list','--workflow-inspect','--workflow-confirm'].includes(cmd))
  throw Error('不支持的操作端工作流命令。');
 const {origin,token}=resolveOperatorCredentials(env);
 const call=async body=>{
  const res=await fetchImpl(origin+'/operator',{
   method:'POST',
   headers:{Authorization:'Bearer '+token,Origin:origin,'Content-Type':'application/json'},
   body:JSON.stringify(body)
  });
  const data=await res.json();
  if(!res.ok){
   const err=Error(data?.error||'操作端请求被拒绝。');
   err.statusCode=res.status;if(data?.code)err.code=data.code;
   throw err;
  }
  return data;
 };
 if(cmd==='--workflow-list'){
  if(args.length!==1)throw Error('--workflow-list 不接受额外参数。');
  const st=await call({action:'state'});
  return {workflows:(st.workflows||[]).map(({workflowId,phase,state,revision,nonce,runMode,non_human_verified})=>
   ({workflowId,phase,state,revision,nonce,runMode,non_human_verified}))};
 }
 if(cmd==='--workflow-inspect'){
  if(args.length!==2)throw Error('用法：--workflow-inspect <workflowId>');
  const workflowId=args[1];validPlanId(workflowId);
  const st=await call({action:'state'});
  const row=(st.workflows||[]).find(w=>w.workflowId===workflowId);
  if(!row)throw Error('未找到指定工作流。');
  const inspected=await call({action:'workflow_inspect',id:workflowId,nonce:row.nonce});
  return {workflowId,stage:inspected.stage,nonce:row.nonce,revision:inspected.view?.revision,
   preview:inspected.preview,ticket:inspected.ticket};
 }
 // --workflow-confirm <workflowId> --stage <wave|approve|attest|handoff> --nonce <nonce> --human-verified
 if(args.length!==7)throw Error('用法：--workflow-confirm <workflowId> --stage <wave|approve|attest|handoff> --nonce <nonce> --human-verified');
 const workflowId=args[1];validPlanId(workflowId);
 let stage=null,nonce=null,humanVerified=false;
 for(let i=2;i<args.length;i++){
  if(args[i]==='--stage'&&stage===null)stage=args[++i];
  else if(args[i]==='--nonce'&&nonce===null)nonce=args[++i];
  else if(args[i]==='--human-verified'&&!humanVerified)humanVerified=true;
  else throw Error('请显式提供 --stage、--nonce 与 --human-verified，禁止盲批。');
 }
 if(!humanVerified||!nonce||!['wave','approve','attest','handoff'].includes(stage))
  throw Error('缺少有效人工确认标记、阶段或 nonce。');
 const inspected=await call({action:'workflow_inspect',id:workflowId,nonce});
 if(inspected.stage!==stage)throw Error('当前门禁阶段不匹配，已拒绝确认。');
 const payload={action:'workflow_confirm',id:workflowId,nonce,consent:true};
 if(stage==='wave'){
  const p=inspected.preview;
  if(!p?.batchId)throw Error('缺少待确认波次预览。');
  payload.approval={batchId:p.batchId,consents:(p.decisions||[]).map(d=>({workflowId,branchId:d.branchId,grant:d.grant}))};
 }else{
  if(!inspected.ticket)throw Error('缺少待确认阶段票据。');
  payload.ticket=inspected.ticket;
 }
 return call(payload);
}
if(require.main===module){
 const argv=process.argv.slice(2);
 if(['--workflow-list','--workflow-inspect','--workflow-confirm'].includes(argv[0])){
  operatorWorkflowCli(argv).then(out=>console.log(JSON.stringify(out,null,2))).catch(err=>{
   console.error(err.message);process.exitCode=1;
  });
 }else{
  const [dir,id,action,...args]=argv;
  if(action==='--continue'&&args.length===7){
   const [decisionId,pool,kind,task,attempt,maxTokens,expectedTokens]=args;
   approveContinue(dir,id,{planId:id,decisionId,pool,kind,task:+task,attempt:+attempt,calls:1,maxTokens:+maxTokens,expectedTokens:+expectedTokens});
   console.log('已签发本轮单次授权，有效期 5 分钟。');
  }else if(action==='--confirm-once'&&!args.length){
   approve(dir,id);
   console.log('已批准启动该计划一次，有效期 5 分钟。');
  }else throw Error('请先人工核对。启动用 --confirm-once，续跑用 --continue decisionId pool kind task attempt maxTokens expectedTokens。');
 }
}
module.exports={phaseScope,phaseTicket,checkPhaseTicket,strictWaveGrant,permit,approve,approveContinue,claim,strictGrant,risks,rootOf,checkTicket,validPlanId,operatorWorkflowCli};
