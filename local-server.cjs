'use strict';
const fs=require('node:fs'),http=require('node:http'),net=require('node:net'),path=require('node:path');
const {randomUUID,randomBytes,timingSafeEqual}=require('node:crypto');
const {session,queue}=require('./mcp.cjs');
const {executor,environment,resetsOf}=require('./execution.cjs');
const {openLedger,home,ensure}=require('./ledger.cjs');
const {strictGrant}=require('./approve.cjs');
const {openOperator}=require('./probes.cjs');
const {address,frames}=require('./gateway.cjs');
const R=require('./router.js'),T=require('./telemetry.cjs'),B=require('./bridge.cjs'),A=require('./adapters.cjs');
const {RUN_MODES}=require('./workflow-control.cjs');
const now=()=>Date.now();
const ttl=15*60000;
const HOST_FORBIDDEN_ACTIONS=new Set(['workflow_inspect','workflow_confirm','workflow_cancel','confirm','decide','approve','attest','handoff']);
function sameSecret(a,b){
 if(typeof a!=='string'||typeof b!=='string'||!a||!b)return false;
 const ba=Buffer.from(a,'utf8'),bb=Buffer.from(b,'utf8');
 return ba.length===bb.length&&timingSafeEqual(ba,bb);
}
function bearerOf(header){
 return typeof header==='string'&&header.startsWith('Bearer ')?header.slice(7):'';
}
const listen=(server,...args)=>new Promise((resolve,reject)=>{
 server.once('error',reject);
 server.listen(...args,()=>{server.off('error',reject);resolve()});
});
function safeStatus(t){
 const pool=x=>({state:x.state,models:x.models,windows:x.windows,group:x.selectedGroup});
 const extra=Object.fromEntries(A.all().filter(a=>a.quotaMode==='ledger'&&t[a.id]).map(a=>[a.id,{
  state:t[a.id].state,...(a.id==='dsh'?{cliReady:t.dsh.cliReady,loginState:t.dsh.loginState,walletBinding:t.dsh.walletBinding}:a.id==='mcode'?{cliReady:t.mcode.cliReady,loginState:t.mcode.loginState}:{}),models:t[a.id].models,version:t[a.id].version??null,quotaMode:'ledger',capabilities:t[a.id].capabilities
 }]));
 return {at:t.at,codex:pool(t.codex),agy:pool(t.agy),...extra,ds:{state:t.ds.state,cents:t.ds.cents??null,models:t.ds.models}};
}
function draft(text,s=R.init()){
 if(typeof text!=='string'||text.length>1800)throw Error('请提供 1–1800 字需求。');
 const labels=R.roleNames(s);s.parts=R.split(text);
 return R.describe(s).map(t=>({text:t.text,role:labels[t.role],level:R.levels[t.level],format:'md',after:[],privacy:'any'}));
}
async function start({base=home(),profile=process.env.ROUTELAB_PROFILE||undefined,limits=environment(),scan=T.scan,work,
 ledger=openLedger({dir:path.join(base,'ledger')}),mode='live_human_gated'}={}){
 if(process.env.ROUTELAB_IN_WORKER)throw Error('子任务不能启动调度服务。');
 if(!RUN_MODES.includes(mode))throw Error('无效运行模式。');
 if(mode==='replay_benchmark'&&(typeof work!=='function'||work===require('./workers.cjs').work))
  throw Error('离线回放模式必须注入合成执行器，禁止触达真实模型。');
 const dir=ensure(path.join(base,'outputs'),true);
 const socketPath=address(base);
 const plans=new Map(),clients=new Set(),runners=new Set();
 const collect=T.collector(async signal=>{
  const t=await scan(signal);
  if(!signal?.aborted&&(!latest||Date.parse(t.at)>=Date.parse(latest.at))){rawLatest=t;latest=safeStatus(t);}
  return t;
 });
 const operatorApprovalToken=randomBytes(32).toString('hex');
 let hostToken=randomBytes(32).toString('hex');
 while(sameSecret(hostToken,operatorApprovalToken))hostToken=randomBytes(32).toString('hex');
 const workflows=require('./workflow-control.cjs').createWorkflowControl({base,limits,profile,ledger,scan:collect.fresh,work,mode,hostToken,operatorApprovalToken});
 let origin,closed=false,latest=null,rawLatest=null;
 function remove(id,x){
  if(x.job?.decision)x.runner.cancel(id);
  plans.delete(id);
 }
 function track(id,item,job){
  item.job=job;runners.add(item.runner);
  item.runner.wait().then(()=>{
   item.job=item.runner.status(id);item.time=now();runners.delete(item.runner);
   if(item.job.decision)item.nonce=randomUUID();
  });
 }
 function prune(){
  for(const [id,x] of plans){
   if(x.job?.state!=='running'&&now()-x.time>ttl)remove(id,x);
  }
 }
 function createPeer(source){
  let allowed=null;
  const runner=executor({dir,diagnosticBase:base,limits,profile,ledger,scan:collect.fresh,work,
   authorize:(id,meta)=>{
    if(closed||!allowed||allowed.id!==id)return false;
    if(Boolean(meta?.continue)!==Boolean(allowed.isContinue))return false;
    const consent=allowed.consent;
    allowed=null;return {ok:true,consent};
   }});
  const onPlan=(preview,data)=>{
   const id=preview.planId;
   const prev=plans.get(id);
   if(closed||prev?.job)throw Error('已启动，不能修改计划。');
   prune();
   if(!prev&&plans.size>=64)throw Error('实验台计划已满，当前未派单。');
   const owned=[...plans.values()].filter(x=>x.runner===runner&&!x.job);
   if(!prev&&owned.length>=16)plans.delete(owned[0].preview.planId);
   const tasks=data.parts.map(({text,privacy,format})=>({text,privacy:privacy||'any',format}));
   plans.set(id,{source,preview,tasks,runner,time:now(),nonce:randomUUID(),
    replan:async()=>{
     const telemetry=await collect(true);
     if(closed||plans.get(id)?.preview!==preview||plans.get(id)?.job)throw Error('计划状态已变化。');
     const answer=dispatch(request('replan',{planId:id}),telemetry);
     if(!answer?.result?.structuredContent)throw Error('原会话无法复算，请重新规划。');
     return answer.result.structuredContent;
    },
    run:async(consentOptions)=>{
    if(closed||plans.get(id)?.preview!==preview)throw Error('计划已过期');
    const expected=preview.decision?.grant;
    if(!expected&&consentOptions!=null)throw Error('当前计划无可放行的风险。');
    const consent=expected?strictGrant(consentOptions,expected):null;
    allowed={id,consent,isContinue:false};
    try{
     const reply=dispatch(request('execute',{planId:id}));
     const job=reply?.result?.structuredContent;
     if(!job||job.state!=='running')throw Error('无法启动，请检查是否已有任务运行。');
     track(id,plans.get(id),job);
     return job;
    }finally{allowed=null}
   },
    decide:async(consentOptions)=>{
    const item=plans.get(id);
    if(closed||!item?.job||!['confirmation_required','budget_stop'].includes(item.job.state)||!item.job.decision)
     throw Error('当前计划不在等待确认状态。');
    const consent=strictGrant(consentOptions,item.job.decision.grant);
    allowed={id,consent,isContinue:true};
    try{
     const reply=dispatch(request('execute',{planId:id}));
     const job=reply?.result?.structuredContent;
     if(!job||job.state!=='running')throw Error('无法继续执行，请检查状态。');
     track(id,item,job);
     return job;
    }finally{allowed=null}
   }});
  };
  const flow=source==='harness'?workflows.peer():null;
  const core=session({runner,live:true,strict:true,profile,onPlan,workflow:flow?.call});
  function dispatch(message,telemetry){
   if(message?.jsonrpc!=='2.0'||(typeof message.id!=='string'&&!Number.isSafeInteger(message.id)))return core(message,telemetry);
   const tool=message.method==='tools/call'?message.params:null;
   if(flow&&tool&&((flow.bound()&&['routelab_plan','routelab_replan','routelab_execute'].includes(tool.name))||
     (tool.name==='routelab_workflow'&&[...plans.values()].some(x=>x.runner===runner))))
    return {jsonrpc:'2.0',id:message.id,error:{code:-32602,message:'同一连接不能混用快速直派与协同工作流。'}};
   if(tool&&['routelab_execute','routelab_replan','routelab_progress','routelab_cancel'].includes(tool.name)){
    const id=tool.arguments?.planId,item=plans.get(id);
    if(!item||item.runner!==runner||(!item.job&&now()-item.time>ttl))
     return {jsonrpc:'2.0',id:message.id,error:{code:-32602,message:'计划不属于本会话或已过期，请停止执行。'}};
   }
   if(tool?.name==='routelab_cancel'&&Object.keys(tool.arguments||{}).length===1){
    const id=tool.arguments.planId;
    if(!plans.get(id).job){
     plans.delete(id);
     const value={planId:id,state:'cancelled',executed:false};
     return {jsonrpc:'2.0',id:message.id,result:{structuredContent:value,content:[{type:'text',text:JSON.stringify(value)}]}};
    }
    const reply=core(message,telemetry);
    const job=reply?.result?.structuredContent;
    if(job?.state==='cancelled')plans.get(id).job=job;
    return reply;
   }
   return core(message,telemetry);
  }
  dispatch.disconnect=flow?.disconnect;
  return dispatch;
 }
 function request(name,args){return {jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'routelab_'+name,arguments:args}}}
 const init={jsonrpc:'2.0',id:0,method:'initialize',params:{protocolVersion:'2025-11-25'}};
 const local=createPeer('local');local(init);
 const demo=session({demo:true});demo(init);
 const ipc=net.createServer(socket=>{
  if(clients.size>=32||closed)return socket.destroy();
  clients.add(socket);socket.on('close',()=>clients.delete(socket));
  socket.on('error',()=>socket.destroy());
  const dispatch=createPeer('harness');
  socket.once('close',()=>{try{dispatch.disconnect()}catch{console.error('[RouteLab] workflow · check local state')}});
  let queued=0;
  const receive=queue(dispatch,collect,response=>{
   if(!socket.destroyed)socket.write(JSON.stringify(response)+'\n');
  });
  frames(socket,line=>{
   if(++queued>32)return socket.destroy();
   Promise.resolve(receive(line)).finally(()=>queued--);
  },()=>socket.destroy());
 });
 async function action(body){
  prune();
  if(!body||typeof body!=='object'||Array.isArray(body))throw Error('无效操作');
  const {action,id,nonce}=body;
  if(action==='state'){
   const list=[...plans.values()].map(x=>({
    source:x.source,preview:x.preview,tasks:x.tasks,nonce:x.nonce,created:x.time,
    job:x.job?.state==='running'?x.runner.status(x.preview.planId):x.job
   }));
   const adapters=A.all().filter(a=>!a.legacy).map(({id,name,quotaMode,cli})=>({id,name,quotaMode,cli}));
   return {runMode:mode,non_human_verified:mode==='replay_benchmark',workflows:workflows.list(),dir,limits,formats:require('./execution.cjs').formats,budget:ledger.view({resets:rawLatest?resetsOf(rawLatest):{}}),latest,list,adapters,names:{...A.names(),stop:'暂停'},roles:R.roleNames(B.resources(profile?{profile}:{demo:true}).s)};
  }
  if(['workflow_inspect','workflow_confirm','workflow_cancel'].includes(action))
   return workflows.operator(body,{token:operatorApprovalToken,role:'operator'});
  if(action==='recover')return {recovered:ledger.recover()};
  if(action==='scan'){await collect(true);return latest}
  if(action==='draft')return draft(body.text,profile?B.resources({profile}).s:R.init());
  if(action==='plan'||action==='demo'){
   const preview=action==='demo';
   const t=preview?null:await collect(true);
   if(!Array.isArray(body.tasks))throw Error('请检查任务列表。');
   const tasks=body.tasks.map(input=>{
    if(!preview)return input;
    const {format,...task}=input;return task;
   });
   const response=(preview?demo:local)(request('plan',{tasks}),t);
   if(!response?.result?.structuredContent)throw Error(response?.result?.content?.[0]?.text||'计划无效。');
   return response.result.structuredContent;
  }
  const item=plans.get(id);
  if(!item||!nonce||nonce!==item.nonce)throw Error('计划已变更，请重新核对。');
  if(action==='replan'&&!item.job)return item.replan();
   if(action==='dismiss'&&item.job?.state!=='running'){remove(id,item);return {removed:true}}
   if(action==='cancel'&&(item.job?.state==='running'||item.job?.decision))return item.job=item.runner.cancel(id);
   if(['confirm','decide'].includes(action)&&Object.keys(body).some(k=>!['action','id','nonce','consent','consentOptions'].includes(k)))
    throw Error('无效确认参数。');
  if(action==='confirm'&&!item.job&&['await_confirmation','ask_user_confirmation'].includes(item.preview.execution.next)&&body.consent===true){
   return item.run(body.consentOptions);
  }
  if(action==='decide'&&item.job&&['confirmation_required','budget_stop'].includes(item.job.state)&&item.job.decision&&body.consent===true){
   return item.decide(body.consentOptions);
  }
  throw Error('状态不允许该操作。');
 }
 const assets=new Map([['/',['local.html','text/html']],['/local.js',['local.js','text/javascript']],['/local.css',['local.css','text/css']]]);
 const web=http.createServer(async(req,res)=>{
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
  const respond=(status,obj)=>{
   res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'});
   res.end(JSON.stringify(obj));
  };
  try{
   if(closed||'http://'+req.headers.host!==origin)return respond(403,{error:'无效来源'});
   if(req.method==='GET'&&assets.has(req.url)){
    const [file,mime]=assets.get(req.url);
    res.writeHead(200,{'Content-Type':mime+'; charset=utf-8'});
    return res.end(fs.readFileSync(path.join(__dirname,file)));
   }
   if(req.url==='/host'){
    if(req.method!=='POST'||req.headers['content-type']!=='application/json')
     return respond(403,{error:'仅允许持有有效 hostToken 的宿主访问该端点。',code:'HOST_AUTH_REQUIRED'});
    const token=bearerOf(req.headers.authorization);
    if(!token||sameSecret(token,operatorApprovalToken)||!sameSecret(token,hostToken))
     return respond(403,{error:'仅允许持有有效 hostToken 的宿主访问该端点。',code:'HOST_AUTH_REQUIRED'});
    const data=[];let size=0;
    for await(const chunk of req){
     if((size+=chunk.length)>48000)return respond(413,{error:'请求过大'});
     data.push(chunk);
    }
    const body=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(data)));
    if(!body||typeof body!=='object'||Array.isArray(body))return respond(400,{error:'无效宿主请求。'});
    if(HOST_FORBIDDEN_ACTIONS.has(body.action))
     return respond(403,{error:'宿主凭证不具备人工审批权限。',code:'HOST_APPROVAL_FORBIDDEN'});
    if(body.action==='status'&&Object.keys(body).length===1)
     return respond(200,{runMode:mode,non_human_verified:mode==='replay_benchmark',workflows:workflows.hostStatus()});
    return respond(400,{error:'不支持的宿主查询动作。'});
   }
   if(req.url!=='/operator'||req.method!=='POST'||req.headers.origin!==origin||req.headers['content-type']!=='application/json')
    return respond(403,{error:'请从本机启动窗口打开实验台。',code:'OPERATOR_AUTH_REQUIRED'});
   const token=bearerOf(req.headers.authorization);
   if(token&&sameSecret(token,hostToken))
    return respond(403,{error:'宿主凭证禁止调用人工审批端点。',code:'HOST_TOKEN_FORBIDDEN'});
   if(!sameSecret(token,operatorApprovalToken))
    return respond(403,{error:'请从本机启动窗口打开实验台。',code:'OPERATOR_AUTH_REQUIRED'});
   const data=[];let size=0;
   for await(const chunk of req){
    if((size+=chunk.length)>48000)return respond(413,{error:'请求过大'});
    data.push(chunk);
   }
   const result=await action(JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(Buffer.concat(data))));
   respond(200,result);
  }catch(e){
   if(e?.statusCode===403)return respond(403,{error:e.message,...(e.code?{code:e.code}:{})});
   respond(400,{error:e.code||e instanceof SyntaxError?'本地操作失败，检查输入或数据目录。':e.message});
  }
 });
 web.requestTimeout=15000;
 try{await listen(ipc,socketPath);await listen(web,0,'127.0.0.1')}
 catch(e){if(ipc.listening)ipc.close();throw e}
 origin='http://127.0.0.1:'+web.address().port;
 async function close(){
  closed=true;
  for(const c of clients)c.destroy();
  web.closeAllConnections();
  const closing=[ipc,web].map(s=>new Promise(resolve=>s.close(resolve)));
  for(const r of runners){r.close();closing.push(r.wait())}
  closing.push(workflows.close());
  await Promise.all(closing);
 }
 return {origin,operatorUrl:origin+'/#'+operatorApprovalToken,hostToken,mode,close};
}
if(require.main===module){
 start().then(service=>{
  const stop=()=>service.close().then(()=>process.exit(0));
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  console.log('RouteLab · 本机实验台。请保持本窗口运行，按 Ctrl+C 停止。授权链接仅供本人使用。');
  if(process.argv.includes('--open')&&process.platform==='win32'){
   openOperator(service.operatorUrl,err=>{
    if(err&&process.stdout.isTTY)console.log(service.operatorUrl);
   });
  }else console.log(service.operatorUrl);
 }).catch(e=>{console.error(e.code==='EADDRINUSE'?'此数据目录已启动实验台，请使用原窗口。':'实验台无法启动，请检查本机目录、额度设置和权限。');process.exitCode=1});
}
module.exports={start,draft};
