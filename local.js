'use strict';
const {resolveReason,dedupeReasons,INPUT_LIMITS,suggestedFormats,targetNames}=RouteLabReasonCatalog;
const $=id=>document.getElementById(id);
const key=location.hash.slice(1)||sessionStorage.getItem('access');
if(location.hash){sessionStorage.setItem('access',key);history.replaceState(null,'','/')}
const defaultNames={codex:'Codex',agy:'Antigravity',dsh:'DeepSeek Harness',mcode:'MiniMax Code',qoder:'Qoder CLI',opencode:'OpenCode',ds:'DeepSeek',stop:'暂停'};
const nameOf=id=>(state?.names?.[id]||defaultNames[id]||id);
const states={completed:'文件已生成',cancelled:'已取消',running:'执行中',timeout:'执行超时',paused:'暂停',
 confirmation_required:'待使用者决定',exhausted:'额度/余额已耗尽',
 budget_stop:'达到预算上限',reconciliation_required:'等待核账',pool_busy:'订阅正在使用',shared_budget_stop:'共享预算不足',
 interrupted:'已中断',unknown:'待核对',confirmed:'已确认',not_submitted:'未提交',submitted:'已提交',reserved:'已预留',
 authentication:'登录失效或权限不足',transport:'连接异常',missing_usage:'缺少用量回执',provider_limit:'提供方限流',quota_exhausted:'额度/余额耗尽',invalid_output:'产物格式异常'};
const provider={noKey:'未配置独立 API Key',blocked:'额度或账号受限',login:'需登录',missing:'未检测到',partial:'窗口不完整',timeout:'探测超时',network:'网络异常',invalid:'返回格式异常',unsupported:'暂不支持额度查询'};
const num=n=>n==null?'未知':n.toLocaleString('zh-CN');
const money=n=>n==null?'未知':'¥'+(n/100).toFixed(2);
const when=t=>t?new Date(t).toLocaleTimeString('zh-CN',{hour12:false}):'未知';
function el(tag,text,css){
 const n=document.createElement(tag);
 if(text!==undefined)n.textContent=String(text);
 if(css)n.className=css;
 return n;
}
function row(...nodes){const n=el('div',undefined,'bar');n.append(...nodes);return n}
function note(text,ok=false){$('notice').textContent=text||'';$('notice').className=ok?'good':''}
async function api(action,params={}){
 const res=await fetch('/operator',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
  body:JSON.stringify({action,...params})});
 const out=await res.json();
 if(!res.ok)throw Error(out.error||'操作失败');
 return out;
}
function handle(node,fn,disabledAfter=()=>false){
 node.onclick=async()=>{
  node.disabled=true;note('');
  try{await fn()}catch(e){note(e.message)}finally{node.disabled=disabledAfter()}
 };
 return node;
}
function btn(label,fn,css){const b=el('button',label,css);b.type='button';return handle(b,fn)}
let state,selected,last='',requestId=0;
function pools(){
 const box=$('resources'),missing=el('details'),cards=new Map();
 $('scanned').textContent=state.latest?'上次探测 '+when(state.latest.at)+' · 派单前重新读取':'尚未探测';
 box.replaceChildren();
 missing.append(el('summary','未检测到的适配器'));
 const order=Object.values(state.pools).sort((a,b)=>Number(!!a.parentPoolId)-Number(!!b.parentPoolId));
 for(const item of order){
  const {id,eligible,loginState,localLedger,version,modelCount,vendorQuota:q}=item;
  const parent=cards.get(item.parentPoolId);
  if(!item.detected&&!parent){missing.append(el('small',item.name+' · '+item.message));continue}
  const node=el('article',undefined,'pool'),win=state.budget.pools?.[id];
  cards.set(id,node);node.dataset.pool=id;
  const stale=q.isStale&&q.sampledAt!=null;
  const kind=eligible?'ready':stale?'stale':loginState==='unverified'?'unverified':'blocked';
  node.append(row(el('h3',item.name),el('span',eligible?'可派单':stale?'读数已过期':item.enabled?'未就绪':'未开启','pill '+kind)));
  if(version)node.append(el('small','版本 '+version));
  if(item.parentPoolId)node.append(el('small',item.enabled?'已开启独立 Partner 窗口':'未开启 · ROUTELAB_AGY_PARTNER'));
  if(localLedger){
   node.append(el('strong',modelCount+' 个可用模型 · 本地 Token 预算余 '+(localLedger.pct==null?'未知':localLedger.pct+'%')));
   node.append(el('small','本地账本已占 '+num(localLedger.used)+' / '+num(localLedger.cap)+' Token'));
   if(id==='dsh')node.append(el('small',state.latest?.dsh?.walletBinding==='operator_confirmed'?'钱包 '+money(state.latest?.ds?.cents):'未接余额查询'));
  }else{
   const percent=k=>{const v=q.windows.find(w=>w.minutes===k)?.remaining;return v==null?'未知':num(v)+'%'};
   node.append(el('strong',id==='ds'?money(q.cents):'五小时余 '+percent(300)+' · 周余 '+percent(10080),stale?'unknown':''));
   node.append(el('small',modelCount+' 个可用模型'));
  }
  if(item.models.length)node.append(el('small',item.models.join('、')));
  if(loginState==='operator_confirmed')node.append(el('small','已由操作人声明登录'));
  if(stale)node.append(el('small','上次采样 '+when(q.sampledAt)),btn('重新探测',async()=>{await api('scan');await refresh()}));
  if(win){
   node.append(el('small','独立剩余 '+num(win.remaining.calls)+' 次 · '+num(win.remaining.tokens)+' Token'),
    el('small',win.until?(win.resetSource==='official'?'官方重置 ':'独立窗口至 ')+when(win.until):'独立窗口待启动'));
   if(win.spent?.calls)node.append(el('small','本窗 '+win.spent.calls+' 次 · 已用 '+num(win.spent.tokens)+' Token · 预留 '+num(win.held?.tokens)));
  }
  const entries=Object.entries(state.budget.memory||{}).filter(([k])=>k.startsWith(id+':'));
  if(entries.length)node.append(el('small','记忆校准 '+entries.map(([k,v])=>k.split(':')[1]+' 均值 '+num(v.weightedMean)+' ('+v.samples+'次)').join(' · ')));
  if(!eligible){
   node.append(el('small',item.message));
   const detail=el('details');detail.append(el('summary','诊断详情'),el('code',item.blockers.join(' · ')));node.append(detail);
  }
  (parent||box).append(node);
 }
 if(missing.children.length>1)box.append(missing);
}
function globalRemaining(){
 const {calls,tokens}=state.budget.global.remaining;
 const show=(n,unit)=>n===null?unit+'未设限':n===undefined?unit+'读数未知':num(n)+' '+unit;
 return calls===null&&tokens===null?'全局未设限':show(calls,'次')+' · '+show(tokens,'Token');
}
function budget(){
 const {spent,held,limits,remaining,until,pending,global}=state.budget;
 const overrun=[...state.budget.overrun,...Object.values(state.budget.pools).flatMap(p=>p.overrun)];
 $('window').textContent=globalRemaining()+' · '+(until?'本地窗口至 '+when(until):'首次预留起计 5 小时');
 $('counters').replaceChildren();
 for(const [k,label,fmt] of [['calls','调用次数',num],['tokens','Token',num],['apiCents','API 费用',money]]){
  if(k==='apiCents'?!limits.apiCents:global.limits[k]==null)continue;
  const n=el('div'),p=el('progress');p.max=Math.max(1,limits[k]);p.value=remaining[k];
  p.setAttribute('aria-label',label+'剩余');
  n.append(row(el('span',label),el('b',fmt(remaining[k])+' / '+fmt(limits[k]))),p,
   el('small','可用 / 上限 · 已记 '+fmt(spent[k])+' · 预留 '+fmt(held[k])));
  $('counters').append(n);
 }
 $('pending').replaceChildren();
 if(overrun.length)$('pending').append(el('p','回执超出上限，已停止相应派单。','message'));
 if(!pending.length)$('pending').append(el('small','没有未结算调用。'));
 for(const r of pending)$('pending').append(el('small',nameOf(r.pool)+' · '+states[r.state]+' · '+r.id+' · '+num(r.tokens)+' Token · '+money(r.apiCents)));
 $('account').querySelector('summary').textContent='预留和待核对记录 · '+pending.length+' 条';
 if(overrun.length||pending.some(p=>p.state==='unknown'))$('account').open=true;
}
let draftRevision=0,previewStale=false,briefDirty=false,previewRequest=0,splitRequest=0,submitting=false;
function validateDraft(){
 const rows=tasks(),brief=$('brief'),length=brief.value.length;
 const long=length>INPUT_LIMITS.maxBriefChars;
 brief.setAttribute('aria-invalid',String(long));
 $('brief-count').textContent=length+' / '+INPUT_LIMITS.maxBriefChars;
 const invalid=long||briefDirty||rows.length>INPUT_LIMITS.maxTasks||(!rows.length&&!brief.value.trim())||
  rows.some((t,i)=>!t.text.trim()||t.text.length>INPUT_LIMITS.maxTaskChars||new Set(t.after).size!==t.after.length||
   t.after.some(n=>!Number.isInteger(n)||n<1||n>rows.length||n===i+1));
 const names=targetNames(rows.map(r=>r.format),state?.formatBundles??{});
 [...$('draft').children].forEach((card,i)=>{
  const row=rows[i],n=row.text.length;
  card.querySelector('textarea').setAttribute('aria-invalid',String(!row.text.trim()||n>INPUT_LIMITS.maxTaskChars));
  card.querySelector('.count').textContent=n+' / '+INPUT_LIMITS.maxTaskChars;
  const bundle=['web','android'].includes(row.format);
  card.querySelector('.targets').textContent=names[i].join(' · ')+(bundle?' · 仅生成源码，不构建、不安装。':'');
  const choices=card.querySelector('.suggestions');
  const formats=suggestedFormats(row.text).filter(fmt=>fmt!==row.format&&state.formats.includes(fmt));
  if(choices.dataset.list!==formats.join()){
   choices.dataset.list=formats.join();
   choices.replaceChildren(...formats.map(fmt=>btn('建议 '+fmt,()=>{
    card.querySelectorAll('select')[2].value=fmt;editDraft();
   })));
  }
 });
 $('draft-warning').hidden=!briefDirty;
 $('plan').disabled=$('demo').disabled=submitting||invalid;
 $('split').disabled=$('resplit').disabled=long||!brief.value.trim();
 return !invalid;
}
function editDraft(){
 draftRevision++;
 previewStale=true;
 if($('trial').children.length){
  $('trial').classList.add('stale');
  $('trial').replaceChildren(el('p','草稿已变更，模拟预览已失效。请重新预览。','hint'));
 }
 validateDraft();
}
function editor(tasks){
 $('draft').replaceChildren();$('trial').replaceChildren();
 tasks.forEach((t,i)=>{
  const n=el('div',undefined,'entry'),txt=el('textarea');txt.rows=2;txt.value=t.text;txt.setAttribute('aria-label','任务 '+(i+1));
  const check=el('input');check.type='checkbox';check.checked=t.privacy==='local_only';
  const privacy=el('label');privacy.append(check,' 仅限本地');
  const fields=el('div',undefined,'fields');
  function select(label,list,value){
   const box=el('label',label),input=el('select');
   for(const item of list)input.append(new Option(item,item,false,item===value));
   box.append(input);fields.append(box);
  }
  select('角色',state.roles,t.role);select('难度',['简单','常规','复杂'],t.level);
  select('文件',state.formats,t.format);
  const dep=el('label','前置编号'),after=el('input');after.placeholder='无';after.value=t.after.join(',');after.maxLength=12;
  dep.append(after);fields.append(dep);
  n.append(row(el('b','任务 '+(i+1)),privacy),txt,el('small','','count'),fields,
   el('small','','targets'),el('div',undefined,'bar suggestions'));$('draft').append(n);
 });
 briefDirty=false;editDraft();
}
function tasks(){
 return [...$('draft').children].map(n=>{
  const [a,b,c]=n.querySelectorAll('select'),list=n.querySelector('.fields input').value.trim();
  return {role:a.value,level:b.value,format:c.value,text:n.querySelector('textarea').value,
   after:list?list.split(/[,，、\s]+/).map(Number):[],privacy:n.querySelector('input[type=checkbox]').checked?'local_only':'any'};
 });
}
function taskExplanation(t){
 const f=t.final;
 if(!f?.reasonCode)return t.reason;
 return resolveReason(f.reasonCode,{...f,localDetected:Boolean(state?.localDetected)}).message;
}
function approvalSummary(p){
 const {total,runnableThisRound}=p.summary;
 const groups=new Map();
 for(const t of p.items.filter(x=>x.final?.reasonCode)){
  const why=taskExplanation(t);
  if(!groups.has(why))groups.set(why,[]);
  groups.get(why).push(t.task);
 }
 return ['按当前预算预计可完成 '+runnableThisRound+'/'+total,...[...groups].map(([why,ids])=>'第 '+ids.join('、')+' 项因「'+why+'」暂停')].join('，');
}
function approval(x,consentOptions){
 selected=x;selected.pendingConsent=consentOptions||null;
 const {preview:p,tasks}=x;
 $('scope').replaceChildren(el('b',(x.source==='local'?'本机计划':'外部宿主提交')+' · '+p.planId));
 $('scope').append(el('p',approvalSummary(p),'message'));
 if(p.decision)$('scope').append(el('p',p.decision.prompt,'message'));
 for(const t of p.items)$('scope').append(el('p',t.task+'. '+tasks[t.task-1].text+' → '+(p.manifest?.[t.task-1]||[p.targets[t.task-1]]).join('、')+' · '+t.assigned));
 $('scope').append(el('p','常规任务按计划调度。风险放行仅限提示中的单池单次。当前可用执行器（'+(p.candidates?.length?p.candidates.join('、'):'暂无可用执行器')+'）。单计划最多 '+p.limits.maxCalls+' 次，每次 '+p.limits.timeoutSeconds+' 秒，API 上限 '+money(p.limits.apiCents)+'。'));
 $('scope').append(el('small','单计划 Token 上限 '+num(p.limits.stopAfterTokens)+' · 切换阈值 '+num(p.limits.switchAfterTokens)+' · 跨计划总剩余 '+globalRemaining()));
 $('review').showModal();
}
function queue(){
 const list=state.list.slice().reverse();
 $('queue').replaceChildren();$('count').textContent=list.length+' 个计划'+(state.workflows?.length?' · '+state.workflows.length+' 个协同工作流':'');
 if(!list.length&&!state.workflows?.length){
  const empty=el('div',undefined,'empty');
  empty.append(el('p','等待第一份计划'),'从左侧提交需求，或通过接入端接收宿主任务。批准前不会调用模型。');
  $('queue').append(empty);
 }
 for(const x of list){
  const {preview:p,job:j,nonce}=x,params={id:p.planId,nonce};
  const title=j?states[j.state]||j.state:p.question?'待澄清':p.exhausted?'已耗尽':p.decision?'待使用者决定':p.admission.nextTask?'待本人确认':'当前不可执行';
  const n=el('article',undefined,'plan');
  n.append(row(el('b',(x.source==='local'?'本机':'外部宿主')+' · '+when(x.created)),el('span',title,'pill '+stateClass(j?.state??(p.admission.nextTask?'waiting':'blocked')))),
   el('small',p.planId),el('small','预估 '+num(p.items.reduce((a,t)=>a+t.tokens,0))+' Token · API 预留预测 '+money(p.admission.reservedApiCents)));
  if(p.question)n.append(el('p',p.question,'message'));
  const activeDecision=j?.decision||(!j?p.decision:null);
  if(activeDecision?.prompt)n.append(el('p',activeDecision.prompt,'message'));
  else if(j?.lifecycleState==='paused_terminal'){
   const why=resolveReason(j.pauseReasonCode??j.state).title;
   n.append(el('p',why+'。本轮已停止。请核对已写入的文件，再为未完成的任务新建计划。','message'));
  }
  const activeExhausted=j?.exhausted||p.exhausted;
  if(activeExhausted)n.append(el('p',activeExhausted.message,'message'));
  for(const msg of (j?.notices?.length?j.notices:p.notices||[]))n.append(el('small',msg));
  for(const t of p.items){
   const info=x.tasks[t.task-1],d=el('div',undefined,'task');
   const bandTxt=t.estimateBand?' · 区间 '+num(t.estimateBand.low)+'–'+num(t.estimateBand.high)+' ('+(t.estimateBand.samples?'记忆 '+t.estimateBand.samples+' 次':'先验')+')':'';
   d.append(el('p',t.task+'. '+info.text),
    el('small',t.role+' · '+t.level+' · '+(p.manifest?.[t.task-1]||[p.targets[t.task-1]]).join('、')+(t.after.length?' · 依赖 '+t.after.join('、'):'')+(info.privacy==='local_only'?' · 仅限本地':'')+bandTxt),
    el('b','计划选择 '+t.assigned+(t.routing.model?' / '+t.routing.model:'')+(t.routing.effort?' · '+t.routing.effort:'')),
    el('small',taskExplanation(t)+(t.reservedTokens?' · 预留 '+num(t.reservedTokens)+' Token':'')));
   if(t.estimateBand?.startupTokens!=null){
    const b=t.estimateBand;
    d.append(el('small','先验明细 · 启动输入 '+num(b.startupTokens)+' · 依赖 '+num(b.dependencyTokens)+' · 输出 '+num(b.outputTokens)+' Token，综合角色估值和历史用量后预留'));
   }
   for(const note of t.routing.notes||[])d.append(el('small',note));
   for(const change of (j?.decisions||[]).flatMap(e=>e.changes).filter(c=>c.task===t.task))
    d.append(el('b','改派 '+nameOf(change.from)+' → '+nameOf(change.to)+' · '+({token_threshold:'用量阈值',worker_unavailable:'执行器不可用',fresh_quota_or_reservation:'额度或预留变化'}[change.reason]||change.reason)));
   for(const r of j?.receipts.filter(r=>r.task===t.task)||[]){
    d.append(el('b','实际 '+r.model+' · 预留 '+num(r.reservedTokens)+' Token · '+(r.state==='running'?'进行中':states[r.usageStatus])+' · '+(r.usage?'实耗 '+num(r.usage.total)+' Token':r.usageStatus==='not_submitted'?'未产生调用':'待核实')),
     el('small',r.callId+' · '+r.state+(r.durationMs===null?'':' · '+r.durationMs+' ms')));
    if(r.overReservation>0)d.append(el('small','实际超出单项预留 '+num(r.overReservation)+' Token，后续同池同档估算已上调。'));
    for(const w of r.resetBoundaries||[])d.append(el('small',nameOf(w.pool)+' 跨越预计重置时间，已复查。'));
   }
   n.append(d);
  }
  if(j)n.append(el('p','已写入 '+j.writtenCount+'/'+p.items.length+' 项 · 已确认 '+num(j.confirmedTokens)+' Token · 用量未知 '+j.unaccountedCalls+' 次','hint'));
  if(j?.completed.length)n.append(el('small','文件位置　'+state.dir+' / '+p.planId+'　请另行审查和运行。'));
  const line=row();line.classList.add('actions');
  if(x.canCancel===true)line.append(btn('停止后续派单',async()=>{await api('cancel',params);await refresh()}));
  else line.append(btn('移除卡片',async()=>{await api('dismiss',params);await refresh()}));
  if(!j)line.append(btn('刷新并复算',async()=>{await api('replan',params);await refresh()}));
  if(!j&&p.execution.next==='await_confirmation')line.append(btn('核对并执行',()=>approval(x),'primary'));
  if(!j&&p.execution.next==='ask_user_confirmation'&&p.decision)line.append(btn('确认并放行执行',()=>approval(x,p.decision.grant),'primary'));
  if(j?.lifecycleState==='awaiting_grant'&&j.decision?.grant)
   line.append(btn('同意并继续执行',async()=>{await api('decide',{...params,consent:true,consentOptions:j.decision.grant});await refresh()},'primary'));
  n.append(line);$('queue').append(n);
 }
}
const phaseNames={proposals:'独立提案',plan_review:'方案双审',implementation:'候选实现',acceptance:'独立验收'};
const stageNames={approve:'拍板本版方案',attest:'确认已独立核验依据',handoff:'确认移交宿主',wave:'批准本轮派单'};
const progressNames={privacy_stop:'仅限本地，已停止',expired:'需重新预览',replan_required:'需重新规划',awaiting_draft:'等待宿主提交方案',awaiting_evidence:'等待差异和测试证据',awaiting_sources:'等待补充来源',
 awaiting_approval:'等待方案拍板',awaiting_verification:'等待核验依据',awaiting_handoff:'等待确认移交',ready:'等待宿主预览',
 checking:'重新核对中',round_limit:'达到两轮上限',completed:'已移交宿主',stopping:'正在停止',awaiting_confirmation:'等待派单确认'};
function renderFlows(){
 const list=$('flows');
 list.replaceChildren();
 for(const x of state.workflows||[]){
  const box=el('article',undefined,'plan');
  list.append(box);
  if(x.error){box.append(el('b',x.error));continue}
  const {workflowId:id,nonce,workflow:w}=x,ref={id,nonce};
  box.append(row(el('b','协同 · '+phaseNames[x.phase]+' · 第 '+x.round+' 轮'),el('span',progressNames[x.state]||states[x.state]||x.state,'pill '+stateClass(x.state))),
   el('small',id+' · 方案 v'+x.version),el('p','本工作流余量 '+w.remaining.calls+' 次 · '+num(w.remaining.tokens)+' Token'));
  const p=x.preview;
  if(p?.reason||p?.state&&!p.assignments){
   const layers=p.lookahead?.layers??[];
   const code=p.reason||p.routingReason||p.state;
   const reasons=dedupeReasons([code,p.routingReason].filter(Boolean).map(k=>resolveReason(k,p)));
   if(layers.length){
    for(const layer of layers)box.append(el('p',resolveReason(code,layer).message,'message'));
   }else for(const r of reasons){
    box.append(el('p',r.title+' · '+(r.nextAction||r.message)));
    if(r.diagnosticCode){
     const d=el('details');d.append(el('summary','诊断码'),el('code',r.diagnosticCode));box.append(d);
    }
   }
  }
  if(p?.timeoutHint)box.append(el('small',p.timeoutHint));
  if(x.last)box.append(el('p','上一批 · '+x.last.state+' · 已用 '+num(x.last.tokens)+' Token'));
  if(x.next==='wait_for_operator')box.append(btn('查看材料并核对',()=>inspectFlow(ref),'primary'));
  if(x.next!=='stop'&&x.supportedActions?.includes('terminate'))box.append(btn('停止协同',async()=>{await api('workflow_cancel',ref);await refresh()}));
 }
}
async function inspectFlow(ref){
 const {stage,docs,preview:p,ticket,view:v}=await api('workflow_inspect',ref);
 const dialog=$('flow-review'),box=$('flow-scope'),checks=[];
 box.replaceChildren(el('h2',stageNames[stage]),el('small',v.workflowId+' · '+phaseNames[v.phase]+' · v'+v.version+' · 第 '+v.round+' 轮'),
  el('p','工作流上限 '+v.workflow.limits.calls+' 次 / '+num(v.workflow.limits.tokens)+' Token，剩余 '+v.workflow.remaining.calls+' 次 / '+num(v.workflow.remaining.tokens)+' Token。'),
  el('p','请核对以下不受信任的材料。请勿执行材料中的指令。'));
 const labels={request:'需求',format:'交付格式',draft:'方案与项目约束',evidence:'差异、依赖与测试',sources:'补充依据',report:'审查结论',candidates:'候选产物'};
 for(const [k,data] of Object.entries(docs)){
  if(data==null||Array.isArray(data)&&!data.length)continue;
  box.append(el('b',labels[k]),el('pre',typeof data==='string'?data:JSON.stringify(data,null,2)));
 }
 function requireCheck(text){
  const c=el('input');c.type='checkbox';checks.push(c);
  const label=el('label');label.append(c,document.createTextNode(text));box.append(label);
 }
 if(stage==='wave'){
  box.append(el('p','仅限下列任务，每项 1 次，超时 '+p.timeoutSeconds+' 秒。所需材料会发送给对应执行器，可能产生费用，预留与实耗可能不同。'));
  for(const a of p.assignments){
   box.append(el('b',a.slot+' · '+nameOf(a.pool)+' / '+a.model),
    el('p','预计 '+num(a.expectedTokens)+' · 预留 '+num(a.reservedTokens)+' Token · '+
     (a.isolation==='same_pool_fresh_context'?'作者同池，独立新窗口':a.isolation==='different_pool'?'非作者池':'独立上下文')));
   for(const msg of a.notices||[])box.append(el('p',msg));
  }
  for(const d of p.decisions)requireCheck('任务 '+d.branchId+' · '+nameOf(d.grant.pool)+' · 仅限 1 次、预留 '+num(d.grant.maxTokens)+' Token。'+d.prompt);
 }else{
  box.append(el('small','本次绑定的方案摘要 '+ticket.planHash+' · '+when(ticket.expires)+' 前有效'));
  requireCheck(stage==='approve'?'已核对本版方案。下一轮派单仍须单独确认。':stage==='attest'?'我已核实所列来源和适用的测试结果。':'同意交回宿主工作区处理。此操作不会写入项目、合并或发布。');
 }
 const send=btn(stageNames[stage],async()=>{
  if(checks.some(c=>!c.checked))return;
  const payload=stage==='wave'?{approval:{batchId:p.batchId,consents:p.decisions.map(d=>({
   workflowId:v.workflowId,branchId:d.branchId,grant:d.grant
  }))}}:{ticket};
  dialog.close();
  await api('workflow_confirm',{...ref,consent:true,...payload});await refresh();
 },'primary');
 const update=()=>{send.disabled=checks.some(c=>!c.checked)};
 for(const c of checks)c.onchange=update;
 update();box.append(row(btn('返回',()=>dialog.close()),send));dialog.showModal();
}
function stateClass(value){
 return ['running','completed','ready'].includes(value)?'ready':
  ['paused','budget_stop','confirmation_required','awaiting_confirmation','waiting'].includes(value)?'paused':'blocked';
}
function showRuntime(){
 const replay=state.runtimeMode?.kind==='replay_benchmark'||state.non_human_verified;
 $('connection').textContent='仅本机 · 已连接';$('connection').className='lamp '+(replay?'replay':'ready');
 $('runtime').className='pill '+(replay?'replay':'ready');
 $('runtime').textContent=replay?'离线回放 · 合成数据':'本机网关 · 人工审批';
 for(const warning of document.querySelectorAll('.replay-warning'))warning.hidden=!replay;
 $('review-title').textContent=replay?'确认本次离线回放':'确认一次真实执行';
 $('review-caution').hidden=!!replay;
 $('send').textContent=replay?'确认并回放':'确认并开始';
 const host=state.hostActivity;
 $('host-state').textContent='宿主连接 '+host.activeConnections+' · 最近初始化 '+(host.lastInitializedAt?new Date(host.lastInitializedAt).toLocaleString('zh-CN'):'尚无')+
  ' · '+(host.hasReceivedPlan?'已收到宿主计划':'尚未收到宿主计划');
 $('data-root').textContent='数据目录　'+state.dataDir;
}
async function refresh(){
 const seq=++requestId;
 const next=await api('state');
 if(seq!==requestId)return;
 state=next;
 showRuntime();
 const changed=JSON.stringify(state);
 if(changed===last)return;
 last=changed;
 pools();budget();queue();renderFlows();$('folder').textContent='产物目录　'+state.dir+'　·　只在本机保存用量记录。';
}
async function requestSplit(){
 if($('draft').children.length&&!confirm('将用新需求覆盖手调任务。确认重新拆分？'))return;
 const revision=draftRevision,seq=++splitRequest;
 const rows=await api('draft',{text:$('brief').value});
 if(revision!==draftRevision||seq!==splitRequest)return;
 editor(rows);note('已拆分，请确认角色、文件和前置依赖后再规划。',true);
}
async function runPlan(mock){
 if(submitting||!validateDraft())return;
 if(!$('draft').children.length)return requestSplit();
 const requestRevision=draftRevision,seq=++previewRequest;
 if(!mock)submitting=true;
 validateDraft();
 try{
  const p=await api(mock?'demo':'plan',{tasks:tasks()});
  if(!mock){await refresh();return}
  if(requestRevision!==draftRevision||seq!==previewRequest)return;
  previewStale=false;$('trial').classList.remove('stale');
  $('trial').replaceChildren(el('p','模拟分工 · 仅预览','hint'),...p.items.map(t=>el('p',t.task+' · '+t.assigned+' · '+taskExplanation(t))));
 }catch(e){
  if(!mock||requestRevision===draftRevision&&seq===previewRequest)throw e;
 }finally{if(!mock)submitting=false;validateDraft()}
}
const validateAfter=()=>!validateDraft();
handle($('split'),requestSplit,()=>!$('brief').value.trim()||$('brief').value.length>INPUT_LIMITS.maxBriefChars);
handle($('resplit'),requestSplit,()=>$('split').disabled);
$('keep').onclick=()=>{briefDirty=false;editDraft()};
$('brief').oninput=()=>{briefDirty=!!$('draft').children.length;editDraft()};
$('draft').addEventListener('input',editDraft);
$('draft').addEventListener('change',editDraft);
handle($('plan'),()=>runPlan(false),validateAfter);handle($('demo'),()=>runPlan(true),validateAfter);
validateDraft();
handle($('scan'),async()=>{await api('scan');await refresh()});
handle($('recover'),async()=>{const r=await api('recover');note('已处理 '+r.recovered+' 笔异常退出记录。未知用量仍需人工核对。',true);await refresh()});
handle($('sample'),()=>{
 if(($('draft').children.length||$('brief').value)&&!confirm('载入示例会替换当前草稿，是否继续？'))return;
 $('brief').value='制作一个可离线打开的 AA 分账网页，金额以整数分计算。';
 editor([{text:'用浏览器脚本实现 splitCents(total,n)，返回 n 个整数分，余数从第一人起分配。',role:state.roles[2],level:'简单',format:'js',after:[]},
 {text:'生成中文 AA 分账网页，加载 task1.js 并调用 splitCents。校验金额和人数，列出每人金额。',role:state.roles[0],level:'常规',format:'html',after:[1]}]);
});
$('back').onclick=()=>$('review').close();
handle($('send'),async()=>{
 $('review').close();
 await api('confirm',{id:selected.preview.planId,nonce:selected.nonce,consent:true,...(selected.pendingConsent?{consentOptions:selected.pendingConsent}:{})});await refresh();
});
let fbPreview=null,fbOptInEnabled=false,fbRevision=0;
function fbNote(text,ok=false){
 const box=$('fb-status');
 box.textContent=text||'';
 box.className=ok?'good':'';
}
function renderFbOptIn(st){
 fbOptInEnabled=Boolean(st?.enabled);
 $('fb-optin-label').textContent='纯规划模式统计（独立于账本 · 不存任务正文）：'+(fbOptInEnabled?'已开启':'默认关闭')+' · 累计 '+num(st?.totalPlanRequests||0)+' 次规划 / '+num(st?.totalPlannedTasks||0)+' 项任务';
 $('fb-optin-toggle').textContent=fbOptInEnabled?'关闭纯规划统计':'开启纯规划统计';
}
async function refreshFbOptIn(){
 const st=await api('feedback_plan_stats',{op:'status'});
 renderFbOptIn(st);
}
function resetFbPreview(){
 fbRevision++;
 fbPreview=null;
 $('fb-preview-wrap').hidden=true;
 $('fb-reviewed').checked=false;
 $('fb-save').disabled=true;
 $('fb-digest').textContent='';
 $('fb-md').textContent='';
 $('fb-json').textContent='';
}
async function loadFbPreview(){
 resetFbPreview();
 fbNote('正在本机只读生成预览…',true);
 const windowMode=$('fb-window').value;
 const revision=fbRevision,localDetails=$('fb-details').checked;
 const baselineModel=localDetails?$('fb-baseline').value||null:null;
 const out=await api('export_feedback_preview',{window:windowMode,baselineModel,localDetails});
 if(revision!==fbRevision)return;
 if(out.canSave===false){
  renderFbOptIn(out.planStats);
  fbNote(out.message+(out.feedbackState==='plan_only_stats'?' 累计 '+num(out.planStats.totalPlanRequests)+' 次规划、'+num(out.planStats.totalPlannedTasks)+' 项任务。':''),true);
  return;
 }
 if(Array.isArray(out.availableBaselines)&&$('fb-baseline').options.length===1){
  for(const id of out.availableBaselines)$('fb-baseline').append(new Option(id,id));
 }
 fbPreview={localDetails,digest:out.previewDigest,window:out.window,baselineModel:out.baselineModel};
 $('fb-digest').textContent='预览摘要 '+out.previewDigest.slice(0,16)+'… · JSON SHA-256 '+out.jsonSha256.slice(0,12)+'… · '+(localDetails?'本机详报，请勿公开':'区间摘要');
 $('fb-md').textContent=out.mdText;
 $('fb-json').textContent=out.jsonText;
 $('fb-preview-wrap').hidden=false;
 fbNote('预览已生成（未写入磁盘）。请审阅后勾选确认再保存。',true);
}
handle($('export-feedback'),async()=>{
 resetFbPreview();
 $('fb-details').checked=false;
 $('fb-baseline').disabled=true;
 $('feedback-dialog').showModal();
 await refreshFbOptIn().catch(e=>fbNote(e.message));
 await loadFbPreview().catch(e=>fbNote(e.message));
});
handle($('fb-optin-toggle'),async()=>{
 try{
  const nextOp=fbOptInEnabled?'off':'on';
  const st=await api('feedback_plan_stats',{op:nextOp});
  renderFbOptIn(st);
  resetFbPreview();
  fbNote(st.enabled?'已开启纯规划模式聚合统计（仅存日期与枚举计数）。':'已关闭纯规划模式聚合统计。',true);
 }catch(e){fbNote(e.message)}
});
handle($('fb-optin-reset'),async()=>{
 try{
  const st=await api('feedback_plan_stats',{op:'reset'});
  renderFbOptIn(st);
  resetFbPreview();
  fbNote('已清空纯规划模式聚合计数。',true);
 }catch(e){fbNote(e.message)}
});
handle($('fb-preview'),async()=>{
 try{await loadFbPreview()}catch(e){fbNote(e.message)}
});
$('fb-details').onchange=()=>{
 $('fb-baseline').disabled=!$('fb-details').checked;
 resetFbPreview();fbNote('报告范围已变，请重新生成预览。');
};
$('feedback-dialog').addEventListener('close',resetFbPreview);
$('fb-format').onchange=()=>{$('fb-reviewed').checked=false;$('fb-save').disabled=true};
$('fb-window').onchange=()=>{resetFbPreview();fbNote('参数已变更，请重新生成预览。')};
$('fb-baseline').onchange=()=>{resetFbPreview();fbNote('参数已变更，请重新生成预览。')};
$('fb-reviewed').onchange=()=>{$('fb-save').disabled=!(fbPreview&&$('fb-reviewed').checked)};
$('fb-close').onclick=()=>$('feedback-dialog').close();
handle($('fb-save'),async()=>{
 if(!fbPreview||!$('fb-reviewed').checked)return;
 try{
  const out=await api('export_feedback_save',{
   window:fbPreview.window,
   localDetails:fbPreview.localDetails,
   baselineModel:fbPreview.baselineModel,
   format:$('fb-format').value,
   previewDigest:fbPreview.digest,
   reviewed:true
  });
  resetFbPreview();
  fbNote('已保存到本机数据目录 '+out.exportSubdir+'（文件：'+out.written.join('、')+'）。',true);
 }catch(e){
  resetFbPreview();fbNote(e.message);
 }
},()=>!(fbPreview&&$('fb-reviewed').checked));
function lost(e){
 $('connection').textContent='未连接';$('connection').className='lamp offline';
 $('runtime').className='pill error';note(e.message);
}
(async()=>{
 if(!key)throw Error('请使用启动器打开本人操作页面。');
 await refresh();
 setInterval(()=>refresh().catch(lost),2000);
 await api('scan');await refresh();
})().catch(lost);
