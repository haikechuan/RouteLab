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
  typeof value.pool!=='string'||!/^[a-z][a-z0-9_-]{0,62}$/.test(value.pool)||
  typeof value.kind!=='string'||!Object.hasOwn(risks,value.kind)||
  ![1,2,3,4,5,6].includes(value.task)||![1,2].includes(value.attempt)||value.calls!==1||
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
if(require.main===module){
 const [dir,id,action,...args]=process.argv.slice(2);
 if(action==='--continue'&&args.length===7){
  const [decisionId,pool,kind,task,attempt,maxTokens,expectedTokens]=args;
  approveContinue(dir,id,{planId:id,decisionId,pool,kind,task:+task,attempt:+attempt,calls:1,maxTokens:+maxTokens,expectedTokens:+expectedTokens});
  console.log('已签发本轮单次授权，有效期 5 分钟。');
 }else if(action==='--confirm-once'&&!args.length){
  approve(dir,id);
  console.log('已批准启动该计划一次，有效期 5 分钟。');
 }else throw Error('请先人工核对。启动用 --confirm-once，续跑用 --continue decisionId pool kind task attempt maxTokens expectedTokens。');
}
module.exports={phaseScope,phaseTicket,checkPhaseTicket,strictWaveGrant,permit,approve,approveContinue,claim,strictGrant,risks,rootOf,checkTicket,validPlanId};
