'use strict';
const {resolveReason,dedupeReasons,INPUT_LIMITS,suggestedFormats,targetNames}=RouteLabReasonCatalog;
const $=id=>document.getElementById(id);
const key=location.hash.slice(1)||sessionStorage.getItem('access');
if(location.hash){sessionStorage.setItem('access',key);history.replaceState(null,'','/')}
const defaultNames={codex:'Codex',agy:'Antigravity',agyPartner:'Claude Code',dsh:'DeepSeek Harness',mcode:'MiniMax Code',qoder:'Qoder CLI',opencode:'OpenCode',ds:'DeepSeek',stop:'暂停'};
const nameOf=id=>(state?.names?.[id]||defaultNames[id]||id);
const states={round_done:'等待下一轮',completed:'文件已生成',cancelled:'已取消',running:'执行中',timeout:'执行超时',paused:'暂停',
 confirmation_required:'待决定',exhausted:'已耗尽',
 budget_stop:'预算上限',reconciliation_required:'待核账',pool_busy:'占用中',shared_budget_stop:'预算不足',
 interrupted:'已中断',unknown:'待核对',confirmed:'已确认',not_submitted:'未提交',submitted:'已提交',reserved:'已预留',
 authentication:'登录失效',transport:'连接异常',missing_usage:'缺回执',provider_limit:'限流',quota_exhausted:'已耗尽',invalid_output:'格式异常'};
const num=n=>n==null?'?':n.toLocaleString('zh-CN');
const compactNum=n=>{
 if(n==null)return '?';
 if(n>=1e6)return (n/1e6).toFixed(n%1e6===0?0:1)+'M';
 if(n>=1e3)return (n/1e3).toFixed(n%1e3===0?0:1)+'K';
 return String(n);
};
const money=n=>n==null?'?':'¥'+(n/100).toFixed(2);
const usd=n=>'$'+(n>=1?n.toFixed(2):n>=0.01?n.toFixed(3):n.toFixed(4));
const cny=n=>'¥'+(n>=1?n.toFixed(2):n>=0.01?n.toFixed(3):n.toFixed(4));
const when=t=>t?new Date(t).toLocaleTimeString('zh-CN',{hour12:false}):'—';
const SVG_NS='http://www.w3.org/2000/svg';
const POOL_ORDER=['codex','agy','agyPartner','dsh','mcode','qoder','opencode','ds'];
const NOT_INTEGRATED_BLOCKERS=new Set(['unscanned','missing','no_key','probe_only','partner_disabled','no_local_executor','not_configured','unverified','login_required','auth_http_error','launch_failed','native_module_mismatch','no_models','unavailable']);
function isCallableAgent(item){
 return Boolean(item&&(item.eligible||(item.detected&&item.enabled&&!(item.blockers||[]).some(b=>NOT_INTEGRATED_BLOCKERS.has(b)))));
}
const CAP_PRESETS=[80000,500000,1000000,5000000,8000000,10000000];
function parseTokenInput(raw){
 if(typeof raw==='number')return Number.isSafeInteger(raw)&&raw>=1000&&raw<=1e9?raw:null;
 const s=String(raw??'').trim();
 // Only strip complete thousands groups. Never round a fractional Token.
 const m=/^(\d{1,3}([,_ ])\d{3}(?:\2\d{3})*|\d+)(?:\.(\d+))?\s*([kKmM]?)$/.exec(s);
 if(!m)return null;
 const digits={k:3,m:6,'':0}[m[4].toLowerCase()];
 const fraction=(m[3]||'').replace(/0+$/,'');
 if(fraction.length>digits)return null;
 const n=Number(m[1].replace(/[ ,_]/g,'')+fraction.padEnd(digits,'0'));
 return Number.isSafeInteger(n)&&n>=1000&&n<=1e9?n:null;
}

function el(tag,text,css){
 const n=document.createElement(tag);
 if(text!==undefined)n.textContent=String(text);
 if(css)n.className=css;
 return n;
}
function svgEl(tag,attrs={}){
 const n=document.createElementNS(SVG_NS,tag);
 for(const [k,v] of Object.entries(attrs))n.setAttribute(k,String(v));
 return n;
}
function row(...nodes){const n=el('div',undefined,'bar');n.append(...nodes);return n}
function note(text,ok=false){const n=$('notice');if(!n)return;n.textContent=text||'';n.className=ok?'good':''}
async function api(action,params={}){
 let res;
 try{res=await fetch('/operator',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
  body:JSON.stringify({action,...params})})}
 catch{
  const error=Error('无法连接本机工作台。请检查服务，恢复后先核对队列和账本，避免重复提交。');
  lost(error);
  throw error;
 }
 const out=await res.json();
 if(!res.ok)throw Error(out.error||'操作失败');
 return out;
}
function handle(node,fn,disabledAfter=()=>false){
 node.onclick=async()=>{
  node.disabled=true;note('');
  try{await fn()}catch(e){
   if(node.closest('#pool-cap-dialog')){
    $('pool-cap-status').className='';
    $('pool-cap-status').textContent=e.message;
   }else note(e.message);
  }finally{node.disabled=disabledAfter()}
 };
 return node;
}
function btn(label,fn,css){const b=el('button',label,css);b.type='button';return handle(b,fn)}

/* Crisp monochrome inline SVG UI icons (strict CSP safe) */
function uiIconSvg(name,size=15){
 const svg=svgEl('svg',{viewBox:'0 0 24 24',width:size,height:size,'aria-hidden':'true'});
 if(name==='refresh'){
  svg.append(
   svgEl('path',{d:'M20 12a8 8 0 1 1-2.34-5.66L20 8.5',fill:'none',stroke:'currentColor','stroke-width':'2','stroke-linecap':'round','stroke-linejoin':'round'}),
   svgEl('path',{d:'M20 3.5v5h-5',fill:'none',stroke:'currentColor','stroke-width':'2','stroke-linecap':'round','stroke-linejoin':'round'})
  );
 }else if(name==='export'){
  svg.append(
   svgEl('path',{d:'M12 3v12M8 7l4-4 4 4',fill:'none',stroke:'currentColor','stroke-width':'2','stroke-linecap':'round','stroke-linejoin':'round'}),
   svgEl('path',{d:'M4 15v3.5A2.5 2.5 0 0 0 6.5 21h11a2.5 2.5 0 0 0 2.5-2.5V15',fill:'none',stroke:'currentColor','stroke-width':'2','stroke-linecap':'round'})
  );
 }else if(name==='tune'){
  svg.append(
   svgEl('path',{d:'M4 7h10M18 7h2M4 17h4M12 17h8M4 12h16',fill:'none',stroke:'currentColor','stroke-width':'1.9','stroke-linecap':'round'}),
   svgEl('circle',{cx:16,cy:7,r:2,fill:'currentColor'}),
   svgEl('circle',{cx:10,cy:17,r:2,fill:'currentColor'})
  );
 }else if(name==='plus'){
  svg.append(svgEl('path',{d:'M12 5v14M5 12h14',fill:'none',stroke:'currentColor','stroke-width':'2.2','stroke-linecap':'round'}));
 }else if(name==='minus'){
  svg.append(svgEl('path',{d:'M6.5 12h11',fill:'none',stroke:'currentColor','stroke-width':'2.2','stroke-linecap':'round'}));
 }else if(name==='reset'){
  svg.append(
   svgEl('path',{d:'M4 12a8 8 0 1 0 2.34-5.66L4 8.5',fill:'none',stroke:'currentColor','stroke-width':'2','stroke-linecap':'round','stroke-linejoin':'round'}),
   svgEl('path',{d:'M4 3.5v5h5',fill:'none',stroke:'currentColor','stroke-width':'2','stroke-linecap':'round','stroke-linejoin':'round'})
  );
 }else if(name==='play'){
  svg.append(svgEl('path',{d:'M7 5l12 7-12 7V5z',fill:'currentColor'}));
 }
 return svg;
}
function iconBtn(name,label,fn,css='icon-btn'){
 const b=el('button',undefined,css);
 b.type='button';
 b.setAttribute('aria-label',label);
 b.title=label;
 b.append(uiIconSvg(name,css.includes('sm')?13:15));
 return handle(b,fn);
}

/* Hydrate static header icon buttons */
$('scan').replaceChildren(uiIconSvg('refresh',15));
$('export-feedback').replaceChildren(uiIconSvg('export',15));
if($('run-queue'))$('run-queue').replaceChildren(uiIconSvg('play',14));
const deferText={
 quota_subscription_exhausted:'跳过 · 订阅额度耗尽',quota_pool_exhausted:'跳过 · 池额度不足',
 skipped_same_model:'跳过 · 同模型已耗尽',no_alternative_model:'暂无可用替代模型',
 timeout_retryable:'本轮超时，待重试',round_budget:'本轮预算已用完',dependency_blocked:'等待前序任务',
 reconcile_pending:'待核对',reconciled:'已核对，待重试',cancelled:'已取消，待重试',
 interrupted:'执行中断，待重试',artifact_changed:'文件已变更，待重做'
};
function roundLabel(j){
 const n=j.round+1;
 return '开始第'+(['','','二','三','四','五','六','七','八','九','十'][n]||n)+'轮（'+j.pendingNextRound.length+' 项待处理）';
}
async function startNext(x){
 try{await api('start_round',{id:x.preview.planId,nonce:x.nonce})}
 finally{await refresh()}
}
const rejectReasonText={
 below_min_pass:'预计通过率未达要求',
 pending_evaluation:'新模型待评估',
 insufficient_budget:'预算不足',
 insufficient_window_quota:'窗口额度不足',
 budget_group_frozen:'共享预算组已冻结',
 quota_exhausted:'额度已耗尽',
 no_eligible_v2_candidate:'没有符合要求的模型',
 no_monotonic_jump_candidate:'无满足跃迁门槛的升级候选',
 non_quality_failure_format:'格式错误（非质量失败）',
 non_quality_failure_truncated:'输出截断（非质量失败）',
 non_quality_failure_protocol:'协议错误（非质量失败）',
 missing_json_strict:'缺少严格 JSON 输出能力',
 missing_vision:'缺少视觉能力',
 context_window_exceeded:'上下文超限',
 output_window_exceeded:'输出超限',
 canary_low_risk_only:'试运行模型仅接受低风险任务',
 below_min_ability:'能力未达要求',
 privacy_stop:'仅限本地处理',
 blocked:'上次用量待核对',
 wallet_empty:'账户余额已耗尽',
 group_exhausted:'共享预算组已耗尽',
 unverified:'登录状态未确认',
 login_required:'需先登录',
 native_module_mismatch:'原生模块 ABI 不兼容',
 stale:'读数已过期'
};
const deferErrorLabels={
 format_error:'格式/语法异常',invalid_output:'输出无效',truncation:'输出截断',
 quality_failure:'质量未达标',protocol_error:'协议异常',timeout:'执行超时',
 worker_failed:'执行失败',empty_output:'空输出',missing_usage:'缺少用量回执',
 quota_exhausted:'额度耗尽',provider_limit:'限流'
};
function roundPanel(x,n){
 const j=x.job;
 if(!j?.round)return;
 const box=el('div',undefined,'round-panel');
 const meta=el('div',undefined,'round-history');
 const totalTasks=x.preview.items.length,doneCount=j.writtenCount??j.completed?.length??0;
 const pendingCount=j.pendingNextRound?.length??0;
 meta.append(el('strong','第 '+j.round+' / '+j.maxRounds+' 轮 · 已完成 '+doneCount+'/'+totalTasks+' 项'+(pendingCount?' · 待处理 '+pendingCount+' 项':'')));
 if(j.autoContinue)meta.append(el('span','自动续轮','pill'));
 if(x.source==='recovered')meta.append(el('span','重启后恢复','pill'));
 for(const r of j.rounds){
  let reasonNote='';
  if(!r.done.length&&r.deferred?.length){
   const first=r.deferred[0];
   const rText=first.frozenByTask?'同组因任务 '+first.frozenByTask+' 待核对冻结':
    first.reasonCode==='no_alternative_model'&&first.lastError?(deferErrorLabels[first.lastError.errorCategory||first.lastError.state]||first.lastError.state)+'后无替代模型':
    (deferText[first.reasonCode]||first.reasonCode);
   reasonNote=' · 结轮：'+rText;
  }
  const line=el('small','第 '+r.round+' 轮 · '+r.calls+' 次 · '+num(r.tokens)+' 已确认 tok · 完成 '+r.done.length+' 项'+reasonNote);
  line.title='完成 '+(r.done.join('、')||'无')+' · 待处理 '+(r.deferred.map(a=>a.task).join('、')||'无');
  meta.append(line);
 }
 box.append(meta);
 if(Array.isArray(j.artifacts)&&j.artifacts.length){
  const arts=el('div',undefined,'round-actions artifacts-list');
  arts.append(el('small','产物（'+j.artifacts.length+'）'));
  for(const a of j.artifacts){
   const line=el('div',undefined,'artifact-row');
   line.append(el('span','任务 '+a.task+' · '+(a.file||'')+' · '+num(a.tokens||0)+' tok'+(a.model?' · '+a.model:'')+(a.pool?' · '+a.pool:'')),
    el('code',a.path||a.file));
   if(a.path)line.append(btn('复制路径',async()=>{try{await navigator.clipboard.writeText(a.path);note('已复制：'+a.path,true)}catch{note('复制失败，请手动选择路径。')}},'xs copy-artifact-path'));
   arts.append(line);
  }
  box.append(arts);
 }
 if(j.nextStepText)box.append(el('small',j.nextStepText,'round-hint'));
 if(j.pendingNextRound.length&&['round_done','reconciliation_required'].includes(j.roundState)){
  const actions=el('div',undefined,'round-actions');
  const button=btn(roundLabel(j),()=>startNext(x),'primary start-round');
  button.disabled=!x.canStartNextRound;
  actions.append(button);
  const msg=j.reconcile.length?'有 '+j.reconcile.length+' 笔用量待核对':j.nextRoundBlock||
   (j.rounds.at(-1)?.done.length===0?'本轮未完成新任务，建议先检查额度和模型。':'下一轮只处理未完成的任务。');
  actions.append(el('small',msg));
  box.append(actions);
  const hints=new Set(j.pendingNextRound.map(a=>a.hint).filter(Boolean));
  if(j.pendingNextRound.some(a=>a.reasonCode==='artifact_changed'))hints.add('校验未通过的原文件会保留在同目录，名称以 .previous- 开头。');
  for(const hint of hints)box.append(el('small',hint,'round-hint'));
  const allRejs=j.pendingNextRound.flatMap(a=>(a.rejections||[]).map(r=>({task:a.task,...r})));
  if(allRejs.length){
   const det=el('details',undefined,'rejections-details');
   det.append(el('summary','查看选路拒因（'+allRejs.length+'）'));
   for(const rej of allRejs){
    const label=rejectReasonText[rej.reason]||rej.reason;
    det.append(el('small','任务 '+rej.task+' · '+nameOf(rej.poolId)+(rej.modelId?' / '+rej.modelId:'')+(rej.effort?' ('+rej.effort+')':'')+' · '+label+' ['+rej.reason+']'));
   }
   box.append(det);
  }
  for(const r of j.reconcile){
   const line=el('div',undefined,'round-actions');
   line.append(el('span','任务 '+r.task+' · '+nameOf(r.pool)+' · 预留 '+num(r.tokens)+' tok'),
    btn('核对并结清',()=>openReconcile(x,r),'xs reconcile-call'));
   box.append(line);
  }
 }
 n.append(box);
}
async function loadReconcileDiag(callId,choice,change){
 const box=$('reconcile-diag');
 if(!box)return;
 box.hidden=true;box.replaceChildren();
 try{
  const diag=await api('inspect_call_diagnostic',{callId});
  if(box.dataset.callId!==callId)return;
  box.replaceChildren();
  const sum=diag?.recommendation?.summary||'请结合提供方记录人工核对。';
  box.append(el('small',sum,diag?.recommendation?.likelyNotSubmitted?'diag-likely':'diag-note'));
  if(diag?.available){
   box.append(el('small','诊断 · exit='+(diag.exitCode??'—')+' · timeout='+(diag.timedOut?'是':'否')+' · usage='+(diag.usagePresent?'有':'无')+' · output='+(diag.outputPresent?'有':'无')+(diag.error?' · '+diag.error:'')));
   if(diag.stderrSummary){
    const det=el('details');det.append(el('summary','stderr 摘要'),el('pre',diag.stderrSummary));box.append(det);
   }
  }
  if(diag?.recommendation?.likelyNotSubmitted){
   box.append(btn('按诊断填入：未提交',()=>{choice.value='not_submitted';change()},'xs diag-prefill'));
  }
  box.hidden=false;
 }catch{}
}
function setupReconcileDialog({scopeText,holdText,pool,callId,onSubmit}){
 const dialog=$('reconcile-dialog'),choice=$('reconcile-state'),tokens=$('reconcile-tokens'),cents=$('reconcile-cents');
 const submit=$('reconcile-submit'),error=$('reconcile-error'),diagBox=$('reconcile-diag');
 $('reconcile-scope').textContent=scopeText;
 $('reconcile-hold').textContent=holdText;
 choice.value='confirmed';tokens.value='';cents.value='';error.textContent='';
 const change=()=>{
  const sent=choice.value==='confirmed';
  $('reconcile-token-field').hidden=!sent;$('reconcile-fee-field').hidden=!sent||pool!=='ds';
  $('reconcile-warning').textContent=sent?'结清后会按填写值记入账本。':'仅在确认请求从未发出时选择未提交，此操作会释放预留。';
 };
 choice.onchange=change;change();
 if(diagBox){diagBox.dataset.callId=callId;loadReconcileDiag(callId,choice,change);}
 $('reconcile-back').onclick=()=>dialog.close();
 submit.onclick=async()=>{
  error.textContent='';submit.disabled=true;
  try{
   const body={callId,state:choice.value};
   if(body.state==='confirmed'){
    if(!/^[1-9]\d*$/.test(tokens.value.trim()))throw Error('请输入实际消耗的正整数 Token 数。');
    body.tokens=Number(tokens.value);
    if(pool==='ds'){
     if(!/^\d+$/.test(cents.value.trim()))throw Error('请输入实际 API 费用，单位为分。');
     body.apiCents=Number(cents.value);
    }
   }
   await onSubmit(body);dialog.close();await refresh();
  }catch(e){error.textContent=e.message}finally{submit.disabled=false}
 };
 dialog.showModal();
 if(!tokens.hidden)tokens.focus();
}
function openReconcile(x,r){
 setupReconcileDialog({
  scopeText:'计划 '+x.preview.planId.slice(0,8)+' · 任务 '+r.task+' · '+nameOf(r.pool)+' · 调用 '+r.callId,
  holdText:'预留 '+num(r.tokens)+' Token。请根据实际回执或账单填写，预留量不能代表实际用量。',
  pool:r.pool,callId:r.callId,
  onSubmit:body=>api('reconcile_call',{id:x.preview.planId,nonce:x.nonce,...body})
 });
}
function openOrphanReconcile(r){
 setupReconcileDialog({
  scopeText:'孤立账本记录 · '+nameOf(r.pool)+' · 调用 '+r.id,
  holdText:'预留 '+num(r.tokens)+' Token · '+money(r.apiCents)+'。该记录对应的计划不在当前队列中，请核实后结清。',
  pool:r.pool,callId:r.id,
  onSubmit:body=>api('reconcile_ledger_call',{...body,ledgerRevision:state.budget.revision})
 });
}
function openLimitsDialog(x){
 const dialog=$('limits-dialog'),p=x.preview,lim=x.job?.limits||p.limits;
 const timeout=$('limits-timeout'),rounds=$('limits-rounds'),calls=$('limits-calls'),tokens=$('limits-tokens');
 const error=$('limits-error'),submit=$('limits-submit');
 $('limits-scope').textContent='计划 '+p.planId.slice(0,8)+(x.job?'（当前第 '+x.job.round+' 轮）':'（尚未启动）');
 timeout.value=String(lim.timeoutSeconds??300);
 rounds.value=String(lim.maxRounds??3);
 calls.value=String(lim.maxCalls??4);
 tokens.value=String(lim.stopAfterTokens??80000);
 error.textContent='';
 $('limits-back').onclick=()=>dialog.close();
 submit.onclick=async()=>{
  error.textContent='';submit.disabled=true;
  try{
   const parsed={
    timeoutSeconds:Number(timeout.value),
    maxRounds:Number(rounds.value),
    maxCalls:Number(calls.value),
    stopAfterTokens:Number(tokens.value)
   };
   await api('update_plan_limits',{id:p.planId,nonce:x.nonce,limits:parsed});
   dialog.close();await refresh();note('已更新本计划上限。',true);
  }catch(e){error.textContent=e.message}finally{submit.disabled=false}
 };
 dialog.showModal();
 timeout.focus();
}
let activeRunAction=null,connected=false;
function reviewAction(x){
 const p=x.preview,j=x.job;
 if(!j&&p.execution?.next==='await_confirmation')return 'confirm';
 if(!j&&p.execution?.next==='ask_user_confirmation'&&p.decision?.grant)return 'confirm';
 if(j?.lifecycleState==='awaiting_grant'&&j.decision?.grant)return 'decide';
 return null;
}
function invalidateReview(reason){
 if(!$('review').open)return;
 selected=null;
 $('send').disabled=true;
 $('review-status').textContent=reason;
}
function checkReview(){
 if(!selected)return;
 const x=state.list.find(row=>row.preview.planId===selected.id);
 if(!x||x.nonce!==selected.nonce||reviewAction(x)!==selected.action){
  invalidateReview('计划已更新、过期或撤下。请返回队列，重新核对当前计划。');
 }
}
function syncRunAction(){
 const runBtn=$('run-queue');
 activeRunAction=null;
 const list=(state?.list||[]).slice().reverse();
 const actions=list.filter(x=>reviewAction(x)||x.canStartNextRound);
 if(connected&&actions.length>1){
  activeRunAction={label:'选择要核对的计划',fn:()=>{
   note('有多个计划，请在相应卡片上选择要核对或继续的计划。',true);
   document.querySelector('.review-plan,.start-round:not(:disabled)')?.focus();
  }};
 }else if(connected&&actions.length){
  const x=actions[0];
  activeRunAction=reviewAction(x)?
   {label:x.job?'核对追加授权':'核对并执行',fn:()=>approval(x)}:
   {label:roundLabel(x.job),fn:()=>{if(confirm(roundLabel(x.job)+'？请先核对该计划剩余任务和额度。'))return startNext(x)}};
 }
 runBtn.disabled=!activeRunAction;
 const waiting=list.find(x=>x.job?.reconcile?.length||x.job?.nextRoundBlock)?.job;
 const lbl=!connected?'连接中断，等待恢复':activeRunAction?.label||waiting?.nextRoundBlock||(waiting?'有 '+waiting.reconcile.length+' 笔用量待核对':'暂无可执行任务');
 runBtn.setAttribute('aria-label',lbl);
 runBtn.title=lbl;
}

/* Official Brand SVG Icons (bundled locally offline under /icons/) */
const OFFICIAL_ICON_MAP={
 codex:'/icons/codex.svg',
 agy:'/icons/agy.svg',
 agyPartner:'/icons/agyPartner.svg',
 dsh:'/icons/dsh.svg',
 ds:'/icons/dsh.svg',
 mcode:'/icons/mcode.svg',
 qoder:'/icons/qoder.svg',
 opencode:'/icons/opencode.svg'
};
function agentIconEl(id){
 const src=Object.hasOwn(OFFICIAL_ICON_MAP,id)?OFFICIAL_ICON_MAP[id]:null;
 if(src){
  const img=document.createElement('img');
  img.src=src;
  img.alt='';
  img.className='agent-brand-img';
  img.width=22;
  img.height=22;
  img.draggable=false;
  return img;
 }
 const svg=svgEl('svg',{viewBox:'0 0 24 24',width:22,height:22,'aria-hidden':'true'});
 svg.append(
  svgEl('rect',{x:6,y:6,width:12,height:12,rx:2.5,fill:'none',stroke:'currentColor','stroke-width':'1.7'}),
  svgEl('path',{d:'M9 3.5V6M15 3.5V6M9 18v2.5M15 18v2.5M3.5 9H6M3.5 15H6M18 9h2.5M18 15h2.5',fill:'none',stroke:'currentColor','stroke-width':'1.6','stroke-linecap':'round'})
 );
 return svg;
}

function svgQuotaRings(config){
 const {mode,w7=null,w5=null,pct=null,stale=false,label=''}=config;
 const svg=svgEl('svg',{viewBox:'0 0 56 56',class:'quota-rings',role:'img','aria-label':label||'额度状态'});
 const addRing=(ringKey,r,val,strokeClass,trackClass)=>{
  svg.append(svgEl('circle',{cx:28,cy:28,r,class:'ring-track '+trackClass}));
  if(val==null||!Number.isFinite(val)||val<=0)return;
  const safe=Math.max(0,Math.min(100,val));
  const circ=2*Math.PI*r;
  const filled=(safe/100)*circ;
  const tone=safe<=15?' tone-crit':safe<=35?' tone-warn':'';
  svg.append(svgEl('circle',{
   cx:28,cy:28,r,
   'data-ring':ringKey,
   class:'ring-fill '+strokeClass+tone,
   'stroke-dasharray':filled.toFixed(2)+' '+circ.toFixed(2),
   'stroke-dashoffset':'0',
   transform:'rotate(-90 28 28)'
  }));
 };
 if(mode==='dual'){
  addRing('7d',25,stale?null:w7,'ring-outer','ring-outer');
  addRing('5h',19.5,stale?null:w5,'ring-inner','ring-inner');
 }else if(mode==='ledger'){
  addRing('ledger',22.5,stale?null:pct,'ring-single','ring-single');
 }else{
  svg.append(svgEl('circle',{cx:28,cy:28,r:22.5,class:'ring-track ring-single'}));
 }
 return svg;
}

function svgMeter(pct,tone=''){
 const safe=pct==null?0:Math.max(0,Math.min(100,Math.round(pct)));
 const resolvedTone=tone||(pct==null?'tone-muted':safe<=15?'tone-crit':safe<=35?'tone-warn':'');
 const svg=svgEl('svg',{viewBox:'0 0 100 6',preserveAspectRatio:'none',class:'svg-bar',role:'img','aria-label':pct==null?'未知':safe+'%'});
 svg.append(svgEl('rect',{x:0,y:0,width:100,height:6,rx:3,class:'svg-bar-track'}));
 if(safe>0)svg.append(svgEl('rect',{x:0,y:0,width:safe,height:6,rx:3,class:'svg-bar-fill'+(resolvedTone?' '+resolvedTone:'')}));
 return svg;
}

function meterBlock(label,valueText,pct,tone,valueClass=''){
 const wrap=el('div',undefined,'q-meter');
 const head=el('div',undefined,'q-meter-head');
 head.append(el('span',label),el('b',valueText,valueClass));
 wrap.append(head,svgMeter(pct,tone));
 return wrap;
}

/* API pricing estimation helpers */
function pricingOf(poolId){
 return Array.isArray(state?.pricingCatalog?.[poolId])?state.pricingCatalog[poolId]:[];
}
function estimateCostRange(poolId,tokens){
 const list=pricingOf(poolId);
 if(!list.length||!Number.isFinite(tokens)||tokens<=0)return null;
 const fx=Number.isFinite(state?.fxUsdToCny)?state.fxUsdToCny:7.2;
 const rates=list.map(m=>m.blended8020).filter(n=>Number.isFinite(n)&&n>=0);
 if(!rates.length)return null;
 const minRate=Math.min(...rates),maxRate=Math.max(...rates);
 const minUsd=(tokens/1e6)*minRate,maxUsd=(tokens/1e6)*maxRate;
 return {
  minUsd,maxUsd,minCny:minUsd*fx,maxCny:maxUsd*fx,fx,
  models:list.map(m=>({...m,estUsd:(tokens/1e6)*m.blended8020,estCny:(tokens/1e6)*m.blended8020*fx}))
 };
}
function formatCostBadge(est){
 if(!est)return '';
 const same=Math.abs(est.maxUsd-est.minUsd)<0.0001;
 const u=same?usd(est.minUsd):usd(est.minUsd)+'–'+usd(est.maxUsd);
 const c=same?cny(est.minCny):cny(est.minCny)+'–'+cny(est.maxCny);
 return '≈ '+u+' / '+c+' (预估)';
}
function formatCostRangeShort(est){
 if(!est)return '';
 const same=Math.abs(est.maxUsd-est.minUsd)<0.0001;
 const u=same?usd(est.minUsd):usd(est.minUsd)+'–'+usd(est.maxUsd);
 const c=same?cny(est.minCny):cny(est.minCny)+'–'+cny(est.maxCny);
 return u+' / '+c;
}
function formatEstTokRange(tok,range){
 if(Array.isArray(range)&&range.length===2&&range[0]!==range[1])
  return compactNum(range[0])+'–'+compactNum(range[1])+' tok';
 return compactNum(tok)+' tok';
}
function learnedQuotaDisplay(lq){
 const samples=lq?.samples??0;
 const s5=lq?.samples5h??0,s7=lq?.samples7d??0;
 const has5=lq?.est5hTok!=null,has7=lq?.est7dTok!=null;
 let text;
 if(has5&&has7){
  text='5h ≈ '+formatEstTokRange(lq.est5hTok,lq.est5hRange)+' · 周 ≈ '+formatEstTokRange(lq.est7dTok,lq.est7dRange)+'（'+samples+' 个样本）';
 }else if(has5){
  text='5h ≈ '+formatEstTokRange(lq.est5hTok,lq.est5hRange)+' · 周估算中（'+s7+' 个样本）';
 }else if(has7){
  text='5h 估算中（'+s5+' 个样本）· 周 ≈ '+formatEstTokRange(lq.est7dTok,lq.est7dRange);
 }else{
  text='池量估算中（'+samples+' 个样本）';
 }
 const famLines=Object.entries(lq?.families||{}).map(([fid,f])=>{
  const p5=f.est5hTok!=null?'5h≈'+compactNum(f.est5hTok)+' tok':'5h估算中('+f.samples5h+')';
  const p7=f.est7dTok!=null?'周≈'+compactNum(f.est7dTok)+' tok':'周估算中('+f.samples7d+')';
  return fid+': '+p5+' / '+p7;
 });
 const title='根据确认调用的额度变化样本反推（样本 ≥3 启用，不足 3 个沿用默认 1% ≈ 2,000 / 7,500 tok）'+(famLines.length?'\n'+famLines.join('\n'):'');
 return {text,title};
}

let state,selected,last='',requestId=0,openPopoverPool=null,popoverLeaveTimer=null;
function clearPopoverLeaveTimer(){
 if(popoverLeaveTimer){clearTimeout(popoverLeaveTimer);popoverLeaveTimer=null;}
}
function poolSortKey(a,b){
 const ia=POOL_ORDER.indexOf(a.id),ib=POOL_ORDER.indexOf(b.id);
 if(ia!==-1||ib!==-1)return (ia===-1?999:ia)-(ib===-1?999:ib);
 return a.id.localeCompare(b.id);
}

function buildPopover(item,win,stale){
 const pop=el('div',undefined,'model-popover');
 pop.setAttribute('role','region');
 pop.setAttribute('aria-label',item.name+' 可用模型列表');
 const modeLabel=item.localLedger?'Token':'订阅';
 const head=el('div',undefined,'popover-head');
 head.append(el('b',item.name),el('span',modeLabel,'pill'));
 pop.append(head);

 const ul=el('ul',undefined,'popover-list');
 const priceMap=new Map(pricingOf(item.id).map(p=>[p.familyId,p]));
 const standbyModels=Array.isArray(item.standbyModels)?item.standbyModels:[];
 const modelRow=modelId=>{
  const li=el('li');
  li.append(el('code',modelId));
  const matched=priceMap.get(modelId)||priceMap.get(modelId.replace(/-(low|medium|high|xhigh)$/i,''));
  if(matched){
   const fx=Number.isFinite(state?.fxUsdToCny)?state.fxUsdToCny:7.2;
   const poolCap=item.localLedger?.cap??null;
   const poolTxt=poolCap?' · 池≈'+cny((poolCap/1e6)*matched.blended8020*fx):'';
   li.append(el('span','$'+matched.input+'/$'+matched.output+'/1M'+poolTxt,'popover-price'));
  }
  return li;
 };
 if(item.models.length||standbyModels.length){
  for(const modelId of item.models){
   const li=modelRow(modelId);
   li.dataset.model=modelId;li.dataset.tier='active';
   ul.append(li);
  }
  if(standbyModels.length){
   const sep=el('li');sep.className='popover-standby-head';sep.textContent='备用（legacy，仅手动选择时使用）';
   ul.append(sep);
   for(const modelId of standbyModels){
    const li=modelRow(modelId);
    li.classList.add('is-standby');li.dataset.model=modelId;li.dataset.tier='standby';
    ul.append(li);
   }
  }
 }else{
  const empty=el('li');
  empty.append(el('small','—'));
  ul.append(empty);
 }
 pop.append(ul);

 const meta=el('div',undefined,'popover-meta');
 meta.append(el('span','◫ '+item.modelCount+(standbyModels.length?' (+'+standbyModels.length+' 备用)':'')+(item.version?' · v'+item.version:'')));
 if(item.id==='agyPartner')meta.append(el('span','Claude Code 独立窗口'));
 if(stale)meta.append(el('span','↻ '+when(item.vendorQuota.sampledAt)));
 if(win){
  const parts=[];
  if(win.remaining.calls!=null)parts.push(num(win.remaining.calls)+' 次');
  if(win.remaining.tokens!=null)parts.push('余 '+num(win.remaining.tokens)+' tok');
  if(parts.length)meta.append(el('span','◎ '+parts.join(' · ')));
  else if(item.learnedQuota)meta.append(el('span',learnedQuotaDisplay(item.learnedQuota).text));
  if(win.until)meta.append(el('span','↻ '+when(win.until)));
 }
 pop.append(meta);
 return pop;
}

function meterLabelEl(swatchClass,text){
 const wrap=el('span');
 if(swatchClass)wrap.append(el('i',undefined,'ring-swatch '+swatchClass));
 wrap.append(document.createTextNode(text));
 return wrap;
}

function resourceInfo(){
 const all=Object.values(state.pools);
 const ready=all.filter(p=>p.eligible);
 const detected=all.filter(p=>p.detected&&!p.eligible);
 const status=ready.length?ready.length+' 个资源可用':'暂无可用资源';
 $('resource-summary').textContent=status+(detected.length?' · '+detected.length+' 个待检查':'')+' · '+(globalRemaining()==='∞'?'全局调用与 Token 未设限':'全局剩余 '+globalRemaining());
 const details=$('resource-details');
 details.replaceChildren();
 if(!ready.length)details.append(el('p','接入可用资源后，点右上角刷新，重新计算待核对计划。'));
 for(const p of [...detected,...ready]){
  const line=el('p');
  const login=p.blockers?.some(v=>['login_required','unverified'].includes(v));
  line.append(el('b',p.name+' · '),p.eligible?'可用':login?'登录状态未确认。请本人在对应客户端核实登录，根据接入帮助重新启动工作台。':p.message||'暂不可用，请检查客户端及模型配置。');
  if(p.localLedger&&isCallableAgent(p)&&!p.vendorQuota?.isStale)line.append(' ',btn('设置 Token 上限',()=>openPoolCapDialog(p.id),'xs'));
  details.append(line);
 }
 const missing=all.filter(p=>!p.detected&&!p.eligible);
 if(missing.length)details.append(el('p','未检测到或尚未配置 · '+missing.map(p=>p.name).join('、'),'hint'));
 if(state.latest?.at&&!details.dataset.initialized){
  $('resource-info').open=!ready.length;
  details.dataset.initialized='1';
 }
}
function pools(){
 resourceInfo();
 const box=$('resources');
 const scannedAt=state.latest?when(state.latest.at):'—';
 $('scanned').textContent=state.latest?scannedAt.slice(0,5):'—';
 $('scanned').title='上次探测 '+scannedAt;
 box.replaceChildren();
 const order=Object.values(state.pools).filter(isCallableAgent).sort(poolSortKey);
 if(!order.length){
  box.append(el('small','无可用池','rail-empty'));
  updateQueueSummary();
  return;
 }
 for(const item of order){
  const {id,eligible,loginState,localLedger,modelCount,vendorQuota:q}=item;
  const win=state.budget.pools?.[id];
  const stale=q.isStale&&q.sampledAt!=null;
  const w5=localLedger||id==='ds'?null:(q.windows.find(w=>w.minutes===300)?.remaining??null);
  const w7=localLedger||id==='ds'?null:(q.windows.find(w=>w.minutes===10080)?.remaining??null);
  const quotaReadOk=localLedger?(localLedger.pct!=null):id==='ds'?(q.cents!=null):(w5!=null||w7!=null);
  const kind=stale?'stale':(eligible&&quotaReadOk)?'ready':'error';
  const node=el('article',undefined,'pool'+(stale?' pool-stale':'')+(!eligible&&!stale?' pool-blocked':''));
  if(openPopoverPool===id)node.classList.add('popover-open');
  node.dataset.pool=id;
  const ringLabel=localLedger
   ?(item.name+' Token 池 '+(localLedger.pct==null?'未知':localLedger.pct+'%'))
   :id==='ds'
    ?(item.name+' '+money(q.cents))
    :(item.name+' 周额度 '+(w7==null?'未知':num(w7)+'%')+'，5小时 '+(w5==null?'未知':num(w5)+'%'));
  const ringSvg=localLedger
   ?svgQuotaRings({mode:'ledger',pct:localLedger.pct,stale,label:ringLabel})
   :id==='ds'
    ?svgQuotaRings({mode:'balance',label:ringLabel})
    :svgQuotaRings({mode:'dual',w7,w5,stale,label:ringLabel});

  const iconWrap=el('div',undefined,'agent-icon-wrap');
  const iconKind=['codex','agy','agyPartner','dsh','ds','mcode','qoder','opencode'].includes(id)?id:'local';
  const iconBtnEl=el('button',undefined,'agent-icon-btn icon-'+iconKind);
  iconBtnEl.type='button';
  iconBtnEl.setAttribute('aria-label',item.name+' ('+modelCount+')');
  iconBtnEl.setAttribute('aria-expanded',String(openPopoverPool===id));
  iconBtnEl.title=localLedger
   ?(item.name+' · '+compactNum(localLedger.used)+'/'+compactNum(localLedger.cap)+' ('+(localLedger.pct==null?'?':localLedger.pct+'%')+') · '+modelCount+' 模型')
   :id==='ds'
    ?(item.name+' · '+money(q.cents)+' · '+modelCount+' 模型')
    :(item.name+' · 外圈 7d '+(w7==null?'?':num(w7)+'%')+' / 内圈 5h '+(w5==null?'?':num(w5)+'%')+' · '+modelCount+' 模型');
  const core=el('span',undefined,'agent-icon-core');
  core.append(agentIconEl(id));
  const dot=el('span',undefined,'status-dot '+kind);
  dot.dataset.status=kind;
  dot.title=kind==='ready'?'状态正常 · 额度读取正常':kind==='stale'?'状态已过期':'状态异常';
  iconBtnEl.append(ringSvg,core,dot);
  iconBtnEl.onclick=e=>{
   e.stopPropagation();
   clearPopoverLeaveTimer();
   openPopoverPool=openPopoverPool===id?null:id;
   for(const card of box.querySelectorAll('.pool')){
    const isOpen=card.dataset.pool===openPopoverPool;
    card.classList.toggle('popover-open',isOpen);
    card.querySelector('.agent-icon-btn')?.setAttribute('aria-expanded',String(isOpen));
   }
  };
  iconWrap.addEventListener('mouseenter',()=>{
   if(openPopoverPool===id)clearPopoverLeaveTimer();
  });
  iconWrap.addEventListener('mouseleave',()=>{
   if(openPopoverPool!==id)return;
   clearPopoverLeaveTimer();
   popoverLeaveTimer=setTimeout(()=>{
    popoverLeaveTimer=null;
    if(openPopoverPool===id)closeOpenPopover();
   },160);
  });

  const flyout=el('div',undefined,'quota-flyout');
  flyout.setAttribute('role','region');
  flyout.setAttribute('aria-label',item.name+' 额度详情');
  const top=el('div',undefined,'agent-row-top');
  top.append(el('span',item.name,'agent-name'));
  if(stale)top.append(el('span','读数已过期','pill stale'));
  else if(localLedger)top.append(iconBtn('tune','自定义 Token 池量',()=>openPoolCapDialog(id),'icon-btn sm'));
  flyout.append(top);

  const bars=el('div',undefined,'quota-bars');
  if(localLedger){
   const pct=localLedger.pct;
   const tone=pct==null?'tone-muted':pct<=15?'tone-crit':pct<=35?'tone-warn':'tone-ledger';
   const mWrap=el('div',undefined,'q-meter');
   const mHead=el('div',undefined,'q-meter-head');
   mHead.append(meterLabelEl('swatch-ledger','Token 池 '+compactNum(localLedger.used)+'/'+compactNum(localLedger.cap)),el('b',pct==null?'?':pct+'%'));
   mWrap.append(mHead,svgMeter(pct,tone));
   bars.append(mWrap);
   flyout.append(bars);
   const est=estimateCostRange(id,localLedger.cap);
   if(est){
    const tag=el('span',compactNum(localLedger.cap)+' '+formatCostBadge(est),'est-tag');
    const lines=est.models.map(m=>m.familyId+': $'+m.input+'/$'+m.output+'/1M → ≈ '+usd(m.estUsd)+' / '+cny(m.estCny));
    tag.title=num(localLedger.cap)+' tok 按官方 API 定价换算（80% 输入 / 20% 输出，预估值，不代表真实金额）\n'+lines.join('\n');
    flyout.append(tag);
    if(localLedger.used>0){
     const usedEst=estimateCostRange(id,localLedger.used);
     const usedTag=el('span','已用 '+compactNum(localLedger.used)+' tok ≈ '+formatCostRangeShort(usedEst),'est-used');
     const usedLines=usedEst.models.map(m=>m.familyId+': ≈ '+usd(m.estUsd)+' / '+cny(m.estCny));
     usedTag.title=num(localLedger.used)+' tok 已用量换算（80% 输入 / 20% 输出，预估值）\n'+usedLines.join('\n');
     flyout.append(usedTag);
    }else{
     flyout.append(el('span','已用 0 tok ≈ ¥0.00','est-used'));
    }
   }
   const sub=el('div',undefined,'pool-subline');
   sub.append(el('span','◫ '+modelCount+' 模型'),el('span','点击图标查看模型','flyout-hint'));
   flyout.append(sub);
  }else if(id==='ds'){
   const sub=el('div',undefined,'pool-subline');
   sub.append(el('strong',money(q.cents)),el('span','◫ '+modelCount+' 模型'));
   flyout.append(sub);
  }else{
   const toneFor=v=>v==null?'tone-muted':v<=15?'tone-crit':v<=35?'tone-warn':id==='agyPartner'?'tone-partner':'';
   const clsFor=v=>v==null?'':v<=15?'val-crit':v<=35?'val-warn':'';
   const m7=el('div',undefined,'q-meter');
   const h7=el('div',undefined,'q-meter-head');
   h7.append(meterLabelEl('swatch-outer','周额度 7d'),el('b',w7==null?'?':num(w7)+'%',clsFor(w7)));
   m7.append(h7,svgMeter(stale?null:w7,stale?'tone-muted':toneFor(w7)));
   const m5=el('div',undefined,'q-meter');
   const h5=el('div',undefined,'q-meter-head');
   h5.append(meterLabelEl('swatch-inner','5小时 5h'),el('b',w5==null?'?':num(w5)+'%',clsFor(w5)));
   m5.append(h5,svgMeter(stale?null:w5,stale?'tone-muted':toneFor(w5)));
   bars.append(m7,m5);
   flyout.append(bars);
   const lq=item.learnedQuota??state.budget?.poolQuotaEstimates?.[id]??null;
   const info=learnedQuotaDisplay(lq);
   const lqTag=el('span',info.text,'est-tag learned-cap');
   lqTag.title=info.title;
   flyout.append(lqTag);
   const sub=el('div',undefined,'pool-subline');
   sub.append(el('span','◫ '+modelCount+' 模型'));
   if(win?.until)sub.append(el('span','↻ '+when(win.until)));
   else sub.append(el('span','点击图标查看模型','flyout-hint'));
   flyout.append(sub);
  }

  if(stale){
   const acts=el('div',undefined,'pool-actions');
   acts.append(btn('重新探测',async()=>{await api('scan');await refresh()},'xs'));
   flyout.append(acts);
  }else if(!eligible&&item.message){
   flyout.append(el('small',item.message,'pool-msg'));
  }

  iconWrap.append(iconBtnEl,flyout,buildPopover(item,win,stale));
  node.append(iconWrap);
  box.append(node);
 }
 updateQueueSummary();
}

function updateQueueSummary(){
 const elSummary=$('queue-summary');
 if(!elSummary||!state)return;
 const callable=Object.values(state.pools||{}).filter(isCallableAgent).length;
 const plans=state.list?.length||0;
 const tasksCount=(state.list||[]).reduce((sum,x)=>sum+(x.preview?.items?.length||0),0);
 const flows=state.workflows?.length||0;
 const parts=[callable+' 池'];
 if(plans)parts.push(plans+' 计划 · '+tasksCount+' 任务');
 if(flows)parts.push('⇄ '+flows);
 elSummary.textContent=parts.join(' · ');
}

function closeOpenPopover(){
 clearPopoverLeaveTimer();
 if(!openPopoverPool)return;
 openPopoverPool=null;
 for(const card of document.querySelectorAll('#resources .pool.popover-open')){
  card.classList.remove('popover-open');
  const btnEl=card.querySelector('.agent-icon-btn');
  btnEl?.setAttribute('aria-expanded','false');
  if(document.activeElement&&card.contains(document.activeElement))document.activeElement.blur();
 }
}
document.addEventListener('click',e=>{
 if(openPopoverPool&&!e.target.closest?.('.agent-icon-wrap'))closeOpenPopover();
});
document.addEventListener('keydown',e=>{
 if(e.key==='Escape'&&openPopoverPool)closeOpenPopover();
});

function globalRemaining(){
 const {calls,tokens}=state.budget.global.remaining;
 const show=(n,unit)=>n===null?'∞'+unit:n===undefined?'?'+unit:num(n)+' '+unit;
 return calls===null&&tokens===null?'∞':show(calls,'×')+' · '+show(tokens,' tok');
}
function budget(){
 const {spent,held,limits,remaining,until,pending,global}=state.budget;
 const overrun=[...state.budget.overrun,...Object.values(state.budget.pools).flatMap(p=>p.overrun)];
 const gateUnlimited=global.limits.calls==null&&global.limits.tokens==null;
 $('window').textContent=gateUnlimited
  ?'全局执行闸门未设限（∞） · 5h 汇总仅展示（已用 '+num(spent.calls)+' 次 / '+num(spent.tokens)+' tok）'
  :'全局执行闸门 · '+globalRemaining()+(until?' · 5h 窗口 ↻ '+when(until)+'（仅展示）':'');
 $('counters').replaceChildren();
 for(const [k,label,fmt] of [['calls','×',num],['tokens','tok',num],['apiCents','¥',money]]){
  if(k==='apiCents'?!limits.apiCents:global.limits[k]==null)continue;
  const gLim=k==='apiCents'?limits[k]:global.limits[k];
  const gRem=k==='apiCents'?remaining[k]:global.remaining[k];
  const maxVal=Math.max(1,gLim);
  const pct=Math.max(0,Math.min(100,Math.round((gRem/maxVal)*100)));
  const tile=el('div',undefined,'counter-tile');
  tile.append(
   row(el('span',label+(k==='apiCents'?'（5h 仅展示）':'（全局闸门）')),el('b',fmt(gRem)+'/'+fmt(gLim))),
   svgMeter(pct),
   el('small','5h −'+fmt(spent[k])+' · ◴'+fmt(held[k]))
  );
  $('counters').append(tile);
 }
 $('pending').replaceChildren();
 if(overrun.length)$('pending').append(el('p','超出上限','message'));
 if(!pending.length)$('pending').append(el('small','0'));
 for(const r of pending){
  const x=state.list.find(x=>x.job?.roundState==='reconciliation_required'&&x.job.reconcile.some(a=>a.callId===r.id));
  const line=el('div',undefined,'pending-call');
  line.append(el('small',nameOf(r.pool)+' · '+states[r.state]+' · 预留 '+num(r.tokens)+' tok · '+money(r.apiCents)+' · '+r.id.slice(0,8)));
  if(x)line.append(btn('核对并结清',()=>openReconcile(x,x.job.reconcile.find(a=>a.callId===r.id)),'xs'));
  else if(r.state==='unknown')line.append(btn('核对并结清',()=>openOrphanReconcile(r),'xs reconcile-ledger-call'));
  $('pending').append(line);
 }
 $('account').querySelector('summary').textContent='◴ '+pending.length;
 $('account').querySelector('summary').title='预留和待核对记录 '+pending.length+' 条';
 if(overrun.length||pending.some(p=>p.state==='unknown'))$('account').open=true;
 const hasBudgetBar=$('counters').children.length>0||overrun.length>0||pending.length>0;
 if($('budget-bar'))$('budget-bar').hidden=!hasBudgetBar;
}

/* API Pool Cap Dialog */
let capDialogPool=null;
function renderPoolCapEstimate(tokensVal){
 const estBox=$('pool-cap-estimate'),modelsBox=$('pool-cap-models');
 estBox.replaceChildren();modelsBox.replaceChildren();
 const valid=Number.isSafeInteger(tokensVal)&&tokensVal>=1000&&tokensVal<=1e9;
 $('pool-cap-save').disabled=!valid;
 $('pool-cap-input').setAttribute('aria-invalid',String(!valid));
 $('pool-cap-status').className='';
 $('pool-cap-status').textContent=valid?'':'请输入整数 Token，千位分组用 1,000，小数用 1.5M。';
 const est=valid?estimateCostRange(capDialogPool,tokensVal):null;
 if(!valid){
  estBox.append(el('small','请输入 1,000 – 1,000,000,000（支持 8000k、8M 等写法）'));
  return;
 }
 if(!est){
  estBox.append(el('strong','—','estimate-big'));
  return;
 }
 estBox.append(
  el('small',num(tokensVal)+' tok ('+compactNum(tokensVal)+') · 按官方 API 定价换算 · 预估值，不代表真实金额'),
  el('div',formatCostBadge(est),'estimate-big')
 );
 const used=state?.pools?.[capDialogPool]?.localLedger?.used??0;
 const usedEst=used>0?estimateCostRange(capDialogPool,used):null;
 const rem=Math.max(0,tokensVal-used);
 const remEst=rem>0?estimateCostRange(capDialogPool,rem):null;
 const usedText='已用 '+num(used)+' tok ≈ '+(usedEst?formatCostRangeShort(usedEst):'¥0.00')+
  ' · 剩余 '+num(rem)+' tok ≈ '+(remEst?formatCostRangeShort(remEst):'¥0.00');
 estBox.append(el('small',usedText,'estimate-used'));
 const header=el('div',undefined,'pricing-row');
 header.append(el('span','模型'),el('span','官方 $/1M'),el('span','池量换算'));
 modelsBox.append(header);
 for(const m of est.models){
  const r=el('div',undefined,'pricing-row');
  r.append(el('code',m.familyId),el('span','$'+m.input+'/$'+m.output),el('span','≈ '+usd(m.estUsd)+' / '+cny(m.estCny)));
  modelsBox.append(r);
 }
}
function syncPresetActive(tokensVal){
 for(const b of $('pool-cap-presets').querySelectorAll('button')){
  b.classList.toggle('active',Number(b.dataset.tokens)===tokensVal);
 }
}
function openPoolCapDialog(poolId){
 if(savingCap)return note('请等待上一次预算保存完成。');
 capDialogPool=poolId;
 const item=state?.pools?.[poolId];
 const currentCap=state?.poolCapOverrides?.[poolId]??item?.localLedger?.cap??80000;
 $('pool-cap-agent').textContent=nameOf(poolId);
 $('pool-cap-input').value=String(currentCap);
 $('pool-cap-status').textContent='';
 $('pool-cap-status').className='';
 $('pool-cap-presets').replaceChildren(...CAP_PRESETS.map(v=>{
  const b=el('button',compactNum(v),'preset-btn xs');
  b.type='button';b.dataset.tokens=String(v);
  b.onclick=()=>{
   $('pool-cap-input').value=String(v);
   syncPresetActive(v);
   renderPoolCapEstimate(v);
  };
  return b;
 }));
 syncPresetActive(currentCap);
 renderPoolCapEstimate(currentCap);
 $('pool-cap-dialog').showModal();
}
$('pool-cap-input').oninput=()=>{
 const val=parseTokenInput($('pool-cap-input').value);
 syncPresetActive(val);
 renderPoolCapEstimate(val);
};
$('pool-cap-close').onclick=()=>$('pool-cap-dialog').close();
let savingCap=false;
async function saveCap(reset){
 if(!capDialogPool||savingCap)return;
 const tokens=reset?null:parseTokenInput($('pool-cap-input').value);
 if(!reset&&!tokens)return;
 const pool=capDialogPool;
 const controls=[...$('pool-cap-dialog').querySelectorAll('button,input')].filter(n=>n.id!=='pool-cap-close');
 savingCap=true;
 for(const n of controls)n.disabled=true;
 $('pool-cap-status').className='';
 $('pool-cap-status').textContent='正在保存…';
 try{
  const res=await api('set_pool_cap',{pool,tokens});
  await refresh();
  const nextCap=reset?(state?.pools?.[pool]?.localLedger?.cap??res.effectiveTokens??80000):res.tokens;
  $('pool-cap-input').value=String(nextCap);
  syncPresetActive(nextCap);
  renderPoolCapEstimate(nextCap);
  $('pool-cap-status').className='good';
  $('pool-cap-status').textContent=(reset?'已恢复默认值 · ':'即时生效 · ')+num(nextCap)+' tok';
 }finally{
  savingCap=false;
  for(const n of controls)n.disabled=false;
  $('pool-cap-save').disabled=!parseTokenInput($('pool-cap-input').value);
 }
}
handle($('pool-cap-save'),()=>saveCap(false),()=>!parseTokenInput($('pool-cap-input').value));
handle($('pool-cap-reset'),()=>saveCap(true));

/* Draft editor */
let draftRevision=0,previewStale=false,briefDirty=false,previewRequest=0,splitRequest=0,submitting=false;
function validateDraft(){
 const rows=tasks(),brief=$('brief'),length=brief.value.length;
 const long=length>INPUT_LIMITS.maxBriefChars;
 brief.setAttribute('aria-invalid',String(long));
 $('brief-count').textContent=length+' / '+INPUT_LIMITS.maxBriefChars;
 const badDeps=rows.map((t,i)=>new Set(t.after).size!==t.after.length||
  t.after.some(n=>!Number.isInteger(n)||n<1||n>rows.length||n===i+1));
 const cycle=(i,path=new Set())=>{
  if(path.has(i))return true;
  const trail=new Set(path).add(i);
  return rows[i].after.some(n=>cycle(n-1,trail));
 };
 const badText=rows.findIndex(t=>!t.text.trim()||t.text.length>INPUT_LIMITS.maxTaskChars);
 const cyclic=rows.length<=INPUT_LIMITS.maxTasks&&!badDeps.includes(true)?rows.map((_,i)=>cycle(i)):[];
 const issue=long?'需求过长，请缩短后拆分。':briefDirty?'请先选择保留或重新拆分。':
  rows.length>INPUT_LIMITS.maxTasks?'任务过多，请精简需求。':
  !rows.length?'输入需求后先点「拆分任务」，或载入示例。':
  badText>=0?'请检查任务 '+(badText+1)+' 的内容和字数。':
  badDeps.includes(true)?'任务 '+(badDeps.indexOf(true)+1)+' 的前置编号必须存在，不能重复或指向自己。':
  cyclic.includes(true)?'前置任务存在循环依赖，请删除相互依赖的编号。':'';
 const invalid=Boolean(issue);
 $('draft-status').textContent=issue||'先模拟预览，或加入队列后选择模型。加入队列不会启动执行。';
 $('draft-status').className=invalid&&rows.length?'hint':'hint good';
 const names=targetNames(rows.map(r=>r.format),state?.formatBundles??{});
 [...$('draft').children].forEach((card,i)=>{
  const row=rows[i],n=row.text.length;
  card.querySelector('.fields input').setAttribute('aria-invalid',String(badDeps[i]||cyclic[i]===true));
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
   },'xs')));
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
 const drawer=$('new-plan-drawer');
 if(drawer)drawer.open=true;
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
function planSource(x){
 if(x.source==='harness')return '主脑计划';
 if(x.source==='recovered')return '恢复计划';
 return state.runMode==='replay_benchmark'?'演示计划':'本机计划';
}
function ttlText(expiresAt){
 return '剩余 '+Math.max(1,Math.ceil((expiresAt-Date.now())/60000))+' 分钟';
}
function refreshTtlBadges(){
 for(const badge of document.querySelectorAll('.ttl-badge[data-expires-at]')){
  const exp=Number(badge.dataset.expiresAt);
  if(Number.isFinite(exp))badge.textContent=ttlText(exp);
 }
}
function approval(x){
 const action=reviewAction(x);
 if(!connected||!action)return note('请等待连接恢复并刷新计划。');
 const decision=x.job?.decision||x.preview.decision;
 const grant=action==='decide'||x.preview.execution.next==='ask_user_confirmation'?decision?.grant:null;
 selected={action,id:x.preview.planId,nonce:x.nonce,consent:true,wasAutoContinue:Boolean(x.job?.autoContinue),...(grant?{consentOptions:grant}:{})};
 const autoBox=$('review-auto-continue');
 if(autoBox)autoBox.checked=action==='decide'?Boolean(x.job?.autoContinue):false;
 $('send').disabled=false;
 $('review-status').textContent='';
 const {preview:p,tasks}=x;
 $('scope').replaceChildren(el('b',planSource(x)+' · '+p.planId));
 if(action==='decide'){
  $('scope').append(el('p','本次申请 · 任务 '+grant.task+' · '+nameOf(grant.pool)+' · 仅第 '+grant.attempt+' 次尝试。实际模型以执行回执为准。','message'));
 }else $('scope').append(el('p',approvalSummary(p),'message'));
 if(decision)$('scope').append(el('p',(x.job?'追加授权 · ':'')+decision.prompt,'message'));
 for(const t of p.items){
  if(action==='decide'&&t.task!==grant.task)continue;
  const ov=x.overrides?.[t.task];
  const userTag=ov?'（用户自选'+(ov.effort?' · '+ov.effort:'')+'）':'';
  const effTag=t.routing?.effort?' ('+t.routing.effort+')':'';
  const prefix=action==='decide'?'原计划 · ':'';
  $('scope').append(el('p',prefix+t.task+'. '+tasks[t.task-1].text+' → '+(p.manifest?.[t.task-1]||[p.targets[t.task-1]]).join('、')+' · '+t.assigned+(t.routing?.model?' / '+t.routing.model+effTag:'')+userTag));
 }
 const remNote=!x.job&&Number.isFinite(x.expiresAt)?' · 计划'+ttlText(x.expiresAt):'';
 $('scope').append(el('p','每轮最多 '+p.limits.maxCalls+' 次 · 每项 '+p.limits.timeoutSeconds+'s · API '+money(p.limits.apiCents)+' · 最多 '+(p.limits.maxRounds??3)+' 轮（默认每轮手动开始，勾选下方可自动续轮）'+remNote));
 $('scope').append(el('small','计划上限 '+num(p.limits.stopAfterTokens)+' tok · 全局剩余 '+globalRemaining()));
 $('review').showModal();
}

function poolSummaryShort(item){
 if(item.localLedger)return item.localLedger.pct==null?'?':item.localLedger.pct+'%';
 const w5=item.vendorQuota?.windows?.find(w=>w.minutes===300)?.remaining;
 return w5==null?'?':'5h '+w5+'%';
}
function buildModelOverrideControl(planItem,taskRow){
 const {preview:p,nonce}=planItem;
 const rec=planItem.recommended?.[taskRow.task];
 const curOverride=planItem.overrides?.[taskRow.task]||null;
 const wrap=el('div',undefined,'model-override-row');
 const sel=el('select',undefined,'model-override-select');
 sel.id='override-'+p.planId+'-'+taskRow.task;
 sel.setAttribute('aria-label','任务 '+taskRow.task+' 模型选择');
 const recText=rec?.poolName?(rec.poolName+(rec.modelId?' / '+rec.modelId:'')):(taskRow.assigned+(taskRow.routing?.model?' / '+taskRow.routing.model:''));
 sel.append(new Option('★ '+recText,'__auto__',!curOverride,!curOverride));

 const poolsList=Object.values(state?.pools||{}).filter(pl=>isCallableAgent(pl)&&pl.models?.length).sort(poolSortKey);
 for(const pl of poolsList){
  const og=document.createElement('optgroup');
  og.label=pl.name+' · '+poolSummaryShort(pl);
  for(const modelId of pl.models){
   const val=pl.id+'::'+modelId;
   const isSelected=Boolean(curOverride&&curOverride.poolId===pl.id&&curOverride.modelId===modelId);
   og.append(new Option(modelId,val,isSelected,isSelected));
  }
  sel.append(og);
  const standby=Array.isArray(pl.standbyModels)?pl.standbyModels:[];
  if(standby.length){
   const ogLegacy=document.createElement('optgroup');
   ogLegacy.label=pl.name+' · 备用（legacy）';
   ogLegacy.dataset.pool=pl.id;
   for(const modelId of standby){
    const val=pl.id+'::'+modelId;
    const isSelected=Boolean(curOverride&&curOverride.poolId===pl.id&&curOverride.modelId===modelId);
    ogLegacy.append(new Option(modelId+'（备用）',val,isSelected,isSelected));
   }
   sel.append(ogLegacy);
  }
 }
 if(curOverride&&!sel.value.includes('::')){
  const val=curOverride.poolId+'::'+curOverride.modelId;
  sel.append(new Option(nameOf(curOverride.poolId)+' / '+curOverride.modelId,val,true,true));
 }
 sel.onchange=async()=>{
  sel.disabled=true;note('');
  try{
   const v=sel.value;
   const override=v==='__auto__'?null:(()=>{const idx=v.indexOf('::');return {poolId:v.slice(0,idx),modelId:v.slice(idx+2)}})();
   await api('override_task_model',{id:p.planId,nonce,task:taskRow.task,override});
   await refresh();
  }catch(e){
   sel.value=curOverride?curOverride.poolId+'::'+curOverride.modelId:'__auto__';
   note('模型选择未确认，请核对刷新结果。'+e.message);
   await refresh().catch(lost);
  }finally{sel.disabled=false}
 };
 wrap.append(sel);
 const effPool=curOverride?.poolId??taskRow.final?.assignedPool??null;
 const effModel=curOverride?.modelId??taskRow.routing?.model??null;
 const efforts=(effPool&&effModel&&Array.isArray(state?.pools?.[effPool]?.modelEfforts?.[effModel]))?state.pools[effPool].modelEfforts[effModel]:null;
 if(efforts&&efforts.length>1){
  const effSel=el('select',undefined,'effort-override-select');
  effSel.setAttribute('aria-label','任务 '+taskRow.task+' 思维深度');
  const autoEff=curOverride?.effort?'':(taskRow.routing?.effort?'（'+taskRow.routing.effort+'）':'');
  effSel.append(new Option('自动'+autoEff,'',!curOverride?.effort,!curOverride?.effort));
  for(const e of efforts){
   const isSel=curOverride?.effort===e;
   effSel.append(new Option(e,e,isSel,isSel));
  }
  effSel.onchange=async()=>{
   effSel.disabled=true;note('');
   try{
    const nextEff=effSel.value;
    const override=nextEff?{poolId:effPool,modelId:effModel,effort:nextEff}:(curOverride?{poolId:curOverride.poolId,modelId:curOverride.modelId}:null);
    await api('override_task_model',{id:p.planId,nonce,task:taskRow.task,override});
    await refresh();
   }catch(e){
    effSel.value=curOverride?.effort||'';
    note('思维深度未确认，请核对刷新结果。'+e.message);
    await refresh().catch(lost);
   }finally{effSel.disabled=false}
  };
  wrap.append(effSel);
 }
 if(curOverride){
  wrap.append(iconBtn('reset','恢复推荐',async()=>{
   await api('override_task_model',{id:p.planId,nonce,task:taskRow.task,override:null});
   await refresh();
  },'icon-btn sm'));
 }
 return wrap;
}

let recentSplit=null,recentUnsplit=null,animClearTimer=null,connectorRaf=0;
const planViewMode=new Map();
const focusedBranch=new Map();
let pendingFocus=null,zoomAnim=null,zoomAnimTimer=null,lastWheelSwitchAt=0;

function treeMaxDepth(node){
 if(Array.isArray(node.children)&&node.children.length){
  return 1+Math.max(...node.children.map(treeMaxDepth));
 }
 return 1;
}
function planHasSplit(tree){
 return Array.isArray(tree)&&tree.some(n=>Array.isArray(n.children)&&n.children.length>0);
}
function findPathToNode(root,targetId,acc=[]){
 const path=[...acc,root];
 if(root.id===targetId)return path;
 if(Array.isArray(root.children)){
  for(const ch of root.children){
   const found=findPathToNode(ch,targetId,path);
   if(found)return found;
  }
 }
 return null;
}
function findDeepestSplitParent(node,depth=1){
 if(!Array.isArray(node.children)||!node.children.length)return null;
 let best={node,depth};
 for(const ch of node.children){
  const sub=findDeepestSplitParent(ch,depth+1);
  if(sub&&sub.depth>=best.depth)best=sub;
 }
 return best;
}
function findRootOfNode(tree,targetId){
 for(const root of tree){
  if(findPathToNode(root,targetId))return root;
 }
 return null;
}
function shortText(s,max=26){
 const t=String(s||'').trim();
 return t.length>max?t.slice(0,max)+'…':t;
}
function setPlanZoom(planId,nextMode){
 const cur=planViewMode.get(planId)||'detail';
 if(cur===nextMode)return;
 planViewMode.set(planId,nextMode);
 if(zoomAnimTimer){clearTimeout(zoomAnimTimer);zoomAnimTimer=null;}
 zoomAnim={planId,dir:nextMode==='overview'?'out':'in'};
 zoomAnimTimer=setTimeout(()=>{
  zoomAnimTimer=null;zoomAnim=null;
  for(const n of document.querySelectorAll('#queue .zoom-out-enter,#queue .zoom-in-enter')){
   n.classList.remove('zoom-out-enter','zoom-in-enter');
  }
 },340);
 if(state)queue();
}
function focusAndEnterDetail(planId,rootId,nodeId){
 if(rootId&&nodeId)focusedBranch.set(planId+':'+rootId,nodeId);
 if((planViewMode.get(planId)||'detail')==='overview')setPlanZoom(planId,'detail');
 else if(state)queue();
}
async function doUnsplitNode(x,nodeId){
 const {preview:p,nonce}=x;
 const res=await api('unsplit_task',{id:p.planId,nonce,nodeId});
 markTransition('unsplit',p.planId,res.restoredNodeId);
 pendingFocus={planId:p.planId,nodeId:res.restoredNodeId,isUnsplit:true};
 await refresh();
}
function markTransition(type,planId,nodeId){
 if(animClearTimer){clearTimeout(animClearTimer);animClearTimer=null;}
 recentSplit=type==='split'?{planId,nodeId}:null;
 recentUnsplit=type==='unsplit'?{planId,nodeId}:null;
 animClearTimer=setTimeout(()=>{
  animClearTimer=null;
  recentSplit=null;recentUnsplit=null;
  for(const n of document.querySelectorAll('#queue .is-splitting,#queue .is-unsplitting')){
   n.classList.remove('is-splitting','is-unsplitting');
  }
 },520);
}
function clampVal(v,lo,hi){return Math.max(lo,Math.min(hi,v))}
function directChild(elNode,cls){
 for(const c of elNode.children)if(c.classList?.contains(cls))return c;
 return null;
}
function layoutBranchConnectors(){
 const branches=document.querySelectorAll('#queue .task-branch');
 for(const branch of branches){
  const parentEl=directChild(branch,'branch-parent');
  const junctionEl=directChild(branch,'branch-junction');
  const childrenEl=directChild(branch,'branch-children');
  const svg=junctionEl?directChild(junctionEl,'branch-connector'):null;
  if(!parentEl||!childrenEl||!svg)continue;
  if(getComputedStyle(svg).display==='none'){svg.replaceChildren();continue;}
  const svgRect=svg.getBoundingClientRect();
  const w=Math.max(28,Math.round(svgRect.width));
  const h=Math.max(40,Math.round(svgRect.height));
  svg.setAttribute('viewBox','0 0 '+w+' '+h);
  svg.setAttribute('width',String(w));
  svg.setAttribute('height',String(h));
  const pRect=parentEl.getBoundingClientRect();
  const y0=clampVal((pRect.top+pRect.height/2)-svgRect.top,8,h-8);
  const jx=w>=56?19:Math.min(15,Math.round(w*0.32));
  const frag=document.createDocumentFragment();
  frag.append(svgEl('path',{d:'M 0,'+y0.toFixed(1)+' L '+jx+','+y0.toFixed(1),class:'branch-path branch-stem'}));
  for(const ch of childrenEl.children){
   if(!ch.classList?.contains('branch-child'))continue;
   const innerBranch=directChild(ch,'task-branch');
   const anchor=innerBranch?(directChild(innerBranch,'branch-parent')||ch):(directChild(ch,'task')||ch);
   const cRect=anchor.getBoundingClientRect();
   const yi=clampVal((cRect.top+cRect.height/2)-svgRect.top,8,h-8);
   const c1x=jx+(w-jx)*0.55;
   const c2x=jx+(w-jx)*0.45;
   frag.append(
    svgEl('path',{
     d:'M '+jx+','+y0.toFixed(1)+' C '+c1x.toFixed(1)+','+y0.toFixed(1)+' '+c2x.toFixed(1)+','+yi.toFixed(1)+' '+(w-3).toFixed(1)+','+yi.toFixed(1),
     class:'branch-path'
    }),
    svgEl('circle',{cx:(w-3).toFixed(1),cy:yi.toFixed(1),r:'2.5',class:'branch-dot'})
   );
  }
  svg.replaceChildren(frag);
 }
}
function scheduleConnectorLayout(){
 if(connectorRaf)cancelAnimationFrame(connectorRaf);
 connectorRaf=requestAnimationFrame(()=>{
  connectorRaf=0;
  layoutBranchConnectors();
 });
}
if(typeof ResizeObserver==='function'){
 new ResizeObserver(()=>scheduleConnectorLayout()).observe($('queue'));
}
window.addEventListener('resize',scheduleConnectorLayout);

function countSubtreeLeaves(node){
 if(Array.isArray(node.children)&&node.children.length){
  return node.children.reduce((sum,ch)=>sum+countSubtreeLeaves(ch),0);
 }
 return 1;
}
function sumSubtreeTokens(node,itemByTask){
 if(Array.isArray(node.children)&&node.children.length){
  return node.children.reduce((sum,ch)=>sum+sumSubtreeTokens(ch,itemByTask),0);
 }
 const t=itemByTask.get(node.leafIndex);
 return t?.estimateBand?.expected??t?.tokens??0;
}

function estimateLabel(t,limits){
 const expected=t.estimateBand?.expected??t.tokens;
 if(!Number.isFinite(expected))return el('span','用量待估','token-pill');
 const cap=limits?.stopAfterTokens;
 const ratio=cap>0?expected*100/cap:null;
 const share=ratio===null?'':(ratio>0&&ratio<0.1?'<0.1':String(Number(ratio.toFixed(1))))+'%';
 const label=el('span','预计 '+num(expected)+' Token'+(share?' · 占本轮上限 '+share:''),'token-pill');
 const band=t.estimateBand;
 label.title=[band?.startupTokens!=null?'启动 '+num(band.startupTokens)+' · 依赖 '+num(band.dependencyTokens)+' · 输出 '+num(band.outputTokens):'',
  cap>0?'本轮上限 '+num(cap):'',t.reservedTokens!=null?'计划预留 '+num(t.reservedTokens):'','实耗以回执为准'].filter(Boolean).join(' · ');
 return label;
}
function renderLeafTaskCard(x,t,nodeId,canSplit,expandable){
 const {preview:p,job:j,nonce}=x;
 const info=x.tasks[t.task-1],d=el('div',undefined,'task');
 d.dataset.nodeId=nodeId;
 d.dataset.task=String(t.task);
 if(recentUnsplit?.planId===p.planId&&recentUnsplit?.nodeId===nodeId)d.classList.add('is-unsplitting');
 const rec=x.recommended?.[t.task];
 const curOverride=x.overrides?.[t.task]||null;
 const head=el('div',undefined,'task-head');
 const mainInfo=el('div',undefined,'task-main');
 mainInfo.append(
  el('p',t.task+'. '+info.text),
  el('small',t.role+' · '+t.level+' · '+(p.manifest?.[t.task-1]||[p.targets[t.task-1]]).join('/')+(t.after.length?' · ↳'+t.after.join(','):'')+(info.privacy==='local_only'?' · 🔒':''),'task-meta')
 );
 if(!j&&t.final?.reasonCode)mainInfo.append(el('small',taskExplanation(t),'message'));
 head.append(mainInfo);
 if(!j&&canSplit){
  const splitBtn=iconBtn('plus','展开主脑预置的 '+(expandable||'')+' 个细分支：'+t.task,async()=>{
   const res=await api('split_task',{id:p.planId,nonce,task:t.task});
   markTransition('split',p.planId,res.splitNodeId);
   pendingFocus={planId:p.planId,nodeId:res.splitNodeId,isUnsplit:false};
   await refresh();
  },'task-split-btn');
  splitBtn.append(el('span',expandable+' 个分支'));
  head.append(splitBtn);
 }
 d.append(head);

 const ts=j?.taskStates?.[t.task];
 if(ts){
  const label=ts.status==='done'?'已完成':ts.status==='running'?'执行中':ts.status==='failed'?'需人工处理':
   deferText[ts.reasonCode]||'等待执行';
  const badge=el('span',label,'round-badge '+ts.status);
  badge.title=[ts.pool&&nameOf(ts.pool),ts.model,ts.effort,ts.attempt?'第 '+ts.attempt+' 次尝试':'尚未派单'].filter(Boolean).join(' · ');
  mainInfo.append(badge);
  if(ts.status==='deferred'){
   const detail=ts.frozenByTask?'因任务 '+ts.frozenByTask+' 待核对冻结同预算组':
    ts.lastError?'上次 '+(deferErrorLabels[ts.lastError.errorCategory||ts.lastError.state]||ts.lastError.state)+(ts.lastError.model?'（'+ts.lastError.model+'）':''):
    ts.rejections?.length?(rejectReasonText[ts.rejections[0].reason]||ts.rejections[0].reason):'';
   if(detail)mainInfo.append(el('small',detail,'defer-detail'));
  }
 }
 const routeBar=el('div',undefined,'task-route-bar');
 const routeInfo=el('div',undefined,'task-route-info');
 if(rec){
  const recBadge=el('span','★ '+rec.poolName+(rec.modelId?' / '+rec.modelId+(rec.effort?' ('+rec.effort+')':''):''),'model-rec-badge');
  recBadge.title='算法推荐';
  routeInfo.append(recBadge);
 }
 if(curOverride){
  routeInfo.append(el('span','用户自选'+(curOverride.effort?' · '+curOverride.effort:''),'pill user-picked'));
 }
 routeInfo.append(estimateLabel(t,p.limits));
 routeBar.append(routeInfo);
 if(info.privacy!=='local_only'&&(!j||ts?.status==='deferred'||ts?.status==='pending'&&j.roundState==='round_done')){
  routeBar.append(buildModelOverrideControl(x,t));
 }
 d.append(routeBar);

 for(const noteTxt of t.routing.notes||[])d.append(el('small',noteTxt));
 for(const change of (j?.decisions||[]).flatMap(e=>Array.isArray(e.changes)?e.changes:[]).filter(c=>c&&c.task===t.task))
  d.append(el('div','路由变更 · '+nameOf(change.from)+' → '+nameOf(change.to)));
 for(const r of j?.receipts.filter(r=>r.task===t.task)||[]){
  d.append(el('div','执行回执 · '+(r.model||'模型未报告')+' · '+(r.usage?num(r.usage.total)+' tok':states[r.usageStatus]||'用量待核对')+(r.durationMs==null?'':' · '+r.durationMs+'ms')));
 }
 return d;
}

function renderCollapsedSubbranch(x,node,itemByTask,rootId){
 const {preview:p,job:j}=x;
 const box=el('div',undefined,'task collapsed-subbranch');
 box.dataset.nodeId=node.id;
 const main=el('div',undefined,'task-main');
 main.append(
  el('p',node.parent?.text||''),
  el('small',[node.parent?.role,node.parent?.level,node.parent?.format].filter(Boolean).join(' · ')+(node.parent?.privacy==='local_only'?' · 🔒':''),'task-meta')
 );
 const leafCount=countSubtreeLeaves(node);
 const subtreeTok=sumSubtreeTokens(node,itemByTask);
 const foot=el('div',undefined,'branch-parent-foot');
 foot.append(el('span','已拆分 '+leafCount+' 项','pill branch-split-pill'));
 if(subtreeTok>0)foot.append(el('span','预计 '+num(subtreeTok)+' Token','token-pill'));
 const enterBtn=btn('进入此层 →',()=>focusAndEnterDetail(p.planId,rootId,node.id),'xs quiet');
 const unBtn=iconBtn('minus','收回此分支拆分',()=>doUnsplitNode(x,node.id),'ancestor-unsplit-btn');
 unBtn.disabled=Boolean(j);
 foot.append(unBtn,enterBtn);
 box.append(main,foot);
 return box;
}

function renderTreeNode(x,node,itemByTask,canSplit,opts={}){
 const {preview:p,job:j}=x;
 const {singleLevel=false,rootId=null}=opts;
 if(node.leafIndex!=null){
  const t=itemByTask.get(node.leafIndex);
  const leafCanSplit=typeof canSplit==='function'?canSplit(node):canSplit;
  return t?renderLeafTaskCard(x,t,node.id,leafCanSplit,node.expandable):el('div');
 }
 const branch=el('div',undefined,'task-branch');
 branch.dataset.nodeId=node.id;
 if(recentSplit?.planId===p.planId&&recentSplit?.nodeId===node.id)branch.classList.add('is-splitting');

 const parentBox=el('div',undefined,'branch-parent');
 const pMain=el('div',undefined,'task-main');
 pMain.append(
  el('p',node.parent?.text||''),
  el('small',[node.parent?.role,node.parent?.level,node.parent?.format].filter(Boolean).join(' · ')+(node.parent?.privacy==='local_only'?' · 🔒':''),'task-meta')
 );
 const leafCount=countSubtreeLeaves(node);
 const subtreeTok=sumSubtreeTokens(node,itemByTask);
 const pFoot=el('div',undefined,'branch-parent-foot');
 pFoot.append(el('span','已拆分 '+leafCount+' 项','pill branch-split-pill'));
 if(subtreeTok>0)pFoot.append(el('span','预计 '+num(subtreeTok)+' Token','token-pill'));
 parentBox.append(pMain,pFoot);

 const junctionBox=el('div',undefined,'branch-junction');
 const connectorSvg=svgEl('svg',{class:'branch-connector','aria-hidden':'true'});
 const nodeBtn=iconBtn('minus','收回拆分（返回上一级）',()=>doUnsplitNode(x,node.id),'branch-node-btn');
 nodeBtn.dataset.nodeId=node.id;
 nodeBtn.disabled=Boolean(j);
 junctionBox.append(connectorSvg,nodeBtn);

 const childrenBox=el('div',undefined,'branch-children');
 for(const child of node.children||[]){
  const wrap=el('div',undefined,'branch-child');
  if(singleLevel&&Array.isArray(child.children)&&child.children.length){
   wrap.append(renderCollapsedSubbranch(x,child,itemByTask,rootId));
  }else{
   wrap.append(renderTreeNode(x,child,itemByTask,canSplit,opts));
  }
  childrenBox.append(wrap);
 }

 branch.append(parentBox,junctionBox,childrenBox);
 return branch;
}

function renderFoldedBranch(x,rootNode,itemByTask,canSplit){
 const {preview:p,job:j}=x;
 const focusKey=p.planId+':'+rootNode.id;
 const storedId=focusedBranch.get(focusKey);
 let path=storedId?findPathToNode(rootNode,storedId):null;
 if(!path||!Array.isArray(path[path.length-1].children)||!path[path.length-1].children.length){
  const deepest=findDeepestSplitParent(rootNode);
  path=deepest?findPathToNode(rootNode,deepest.node.id):[rootNode];
 }
 const ancestors=path.slice(0,-1);
 const focusNode=path[path.length-1];

 const wrap=el('div',undefined,'folded-focus-wrap');
 wrap.dataset.rootId=rootNode.id;
 wrap.dataset.focusId=focusNode.id;

 const bar=el('div',undefined,'folded-ancestors');
 bar.append(el('span','▸ 已折叠上层','folded-tag'));
 ancestors.forEach((anc,idx)=>{
  const chip=el('div',undefined,'ancestor-chip');
  chip.dataset.nodeId=anc.id;
  const jumpBtn=el('button',undefined,'ancestor-jump-btn');
  jumpBtn.type='button';
  jumpBtn.title=anc.parent?.text||'';
  jumpBtn.append(el('span','L'+(idx+1),'ancestor-lvl'),document.createTextNode(shortText(anc.parent?.text,24)));
  jumpBtn.onclick=()=>{
   if(idx===0)setPlanZoom(p.planId,'overview');
   else focusAndEnterDetail(p.planId,rootNode.id,anc.id);
  };
  const unBtn=iconBtn('minus','收回「'+shortText(anc.parent?.text,16)+'」的全部拆分',()=>doUnsplitNode(x,anc.id),'ancestor-unsplit-btn');
  unBtn.disabled=Boolean(j);
  chip.append(jumpBtn,unBtn);
  bar.append(chip);
  if(idx<ancestors.length-1)bar.append(el('span','›','ancestor-sep'));
 });
 const hiddenCount=countSubtreeLeaves(rootNode)-countSubtreeLeaves(focusNode);
 if(hiddenCount>0)bar.append(el('span','+'+hiddenCount+' 项已折叠','pill folded-sibling-pill'));
 const hintBtn=btn('总览图 · 下滑缩小',()=>setPlanZoom(p.planId,'overview'),'overview-hint-btn');
 bar.append(hintBtn);

 const stage=el('div',undefined,'focused-branch-stage');
 stage.append(renderTreeNode(x,focusNode,itemByTask,canSplit,{singleLevel:true,rootId:rootNode.id}));
 wrap.append(bar,stage);
 return wrap;
}

function renderOverviewNode(x,node,itemByTask,depth,rootId,parentSplitId){
 const {preview:p,job:j}=x;
 if(node.leafIndex!=null){
  const t=itemByTask.get(node.leafIndex);
  if(!t)return el('div');
  const info=x.tasks[t.task-1];
  const rec=x.recommended?.[t.task];
  const ov=x.overrides?.[t.task]||null;
  const card=el('div',undefined,'ov-card ov-leaf'+(depth===1?' ov-root-leaf':''));
  card.dataset.nodeId=node.id;
  card.dataset.depth=String(depth);
  card.title=parentSplitId?'点击放大定位到上一级':'';
  const head=el('div',undefined,'ov-head');
  head.append(el('span','L'+depth,'ov-lvl'),el('small',t.task+'. '+t.role+' · '+t.level));
  card.append(head,el('div',info.text,'ov-title'));
  const foot=el('div',undefined,'ov-foot');
  if(ov){
   foot.append(el('span','★ '+nameOf(ov.poolId)+' / '+ov.modelId,'model-rec-badge'),el('span','自选','pill user-picked'));
  }else if(rec){
   foot.append(el('span','★ '+rec.poolName+(rec.modelId?' / '+rec.modelId:''),'model-rec-badge'));
  }
  foot.append(estimateLabel(t,p.limits));
  if(t.after.length)foot.append(el('span','↳'+t.after.join(',')));
  if(info.privacy==='local_only')foot.append(el('span','🔒'));
  card.append(foot);
  if(parentSplitId){
   card.onclick=()=>focusAndEnterDetail(p.planId,rootId,parentSplitId);
  }
  return card;
 }

 const branch=el('div',undefined,'task-branch ov-branch');
 branch.dataset.nodeId=node.id;
 branch.dataset.depth=String(depth);
 const parentBox=el('div',undefined,'branch-parent ov-card ov-parent');
 parentBox.title='点击放大聚焦此层';
 const pHead=el('div',undefined,'ov-head');
 pHead.append(el('span','L'+depth,'ov-lvl'),el('small',[node.parent?.role,node.parent?.level,node.parent?.format].filter(Boolean).join(' · ')));
 const leafCount=countSubtreeLeaves(node);
 const subtreeTok=sumSubtreeTokens(node,itemByTask);
 const pFoot=el('div',undefined,'ov-foot');
 pFoot.append(el('span','已拆分 '+leafCount+' 项','pill branch-split-pill'));
 if(subtreeTok>0)pFoot.append(el('span','预计 '+num(subtreeTok)+' Token','token-pill'));
 parentBox.append(pHead,el('div',node.parent?.text||'','ov-title'),pFoot);
 parentBox.onclick=()=>focusAndEnterDetail(p.planId,rootId,node.id);

 const junctionBox=el('div',undefined,'branch-junction');
 const connectorSvg=svgEl('svg',{class:'branch-connector','aria-hidden':'true'});
 const nodeBtn=iconBtn('minus','收回拆分（返回上一级）',()=>doUnsplitNode(x,node.id),'branch-node-btn');
 nodeBtn.dataset.nodeId=node.id;
 nodeBtn.disabled=Boolean(j);
 junctionBox.append(connectorSvg,nodeBtn);

 const childrenBox=el('div',undefined,'branch-children');
 for(const child of node.children||[]){
  const wrap=el('div',undefined,'branch-child');
  wrap.append(renderOverviewNode(x,child,itemByTask,depth+1,rootId,node.id));
  childrenBox.append(wrap);
 }
 branch.append(parentBox,junctionBox,childrenBox);
 return branch;
}

function renderOverviewPlan(x,tree,itemByTask){
 const {preview:p}=x;
 const maxDepth=Math.max(1,...tree.map(treeMaxDepth));
 const wrap=el('div',undefined,'plan-overview');
 wrap.dataset.view='overview';
 if(zoomAnim?.planId===p.planId&&zoomAnim.dir==='out')wrap.classList.add('zoom-out-enter');

 const bar=el('div',undefined,'overview-bar');
 bar.append(
  el('span','总览图 · '+maxDepth+' 层 · '+p.items.length+' 项可执行','pill overview-pill'),
  btn('上滑放大 · 返回折叠视图',()=>setPlanZoom(p.planId,'detail'),'xs quiet overview-back-btn')
 );
 const canvas=el('div',undefined,'overview-canvas');
 const stage=el('div',undefined,'overview-tree-stage');
 for(const root of tree){
  stage.append(renderOverviewNode(x,root,itemByTask,1,root.id,null));
 }
 canvas.append(stage);
 wrap.append(bar,canvas);
 return wrap;
}

function attachPlanWheelZoom(cardEl,planId){
 cardEl.addEventListener('wheel',e=>{
  if(document.querySelector('dialog[open]'))return;
  if(e.target.closest?.('select,textarea,input,.model-popover,.quota-flyout'))return;
  if(Math.abs(e.deltaY)<16)return;
  const now=Date.now();
  if(now-lastWheelSwitchAt<320)return;
  const curMode=planViewMode.get(planId)||'detail';
  const qb=document.querySelector('.queue-body');
  if(e.deltaY>0&&curMode==='detail'){
   const canScrollDown=qb&&qb.scrollHeight>qb.clientHeight+4&&qb.scrollTop+qb.clientHeight<qb.scrollHeight-4;
   if(!e.ctrlKey&&canScrollDown)return;
   e.preventDefault();
   lastWheelSwitchAt=now;
   setPlanZoom(planId,'overview');
  }else if(e.deltaY<0&&curMode==='overview'){
   const canScrollUp=qb&&qb.scrollTop>4;
   if(!e.ctrlKey&&canScrollUp)return;
   e.preventDefault();
   lastWheelSwitchAt=now;
   setPlanZoom(planId,'detail');
  }
 },{passive:false});
}

function queue(){
 const list=state.list.slice().reverse();
 $('queue').replaceChildren();
 if($('count'))$('count').textContent=list.length+(state.workflows?.length?' · ⇄'+state.workflows.length:'');
 if(!list.length&&!state.workflows?.length){
  const welcome=el('section',undefined,'welcome');
  const host=state.hostActivity;
  const message=host.activeConnections?'请在主脑中描述需求。任务到达后，这里会显示分支、模型建议和预计用量。':
   host.lastInitializedAt?'主脑连接已结束。重新连接或通过网关提交计划后，任务会自动显示。':
   '请在主脑中描述需求。收到计划后，你可以在这里核对分支、模型和预算。';
  const help=btn('查看接入方法',()=>{
   const details=document.querySelector('.help');
   details.open=true;
   details.querySelector('summary').focus();
  },'quiet');
  welcome.append(el('h2','等待主脑下发任务'),el('p',message),help);
  $('queue').append(welcome);
 }
 for(const x of list){
  const {preview:p,job:j,nonce}=x,params={id:p.planId,nonce};
  const itemByTask=new Map(p.items.map(t=>[t.task,t]));
  const tree=Array.isArray(x.taskTree)&&x.taskTree.length
   ?x.taskTree
   :p.items.map(t=>({id:'t'+t.task,leafIndex:t.task}));
  // Split only expands the sub-branches the host model pre-authored (node.expandable).
  // No preset children means no split button; the whole task stays with one model.
  const canSplit=node=>!j&&Number(node?.expandable)>0;
  const hasSplit=planHasSplit(tree);
  if(!hasSplit)planViewMode.delete(p.planId);
  if(pendingFocus?.planId===p.planId){
   const root=findRootOfNode(tree,pendingFocus.nodeId);
   if(root){
    if(pendingFocus.isUnsplit){
     if(treeMaxDepth(root)>=3){
      const path=findPathToNode(root,pendingFocus.nodeId);
      const target=path&&path.length>=2?path[path.length-2]:findDeepestSplitParent(root)?.node;
      if(target)focusedBranch.set(p.planId+':'+root.id,target.id);
     }else{
      focusedBranch.delete(p.planId+':'+root.id);
     }
    }else{
     focusedBranch.set(p.planId+':'+root.id,pendingFocus.nodeId);
    }
   }
   pendingFocus=null;
  }
  const viewMode=hasSplit?(planViewMode.get(p.planId)||'detail'):'detail';

  const title=j?states[j.state]||j.state:p.question?'待澄清':p.exhausted?'已耗尽':p.decision?'待决定':p.admission.nextTask?'待确认':'不可执行';
  const n=el('article',undefined,'plan');
  const metaLine=el('div',undefined,'plan-meta-line');
  const ttlBadge=!j&&Number.isFinite(x.expiresAt)?(()=>{const b=el('small',ttlText(x.expiresAt),'ttl-badge');b.dataset.expiresAt=String(x.expiresAt);return b})():null;
  metaLine.append(
   el('small',p.planId.slice(0,8)),
   el('small',p.items.length+' 项任务'),
   el('small','预计 '+num(p.items.reduce((a,t)=>a+(t.estimateBand?.expected??t.tokens),0))+' Token'),
   el('small','本轮上限 '+num(p.limits.stopAfterTokens)+' Token'),
   el('small','超时 '+p.limits.timeoutSeconds+'s'),
   ...(ttlBadge?[ttlBadge]:[]),
   ...(p.admission.reservedApiCents?[el('small',money(p.admission.reservedApiCents))]:[])
  );
  if(hasSplit){
   const toggleBtn=btn(viewMode==='overview'?'折叠视图':'总览图',()=>setPlanZoom(p.planId,viewMode==='overview'?'detail':'overview'),'plan-view-toggle');
   toggleBtn.title=viewMode==='overview'?'鼠标滚轮上滑放大回折叠视图':'鼠标滚轮下滑缩小查看总览图';
   metaLine.append(toggleBtn);
  }
  const headRight=el('div',undefined,'plan-head-right');
  headRight.append(el('span',title,'pill '+stateClass(j?.state??(p.admission.nextTask?'waiting':'blocked'))));
  if(reviewAction(x))headRight.append(btn(j?'核对追加授权':'核对计划',()=>approval(x),'xs review-plan'));
  if(!j)headRight.append(btn('续期',async()=>{await api('renew_plan',params);await refresh();note('已续期 15 分钟。',true)},'xs renew-plan'));
  if(j?.state!=='running')headRight.append(btn('调整上限',()=>openLimitsDialog(x),'xs edit-limits'));
  if(!j)headRight.append(btn('撤下计划',async()=>{
   if(!confirm('撤下这份尚未启动的计划？如需再次执行，请重新提交。'))return;
   await api('dismiss',params);await refresh();note('已撤下未启动的计划。',true);
  },'xs dismiss-plan'));
  else if(j.state!=='running'&&!j.reconcile?.length&&j.roundState!=='reconciliation_required')headRight.append(btn('移出队列',async()=>{
   if(!confirm('将这份计划移出队列？已生成文件会保留在输出目录，重启后不会再恢复。'))return;
   await api('dismiss',params);await refresh();note('已移出队列。',true);
  },'xs dismiss-plan'));
  if(x.canCancel===true)headRight.append(btn('停止后续派单',async()=>{await api('cancel',params);await refresh()},'xs'));
  n.append(row(el('b',planSource(x)+' · '+when(x.created)),headRight),metaLine);
  roundPanel(x,n);
  if(p.question)n.append(el('p',p.question,'message'));
  const activeDecision=j?.decision||(!j?p.decision:null);
  if(activeDecision?.prompt)n.append(el('p',activeDecision.prompt,'message'));
  else if(j?.lifecycleState==='paused_terminal'){
   n.append(el('p',resolveReason(j.pauseReasonCode??j.state).title,'message'));
  }
  const activeExhausted=j?j.exhausted:p.exhausted;
  if(activeExhausted)n.append(el('p',activeExhausted.message,'message'));
  for(const msg of (j?.notices?.length?j.notices:p.notices||[])){
   const s=el('small','! '+msg);s.title=msg;n.append(s);
  }
  if(viewMode==='overview'){
   n.append(renderOverviewPlan(x,tree,itemByTask));
  }else{
   const detailWrap=el('div',undefined,'plan-detail-tree');
   if(zoomAnim?.planId===p.planId&&zoomAnim.dir==='in')detailWrap.classList.add('zoom-in-enter');
   for(const node of tree){
    if(treeMaxDepth(node)>=3){
     detailWrap.append(renderFoldedBranch(x,node,itemByTask,canSplit));
    }else{
     detailWrap.append(renderTreeNode(x,node,itemByTask,canSplit));
    }
   }
   n.append(detailWrap);
  }
  if(hasSplit)attachPlanWheelZoom(n,p.planId);
  if(j)n.append(el('p','✓ '+j.writtenCount+'/'+p.items.length+' · '+num(j.confirmedTokens)+' tok'+(j.unaccountedCalls?' · ?'+j.unaccountedCalls:''),'hint'));
  $('queue').append(n);
 }
 updateQueueSummary();
 syncRunAction();
 scheduleConnectorLayout();
 setTimeout(()=>scheduleConnectorLayout(),380);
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
  box.append(row(el('b','⇄ '+phaseNames[x.phase]+' · R'+x.round),el('span',progressNames[x.state]||states[x.state]||x.state,'pill '+stateClass(x.state))),
   el('small',id+' · v'+x.version),el('p','◎ '+w.remaining.calls+' · '+num(w.remaining.tokens)+' tok'));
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
  if(x.last)box.append(el('p','上一批 · '+x.last.state+' · '+num(x.last.tokens)+' tok'));
  if(x.next==='wait_for_operator')box.append(btn('查看材料并核对',()=>inspectFlow(ref),'primary'));
  if(x.next!=='stop'&&x.supportedActions?.includes('terminate'))box.append(btn('停止协同',async()=>{await api('workflow_cancel',ref);await refresh()}));
 }
}
async function inspectFlow(ref){
 const {stage,docs,preview:p,ticket,view:v}=await api('workflow_inspect',ref);
 const dialog=$('flow-review'),box=$('flow-scope'),checks=[];
 box.replaceChildren(el('h2',stageNames[stage]),el('small',v.workflowId+' · '+phaseNames[v.phase]+' · v'+v.version+' · R'+v.round),
  el('p','◎ '+v.workflow.remaining.calls+'/'+v.workflow.limits.calls+' · '+num(v.workflow.remaining.tokens)+'/'+num(v.workflow.limits.tokens)+' tok'),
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
  box.append(el('p','每项 1 次 · '+p.timeoutSeconds+'s'));
  for(const a of p.assignments){
   box.append(el('b',a.slot+' · '+nameOf(a.pool)+' / '+a.model),
    el('p',num(a.expectedTokens)+' / '+num(a.reservedTokens)+' tok'));
   for(const msg of a.notices||[])box.append(el('p',msg));
  }
  for(const d of p.decisions)requireCheck('任务 '+d.branchId+' · '+nameOf(d.grant.pool)+' · '+num(d.grant.maxTokens)+' tok · '+d.prompt);
 }else{
  box.append(el('small',ticket.planHash+' · '+when(ticket.expires)));
  requireCheck(stage==='approve'?'已核对本版方案。':stage==='attest'?'已核实所列来源和测试结果。':'同意交回宿主工作区处理。');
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
  ['round_done','paused','budget_stop','confirmation_required','awaiting_confirmation','waiting'].includes(value)?'paused':'blocked';
}
function showRuntime(){
 const replay=state.runtimeMode?.kind==='replay_benchmark'||state.non_human_verified;
 const host=state.hostActivity;
 const status=host.activeConnections?'主脑已连接 · '+host.activeConnections:
  host.lastInitializedAt?'主脑连接已结束':'主脑未连接';
 if($('connection').textContent!==status)$('connection').textContent=status;
 $('connection').className='lamp '+(host.activeConnections?'ready':'idle');
 $('connection').title='本机工作台已连接 · '+status;
 $('open-demo').hidden=state.runMode!=='replay_benchmark';
 $('runtime').className='pill '+(replay?'replay':'ready');
 $('runtime').textContent=replay?'离线回放 · 合成数据':'本机工作台';
 for(const warning of document.querySelectorAll('.replay-warning'))warning.hidden=!replay;
 $('review-title').textContent=replay?'确认本次离线回放':'确认一次真实执行';
 $('review-caution').hidden=!!replay;
 $('send').textContent=replay?'确认并回放':'确认并开始';
 $('host-state').textContent='⇄ '+host.activeConnections;
 $('host-state').title='宿主连接 '+host.activeConnections+' · 已收计划 '+(host.hasReceivedPlan?'是':'否')+' · 最近初始化 '+(host.lastInitializedAt?new Date(host.lastInitializedAt).toLocaleString('zh-CN'):'尚无');
 $('data-root').textContent=state.dataDir;
}
async function refresh(){
 const seq=++requestId;
 const next=await api('state');
 if(seq!==requestId)return;
 if(!connected&&state)note('已恢复连接，请核对队列状态。',true);
 connected=true;state=next;
 showRuntime();checkReview();refreshTtlBadges();
 const changed=JSON.stringify(state);
 if(changed===last)return;
 last=changed;
 pools();budget();queue();renderFlows();$('folder').textContent=state.dir;
}
async function requestSplit(){
 if($('draft').children.length&&!confirm('将用新需求覆盖手调任务。确认重新拆分？'))return;
 const revision=draftRevision,seq=++splitRequest;
 const rows=await api('draft',{text:$('brief').value});
 if(revision!==draftRevision||seq!==splitRequest)return;
 editor(rows);note('已拆分',true);
}
async function runPlan(mock){
 if(state?.runMode!=='replay_benchmark'||submitting||!validateDraft())return;
 if(!$('draft').children.length)return requestSplit();
 const requestRevision=draftRevision,seq=++previewRequest;
 if(!mock)submitting=true;
 validateDraft();
 try{
  const p=await api(mock?'demo':'plan',{tasks:tasks()});
  if(!mock){
   if(requestRevision===draftRevision)$('new-plan-drawer').open=false;
   else note('已将修改前的版本加入队列。当前草稿的改动尚未提交。');
   await refresh();return;
  }
  if(requestRevision!==draftRevision||seq!==previewRequest)return;
  previewStale=false;$('trial').classList.remove('stale');
  $('trial').replaceChildren(el('p','模拟分工 · 仅预览','hint'),...p.items.map(t=>el('p',t.task+' · '+t.assigned+' · '+taskExplanation(t))));
 }catch(e){
  if(!mock||requestRevision===draftRevision&&seq===previewRequest)throw e;
 }finally{if(!mock)submitting=false;validateDraft()}
}
function openReplayEditor(){
 if(state?.runMode!=='replay_benchmark')return;
 if(!$('new-plan-drawer')){
  $('replay-editor').after($('replay-editor').content.cloneNode(true));
  const validateAfter=()=>!validateDraft();
  handle($('split'),requestSplit,()=>!$('brief').value.trim()||$('brief').value.length>INPUT_LIMITS.maxBriefChars);
  handle($('resplit'),requestSplit,()=>$('split').disabled);
  $('keep').onclick=()=>{briefDirty=false;editDraft()};
  $('brief').oninput=()=>{briefDirty=!!$('draft').children.length;editDraft()};
  $('draft').addEventListener('input',editDraft);
  $('draft').addEventListener('change',editDraft);
  handle($('plan'),()=>runPlan(false),validateAfter);handle($('demo'),()=>runPlan(true),validateAfter);
  validateDraft();
  handle($('sample'),()=>{
   if(($('draft').children.length||$('brief').value)&&!confirm('载入示例会替换当前草稿，是否继续？'))return;
   $('brief').value='制作一个可离线打开的 AA 分账网页，金额以整数分计算。';
   editor([{text:'用浏览器脚本实现 splitCents(total,n)，返回 n 个整数分，余数从第一人起分配。',role:state.roles[2],level:'简单',format:'js',after:[]},
   {text:'生成中文 AA 分账网页，加载 task1.js 并调用 splitCents。校验金额和人数，列出每人金额。',role:state.roles[0],level:'常规',format:'html',after:[1]}]);
  });
  $('new-plan-drawer').ontoggle=()=>{
   if(!$('new-plan-drawer').open)$('open-demo').focus({preventScroll:true});
  };
 }
 $('new-plan-drawer').open=true;
 $('brief').focus();
}
$('open-demo').onclick=openReplayEditor;
handle($('scan'),async()=>{
 $('scan').classList.add('spinning');
 try{
  await api('scan');
  await refresh();
  const pendingPlans=(state?.list||[]).filter(x=>!x.job);
  let failed=0;
  for(const x of pendingPlans){
   try{await api('replan',{id:x.preview.planId,nonce:x.nonce})}
   catch{failed++;if(!connected)break}
  }
  if(pendingPlans.length)await refresh();
  if(failed)note('部分计划未能复算，请检查队列并重新刷新。');
  else note('已刷新本机资源，复算 '+pendingPlans.length+' 个计划。',true);
 }finally{$('scan').classList.remove('spinning')}
});
if($('run-queue')){
 handle($('run-queue'),async()=>{
  if(activeRunAction)await activeRunAction.fn();
 },()=>!activeRunAction);
}
handle($('recover'),async()=>{const r=await api('recover');note('↻ '+r.recovered,true);await refresh()});
$('back').onclick=()=>$('review').close();
$('review').addEventListener('close',()=>{if(!$('review').open)selected=null});
handle($('send'),async()=>{
 checkReview();
 if(!connected||!selected)return;
 const {action,wasAutoContinue,...body}=selected;
 const autoChecked=Boolean($('review-auto-continue')?.checked);
 if(action==='confirm'&&autoChecked)body.autoContinue=true;
 else if(action==='decide'&&(autoChecked||wasAutoContinue))body.autoContinue=autoChecked;
 selected=null;
 $('review').close();
 try{await api(action,body)}
 finally{await refresh()}
},()=>!selected);
let fbPreview=null,fbOptInEnabled=false,fbRevision=0;
function fbNote(text,ok=false){
 const box=$('fb-status');
 box.textContent=text||'';
 box.className=ok?'good':'';
}
function renderFbOptIn(st){
 fbOptInEnabled=Boolean(st?.enabled);
 $('fb-optin-label').textContent=(fbOptInEnabled?'● ':'○ ')+num(st?.totalPlanRequests||0)+' / '+num(st?.totalPlannedTasks||0);
 $('fb-optin-toggle').textContent=fbOptInEnabled?'关闭':'开启';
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
 fbNote('…',true);
 const windowMode=$('fb-window').value;
 const revision=fbRevision,localDetails=$('fb-details').checked;
 const baselineModel=localDetails?$('fb-baseline').value||null:null;
 const out=await api('export_feedback_preview',{window:windowMode,baselineModel,localDetails});
 if(revision!==fbRevision)return;
 if(out.canSave===false){
  renderFbOptIn(out.planStats);
  fbNote(out.message,true);
  return;
 }
 if(Array.isArray(out.availableBaselines)&&$('fb-baseline').options.length===1){
  for(const id of out.availableBaselines)$('fb-baseline').append(new Option(id,id));
 }
 fbPreview={localDetails,digest:out.previewDigest,window:out.window,baselineModel:out.baselineModel};
 $('fb-digest').textContent=out.previewDigest.slice(0,16)+'… · '+out.jsonSha256.slice(0,12)+'…';
 $('fb-md').textContent=out.mdText;
 $('fb-json').textContent=out.jsonText;
 $('fb-preview-wrap').hidden=false;
 fbNote('✓',true);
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
  fbNote(st.enabled?'●':'○',true);
 }catch(e){fbNote(e.message)}
});
handle($('fb-optin-reset'),async()=>{
 try{
  const st=await api('feedback_plan_stats',{op:'reset'});
  renderFbOptIn(st);
  resetFbPreview();
  fbNote('↺',true);
 }catch(e){fbNote(e.message)}
});
handle($('fb-preview'),async()=>{
 try{await loadFbPreview()}catch(e){fbNote(e.message)}
});
$('fb-details').onchange=()=>{
 $('fb-baseline').disabled=!$('fb-details').checked;
 resetFbPreview();fbNote('↻');
};
$('feedback-dialog').addEventListener('close',resetFbPreview);
$('fb-format').onchange=()=>{$('fb-reviewed').checked=false;$('fb-save').disabled=true};
$('fb-window').onchange=()=>{resetFbPreview();fbNote('↻')};
$('fb-baseline').onchange=()=>{resetFbPreview();fbNote('↻')};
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
  fbNote('✓ '+out.exportSubdir,true);
 }catch(e){
  resetFbPreview();fbNote(e.message);
 }
},()=>!(fbPreview&&$('fb-reviewed').checked));
function lost(e){
 connected=false;last='';
 invalidateReview('连接中断，旧确认已失效。请返回队列，连接恢复后重新核对。');
 syncRunAction();
 $('connection').textContent='工作台连接中断';$('connection').className='lamp offline';
 $('connection').title='未连接';
 $('host-state').textContent='—';
 $('host-state').title='主脑连接状态未知';
 $('runtime').className='pill error';note(e.message);
}
(async()=>{
 if(!key)throw Error('链接缺少授权码（# 后的 token），请从本机启动窗口复制带 # 的完整地址，或按 O 重新打开操作页。');
 setInterval(()=>refresh().catch(lost),2000);
 await refresh();
 await api('scan');await refresh();
})().catch(lost);
