'use strict';
const R=Router, $=id=>document.getElementById(id), KEY='routelab.preferences.v3';
const fmt=n=>Number(n).toLocaleString('en-US'), yuan=n=>'¥'+(n/100).toFixed(2);
const esc=t=>String(t).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
const paths={
 edit:'<path d="m4 16 12-12 4 4L8 20H4zM13 7l4 4"/>',
 help:'<circle cx="12" cy="12" r="9"/><path d="M9.3 9a2.8 2.8 0 1 1 4.1 2.6Q12 12.3 12 14m0 3h.01"/>',
 reset:'<path d="M3 11a9 9 0 1 1 2 7M3 5v6h6"/>',
 settings:'<path d="M3 7h5m5 0h8M3 17h9m5 0h4"/><circle cx="10.5" cy="7" r="2.5"/><circle cx="14.5" cy="17" r="2.5"/>',
 play:'<path d="M6 4 20 12 6 20Z" fill="currentColor"/>',
 check:'<path d="m5 12 5 5L20 7"/>',
 flow:'<path d="M4 4v9a5 5 0 0 0 5 5h11m-3-3 3 3-3 3M4 13a5 5 0 0 1 5-5h11m-3 3 3-3-3-3"/>',
 right:'<path d="M4 12h16m-6-6 6 6-6 6"/>',
 time:'<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
 token:'<path d="M4 6v12c0 3.5 16 3.5 16 0V6M4 12c0 3.5 16 3.5 16 0"/><ellipse cx="12" cy="6" rx="8" ry="3"/>',
 screen:'<rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/>',
 server:'<rect x="3" y="3" width="18" height="7" rx="2"/><rect x="3" y="14" width="18" height="7" rx="2"/><path d="M7 6.5h1m-1 11h1"/>',
 code:'<path d="m7 6-5 6 5 6m10-12 5 6-5 6M14 4l-4 16"/>',
 lock:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v2"/>',
 unlock:'<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0m-4 8v2"/>',
 detail:'<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-9v.25"/>',
 undo:'<path d="M4 10h10a6 6 0 0 1 0 12M9 5l-5 5 5 5"/>',
 codex:'<path stroke-width="2.3" d="m5 7 6 5-6 5m7 0h7"/><rect x="1.7" y="3.5" width="20.6" height="17" rx="5" stroke-width="1.6"/>',
 agy:'<path fill="currentColor" stroke="none" d="M12 0C10.7 8 8 10.7 0 12c8 1.3 10.7 4 12 12 1.3-8 4-10.7 12-12C16 10.7 13.3 8 12 0Z"/>',
 ds:'<path fill="currentColor" stroke="none" d="M2 11c3-4 8-4 12 0 2 2 4 2 5 1-2-1-2-3-2-5 3 0 4 2 4 3 1-2 2-2 3-2 0 3-1 4-3 5-1 5-5 7-10 7C5 20 2 15 0 11Zm4 0a1.25 1.25 0 1 0 2.5 0A1.25 1.25 0 1 0 6 11M9 6c3-2 6-1 7 2-3-1-5-2-7-2"/>',
 stop:'<path d="M8 5v14m8-14v14" stroke-width="4"/>'
};
const icon=name=>`<svg aria-hidden="true" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths[name]}</svg>`;
paths.extra=paths.code;
const logo=id=>{if(!Object.hasOwn(paths,id))id='extra';return `<span class="logo ${id}">${icon(id)}</span>`;
};
// A saved preference has no space for a task, quota reading, or execution history.
// Do not read legacy keys: v2 persisted the entire session, including user text.
const boot=JSON.parse($('routelab-state')?.textContent||'{}');
const detected=boot.ROUTELAB_AGENTS??globalThis.ROUTELAB_AGENTS;
const boardView=boot.ROUTELAB_VIEW??boot.ROUTELAB_ALMA??globalThis.ROUTELAB_ALMA;
const label=id=>esc(R.name(s,id));
function fresh(){
 if(boardView)return R.copy(boardView.state);
 const state=R.init();
 R.setProject(state,R.examples.mixed[1]);
 if(detected)R.fit(state,detected);
 return state;
}
function preferences(state){
 const {mode,auto,locked,prefer,tokens,abilities}=state;
 const models=R.all(state).map(id=>{
   const {kind,name,enabled,rate,budget}=state.pools[id];
   return {id,kind,name,enabled,rate,budget,scores:abilities[id]};
 });
 return {version:3,mode,auto,locked,prefer,tokens,models};
}
function readPreferences(raw){
 if(!raw||raw.length>8192)return null;
 const d=JSON.parse(raw);
 const keys=(obj,allowed)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).every(k=>allowed.includes(k));
 const integer=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
 const count=d?.prefer?.length;
 if(![3,R.roles.length].includes(count))return null;
 const roles=(list,test)=>Array.isArray(list)&&list.length===count&&list.every(test);
 if(!keys(d,['version','mode','auto','locked','prefer','tokens','models'])||d.version!==3||
    typeof d.mode!=='string'||!Object.hasOwn(R.policies,d.mode)||typeof d.auto!=='boolean'||
    !roles(d.locked,x=>typeof x==='boolean')||!roles(d.tokens,x=>integer(x,1,1e6))||
    !Array.isArray(d.models)||d.models.length<3||d.models.length>9)return null;
 const state=fresh(),seen=new Set();
 for(const model of d.models){
   if(!keys(model,['id','kind','name','enabled','rate','budget','scores']))return null;
   const {id,kind,name,enabled,rate,budget,scores}=model;
   if(typeof id!=='string'||seen.has(id)||typeof enabled!=='boolean'||!roles(scores,x=>integer(x,0,100)))return null;
   seen.add(id);
   if(R.ids.includes(id)){
     if(name!==undefined||kind!==state.pools[id].kind)return null;
   }else{
     if(!/^extra[1-6]$/.test(id)||typeof name!=='string'||/[\r\n\x60]/.test(name))return null;
     const tmp=R.addModel(state,name,kind);
     if(id!==tmp){state.pools[id]=state.pools[tmp];delete state.pools[tmp];delete state.abilities[tmp]}
   }
   const p=state.pools[id];
   if(kind==='api'){
     if(!integer(budget,1,1e7)||!Number.isFinite(rate)||rate<.01||rate>10000)return null;
     Object.assign(p,{rate,budget,cash:Math.min(budget,p.cash)});
   }else if(rate!==undefined||budget!==undefined)return null;
   p.enabled=enabled;state.abilities[id]=scores;
 }
 if(!R.ids.every(k=>seen.has(k))||!roles(d.prefer,id=>seen.has(id)))return null;
 Object.assign(state,{mode:d.mode,auto:d.auto,locked:d.locked,prefer:d.prefer,tokens:d.tokens});
 R.fillLegacyRoles(state,[...seen]);
 return state;
}
let s=fresh(),logs=[],undo=null,current,timer,ticker=null;
if(!boardView&&!detected){
 try{s=readPreferences(localStorage.getItem(KEY))||s}catch{/* Invalid preferences never block the demo. */}
}
function persist(){
 if(s.sessionProfile||boardView||detected||s.roleIds?.length>R.defaultRoles.length||R.all(s).some(id=>!R.ids.includes(id)&&!/^extra[1-6]$/.test(id)))return;
 try{localStorage.setItem(KEY,JSON.stringify(preferences(s)))}
 catch{document.querySelector('footer').textContent='仅本次页面有效 · 所有数据均为模拟值，不会调用模型或产生费用'}
}
function mark(id,source){
 (s.sources??={})[id]=source;
 if(s.telemetry)(s.resourceNotes??={})[id]=source;
}
function markManual(id){
 mark(id,'已手动覆写');
 s.preset='custom';
}
function measured(id){
 return s.telemetry&&(R.ids.includes(id)||id==='agyPartner')&&!s.sources?.[id];
}
const rolesFor=()=>R.roleNames?.(s)??R.roles;
const isLocal=id=>s.pools[id].kind==='local';
function reorder(parts,i,delta){
 const j=i+delta;
 if(!parts[i]||!parts[j])return parts;
 const next=[...parts];[next[i],next[j]]=[next[j],next[i]];
 return next.map(p=>({...p,after:(p.after||[]).map(n=>n===i+1?j+1:n===j+1?i+1:n)}));
}
function recommendation(row){
 if(!R.recommend||row.id==='stop')return '';
 const {tier,model,effort,pool,notes}=R.recommend(s,row);
 return '<small title="'+esc([pool,...[notes].flat()].filter(Boolean).join(' · '))+'">'+esc([tier,model,effort].filter(Boolean).join(' · '))+'</small>';
}
function freshness(){
 const t=s.telemetry,n=$('freshness');
 n.hidden=!t;if(!t)return;
 const left=Math.ceil((Math.min(Date.parse(t.at)+60000,...[...t.codex.windows,...(t.agy.groupWindows||t.agy.windows)].map(w=>Date.parse(w.reset)).filter(ms=>ms>Date.parse(t.at)))-Date.now())/1000);
 n.textContent=english?(left>0?'Snapshot expires in '+left+'s':'Expired snapshot · refresh via host. Estimates only.'):(left>0?'采集快照 · '+left+' 秒后过期':'快照已过期 · 请用宿主刷新额度，当前结果仅供试算');
}
let english=false;
const sessionNote='导入的配置仅本次页面有效，未覆盖已保存的偏好。请导出插件配置以便下次使用。';
const translations={
 '模型调度台':'Model routing','离线模拟':'Simulation','按难度和角色初选，按剩余额度、成本和重置时间调整。':'Assign by difficulty and role. Adjust for quota, cost and reset time.',
 '调度说明':'Guide','重置':'Reset','全栈开发项目':'Full stack','均衡':'Balanced','能力优先':'Quality','性价比优先':'Value','模拟执行一轮':'Simulate','项目拆解':'Tasks','外部助手分析':'Ask assistant','项目难度':'Difficulty','自动判断':'Auto','分析并拆分':'Analyze','试一试':'Try','混合项目':'Mixed','简单项目':'Simple','常规开发':'Standard','复杂项目':'Complex','单个小任务':'One task',
 '模拟场景':'Scenarios','日常开发':'Daily','告急':'low','消耗过快':'spending fast','仅剩几分':'almost empty','耗尽':'empty','月末临期':'Month end','订阅趋紧':'Low quota','订阅临期':'Reset soon','双订阅':'Both subscriptions','全部':'All','可用':'Ready','编辑':'Edit','模拟累计':'Simulated','按量':'Metered','短期额度剩余':'Short quota','剩余预算':'Budget left','总预算':'Budget','周余':'Weekly','小时':'h','分钟':'min','后重置':'to reset','百万':'1M',
 '模拟时钟':'Clock','自动推进':'Auto advance','推进时间':'Advance','按本机 Agent 匹配':'Detect agents','自定义模型':'Add model','角色与任务':'Assignments','已切换':'switched','分工模板':'Template','自动调度':'Auto route','进阶设置 · 角色偏好与能力':'Advanced · role preferences & skills','子任务 · 点击修改':'Task · click to edit','角色':'Role','难度':'Level','任务初选':'Initial','本轮分配':'Assigned','调度原因':'Reason','前端与交互':'Frontend & UX','后端与数据':'Backend & data','通用编码':'Coding','架构与方案':'Architecture & planning','审查与红队':'Review & red team','测试与排错':'Testing & debugging','文档与文案':'Docs & writing','简单':'Easy','常规':'Standard','复杂':'Hard','自动':'Auto','暂停':'Paused','增加子任务':'Add task','对比固定分工':'Compare','导入插件配置':'Import','导出插件配置':'Export','预计消耗':'Estimated','预计 API 费用':'API estimate','模拟记录':'History','清空记录':'Clear','撤销上一轮':'Undo','本轮可执行':'Eligible','全栈均衡':'Balanced','主力':'first','双订阅优先':'Subscriptions','自定义分工':'Custom','保存设置':'Save','取消':'Cancel','知道了':'OK','仅限本地':'Local only','移除此项':'Remove','依赖':'requires','全局':'Global','需复核':'Review','预算偏低':'Low budget','已手动覆写':'Edited','采集快照':'Snapshot','本地规则':'Rules','项任务':'tasks','混合难度':'Mixed','全部按初选':'No changes','按任务定位执行':'Role match','资源充足':'Available','订阅':'subscription','能力':'ability','余量偏低':'Low quota','低于目标':'below target',
 '未启用':'Disabled','已停用':'Disabled','本地推理':'Local inference','本地 · 0 API':'Local · no API charge',
 '阶梯费率 · 元 / 百万 Token':'Tiered rates · CNY / 1M tokens','缓存命中':'Cache hit','未命中':'Cache miss',' · 输出 ':' · Output ',
 '项能力分低于目标，建议人工复核。':'tasks below target. Review recommended.',
 [sessionNote]:'This profile applies to this page only. Saved preferences are unchanged. Export to reuse it.',
 '点击「模拟执行一轮」，查看每个子任务的模拟分配和预计扣减。':'Simulate a round to see task assignments and projected usage.',
 '所有额度、能力分与费用均为模拟值 · 仅保存资源偏好，任务和记录仅在本页有效 · 不调用模型，不产生真实费用':'Simulation only · Only preferences are saved · No model calls or charges'
};
const escapeKey=key=>key.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
const keys=new RegExp(Object.keys(translations).sort((a,b)=>b.length-a.length).map(escapeKey).join('|'),'g');
const original=new WeakMap();
function localize(){
 if(!document.createTreeWalker)return;
 const walk=document.createTreeWalker(document.body,4);
 for(let n=walk.nextNode();n;n=walk.nextNode()){
  if(n.parentElement.closest('script,textarea,#project,.task b,#history details,#question,h3'))continue;
  const old=original.get(n),cn=old?.en===n.data?old.cn:n.data;
  const en=cn.replace(keys,k=>translations[k]);
  if(cn!==en){original.set(n,{cn,en});const next=english?en:cn;if(n.data!==next)n.data=next}
 }
 freshness();
}
$('lang').onclick=()=>{english=!english;document.documentElement.lang=english?'en':'zh-CN';$('lang').textContent=english?'中文':'EN';localize()};
$('theme').onclick=()=>document.documentElement.classList.toggle('dark');
$('import').onclick=()=>$('profile').click();
$('profile').onchange=async e=>{
 const file=e.target.files?.[0];e.target.value='';if(!file)return;
 try{
   if(file.size>64000)throw Error();
   const data=R.validateProfile(JSON.parse((await file.text()).replace(/^\uFEFF/,'')));
   const next=Object.assign(R.init(),data,{brief:s.brief,title:s.title,parts:s.parts.map(t=>({...t,role:t.role<data.prefer.length?t.role:2})),preset:'custom'});
   // Never flatten advanced settings into a different, partial profile on reload.
   next.sessionProfile=!!(boardView||detected||data.rules||data.roleIds||
     R.all(next).some(id=>next.pools[id].pricing||next.pools[id].tiers||!R.ids.includes(id)&&!/^extra[1-6]$/.test(id)));
   R.plan(next);stopClock();s=next;cards();
   update(english?'Profile imported for simulation':'已导入插件配置，额度仅作模拟');
 }catch{toast(english?'Invalid profile':'配置无效，已保留当前设置')}
};

function toast(text){
 $('toast').textContent=text;$('toast').classList.add('show');
 clearTimeout(timer);timer=setTimeout(()=>$('toast').classList.remove('show'),3200);
}
const duration=n=>(n>=60?Math.floor(n/60)+' 小时 ':'')+(n%60?n%60+' 分钟':'');
const desc={codex:'GPT · 订阅',agy:'Gemini · 订阅',ds:'按量 API',dsh:'DeepSeek Harness · Agent CLI',mcode:'MiniMax Code · Agent CLI',qoder:'Qoder CLI · Agent',opencode:'OpenCode · Agent'};
function build(){
 for(const key of ['reset','help','undo','run']){
   $(key).insertAdjacentHTML('afterbegin',icon(key==='run'?'play':key));
 }
 $('sceneTitle').insertAdjacentHTML('afterbegin',icon('settings'));
 $('scenes').insertAdjacentHTML('beforeend',Object.entries(R.presets).map(([k,v])=>`<button data-scene="${k}">${v[0]}</button>`).join(''));
 $('strategy').innerHTML=Object.entries(R.policies).map(([k,v])=>`<button data-mode="${k}">${v}</button>`).join('');
 $('template').innerHTML=Object.entries(R.templates).map(([k,v])=>`<option value="${k}">${v[0]}</option>`).join('')+'<option value="custom" disabled>自定义分工</option>';

 $('examples').insertAdjacentHTML('beforeend',Object.entries(R.examples).map(([k,[v]])=>`<button class="plain" data-example="${k}">${v}</button>`).join(''));
 $('brief').value=s.brief;
 cards();
}
function cards(){
 $('pools').innerHTML=R.all(s).map(id=>isLocal(id)?`<article class="card extra localCard" id="card-${id}">
   <div class="between"><div class="poolName">${logo(id)}<b>${label(id)}</b></div>
    <label class="switchbar"><span id="tag-${id}"></span><input class="switch" role="switch" type="checkbox" id="local-${id}" data-local="${id}" aria-label="${label(id)}"></label>
   </div>
   <p id="source-${id}"></p><div class="usage">${icon('token')}本地 · 0 API</div>
  </article>`:`<article class="card ${R.ids.includes(id)?id:'extra'}" id="card-${id}">
  <div class="between">
    <div class="poolName">${logo(id)}<div><b>${label(id)}</b><small id="source-${id}">${desc[id]||(R.api(s,id)?'自定义 API':'自定义订阅')}</small></div></div>
    <div class="cap"><span id="tag-${id}" class="tag"></span><button class="iconBtn" data-config="${id}" title="${label(id)} 资源设置与启用开关" aria-label="${label(id)} 资源设置与启用开关">${icon('settings')}</button></div>
  </div>
  <div class="metric"><b class="big" id="amount-${id}"></b><span>${R.api(s,id)?'剩余预算':'短期额度剩余'}</span><button class="edit" data-config="${id}" aria-label="编辑 ${label(id)} 额度">编辑 ${icon('edit')}</button></div>
  <input type="range" min="0" step="1" id="range-${id}" aria-label="${label(id)} ${R.api(s,id)?'剩余预算':'短期额度剩余百分比'}">
  <div class="resourceMeta" id="meta-${id}"></div>
  <div class="usage">${icon('token')}<span id="unit-${id}">累计消耗</span><b id="used-${id}"></b> Token</div>
 </article>`).join('');

 $('defaults').innerHTML=rolesFor().map((title,r)=>`<div class="row roleDefault">
   <button class="plain" data-ability="${r}" title="调整角色能力分" aria-label="${esc(title)}能力分">${esc(title)} ${icon('settings')}</button>
   <div class="pref"><select id="prefer-${r}" data-pref="${r}" aria-label="${esc(title)}首选模型">${R.all(s).map(id=>`<option value="${id}">${label(id)}</option>`).join('')}</select>
   <button data-lock="${r}" class="iconBtn" id="lock-${r}" aria-label="锁定${esc(title)}首选模型"></button></div>
   </div>`).join('');
}
const options=(values,key)=>Object.entries(values).map(([id,v])=>`<option value="${id}" ${String(id)===String(key)?'selected':''}>${esc(v)}</option>`).join('');
const dirty=()=>$('brief').value.trim()!==s.brief;
function analysisStatus(){
 const pending=dirty();
 $('analysisStatus').classList.toggle('pending',pending);
 $('analysisStatus').textContent=pending?'需求已修改，请重新分析':(s.origin||'本地规则')+' · '+s.parts.length+' 项任务';
 $('run').disabled=pending||current.paused===s.parts.length;
 $('analyze').disabled=!$('brief').value.trim();
 document.querySelectorAll('[data-example]').forEach(b=>b.setAttribute('aria-pressed',!pending&&R.examples[b.dataset.example][1]===s.brief));
}

function liveReadings(){
 const t=boardView?.state?.telemetry;
 if(!t)return;
 const node=$('detected'),stamp=new Date(t.at).toLocaleString('zh-CN',{hour12:false});
 node.hidden=false;
 const summary=(list)=>list?.map(esc).join('、')||'未检出';
 const reset=(t.codex.windows||[]).map(w=>(w.minutes===300?'短期':w.minutes===10080?'周':w.minutes+' 分钟')+'余 '+w.remaining+'%'+(w.reset?'，'+new Date(w.reset).toLocaleString('zh-CN',{hour12:false})+' 重置':'')).join(' · ');
 const resetAgy=t.agy.windows.map(w=>(w.minutes===300?'短期':'周')+'余 '+w.remaining+'%'+(w.reset?'，'+new Date(w.reset).toLocaleString('zh-CN',{hour12:false})+' 重置':'')).join(' · ');
 const plan=({team:'团队',payg:'按量付费','personal-window':'个人窗口'})[t.agy.plan]||'未知';
 const account=({'signed-in':'已登录','login-required':'需登录','check-account':'请核对账号'})[t.agy.account]||'未知';
 const hints=(t.agy.hints||[]).map(esc).join(' · ');
 const usage=(t.alma?.usage||[]).map(m=>esc(m.model)+' '+fmt(m.tokens)+' Token').join(' · ');
 node.innerHTML=`<div class="between"><h2>本机资源快照</h2><span>${stamp} · 采集 ${t.elapsedMs} ms</span></div>
  <p>${summary(t.agents)}　·　Codex 返回 ${t.codex.models.length} 个模型</p>
  <details><summary>查看模型、重置时间和用量来源</summary>
   <p><b>Codex</b>　${summary(t.codex.models)}</p>
   <p>${esc(reset||s.resourceNotes.codex)}　·　累计 ${t.codex.lifetimeTokens===null?'未知':fmt(t.codex.lifetimeTokens)+' Token'}</p>
   <p><b>Antigravity</b>　套餐 ${plan} · 账号 ${account} · ${esc(t.agy.source||'CLI')}　${esc(resetAgy||s.resourceNotes.agy)}</p>
   <p>CLI 目录　${summary(t.agy.models)}</p>
   ${hints?'<p>'+hints+'</p>':''}
   ${t.alma?'<p><b>Alma 已配置</b>　'+summary(t.alma.models)+'</p><p><b>DeepSeek 本月 · 仅 Alma</b>　'+(usage||'未读取')+'</p>':''}
   <p><b>DeepSeek 账户余额</b>　${t.ds.state==='ok'?yuan(t.ds.cents):'未知'}</p>
   <p><b>本地推理服务</b>　${summary(t.local)}　·　<b>DeepSeek API 目录</b>　${summary(t.ds.models)}</p>
   <p>仅展示已知入口。命令存在不代表已登录。窗口剩余量来自采集，单次用量、价格和能力分均为估算。</p>
  </details>`;
}

function rateText(p){
 if(!p.pricing)return '¥'+p.rate+' / 百万 Token';
 const {hit,miss,output}=p.pricing;
 return '阶梯费率 · 元 / 百万 Token · 缓存命中 '+hit+' · 未命中 '+miss+' · 输出 '+output;
}
function render(){
 current=R.plan(s);
 $('project').innerHTML=`<span>${esc(s.title)}</span>${icon('edit')}`;
 document.querySelectorAll('[data-mode]').forEach(b=>{b.setAttribute('aria-pressed',b.dataset.mode===s.mode);b.disabled=!s.auto});
 document.querySelectorAll('[data-scene]').forEach(b=>{
   const key=b.dataset.scene,active=s.preset===key;
   b.setAttribute('aria-pressed',active);
   b.innerHTML=(active?icon('check'):'')+R.presets[key][0];
 });
 for(const id of R.all(s)){
   const p=s.pools[id], ds=R.api(s,id), [kind,label]=R.status(s,id);
   $('card-'+id).classList.toggle('off',!p.enabled);
   if(isLocal(id)){
     $('local-'+id).checked=p.enabled;
     $('tag-'+id).textContent=p.enabled?'可用':'已停用';
     $('source-'+id).textContent=s.resourceNotes?.[id]||'本地推理';
     continue;
   }
   $('tag-'+id).className='tag '+kind;
   $('tag-'+id).textContent=label;
   $('amount-'+id).innerHTML=ds?'<em>¥</em>'+(p.cash/100).toFixed(2):p.left+'<em>%</em>';
   const range=$('range-'+id);
   range.max=ds?p.budget:100;range.value=ds?p.cash:p.left;
   range.setAttribute('aria-valuetext',ds?yuan(p.cash):p.left+'%');
   range.style.setProperty('--amount',100*range.value/range.max+'%');
   $('meta-'+id).innerHTML=ds?`<span>总预算 ${yuan(p.budget)}</span><span>${esc(rateText(p))}</span>`:
      `<span>${duration(p.minutes)}后重置</span><span>周余 ${p.week}%${p.monthly?` · 月余 ${p.month}% (${duration(p.monthMinutes)})`:""}</span>`;
   $('used-'+id).textContent=fmt(p.used);
   $('unit-'+id).textContent='模拟累计';
   const source=s.sources?.[id];
   const verified=s.verified?.[id]??(s.telemetry?.[id]?.state==='ok');
   $('source-'+id).textContent=source||(measured(id)?(verified?'采集快照':'未核验'):(desc[id]||(ds?'自定义 API':'自定义订阅')));
   if(measured(id)){
     const t=s.telemetry;
     $('unit-'+id).textContent=id==='ds'?(t.alma?'本月 · Alma':'本月用量'):'账户累计';
     if(id==='agy'||id==='agyPartner'||(id==='ds'&&!t.alma?.usage?.length)||(id==='codex'&&t.codex.lifetimeTokens==null))$('used-'+id).textContent='未知';
     if(!verified&&!p.enabled)$('amount-'+id).textContent='未知';
     if(!verified&&!p.enabled)$('meta-'+id).textContent=s.resourceNotes[id]+(ds&&p.pricing?' · '+rateText(p):'');
     if(ds&&!verified&&p.enabled)$('meta-'+id).textContent='项目上限 · 账户余额未知 · '+rateText(p);
   }
 }
 $('template').value=Object.keys(R.templates).find(k=>R.templates[k][1].join()===s.prefer.join())||'custom';
 $('auto').checked=s.auto;

 const {changed,paused,review,tokens,cash,rows,project}=current;
 $('grade').textContent=R.levels[project]+'项目'+(new Set(rows.map(t=>t.level)).size>1?' · 混合难度':'');
 $('grade').className='pill '+(project==='hard'?'warn':'');
 $('projectLevel').value=s.projectLevel;
 $('question').hidden=!s.question;
 $('question').textContent=s.question?'助手建议确认 · '+s.question:'';
 $('timeInfo').innerHTML=icon('time')+(s.elapsed?'已推进 '+duration(s.elapsed):'模拟时钟');
 $('tick').textContent=ticker?'停止推进':'自动推进';
 $('tick').setAttribute('aria-pressed',!!ticker);
 $('newModel').disabled=R.all(s).length>=6;
 $('addTask').disabled=rows.length>=R.cap;
 $('local').textContent=detected?'本机匹配 · '+detected.length+' 个命令':'按本机 Agent 匹配';
 if(boardView?.state?.telemetry)document.querySelector('.offline').lastChild.textContent=R.all(s).some(measured)?'本机快照 · 试算':'已切换模拟';
 const notices=s.sessionProfile?[sessionNote]:[];
 if(s.telemetry)notices.push('资源来源　'+R.all(s).map(id=>R.name(s,id)+' '+(s.resourceNotes[id]||'未核验 · 模拟上限')).join('　/　'));
 const ds=s.pools.ds;
 if(ds.enabled&&!ds.cash)notices.push('DeepSeek 预算已用尽，已从可用候选中移除。补充预算后会重新参与。');
 else if(ds.enabled&&ds.fast)notices.push('DeepSeek 模拟消耗过快，优先使用可用订阅。');
 else if(ds.enabled&&!measured('ds')&&ds.cash<=ds.budget*.2&&rows.some(t=>t.level==='easy'))notices.push('DeepSeek 预算偏低。可负担的简单任务仍优先使用低价 API。');
 if(review)notices.push(review+' 项能力分低于目标，建议人工复核。');
 if(paused)notices.push(paused+' 项暂停，点击行末详情查看限制。');
 $('alert').textContent=notices.join(' ');$('alert').hidden=!notices.length;
 const badges=[];
 if(changed)badges.push(changed+' 项已切换');
 if(review)badges.push(review+' 项需复核');
 if(paused)badges.push(paused+' 项暂停');
 $('badge').className='pill '+(paused||review?'warn':changed?'':'ok');
 $('badge').textContent=badges.join(' · ')||'全部按初选';
 for(let r=0;r<rolesFor().length;r++){
   const pick=$('prefer-'+r);
   pick.value=s.prefer[r];
   [...pick.options].forEach(o=>o.textContent=R.name(s,o.value)+(s.pools[o.value].enabled?'':' · 已停用'));
   const lock=$('lock-'+r);
   lock.setAttribute('aria-pressed',s.locked[r]);
   lock.innerHTML=icon(s.locked[r]?'lock':'unlock');
   lock.title=s.locked[r]?'取消锁定，允许自动切换':'锁定首选，资源不足时暂停该角色';

 }
 $('roles').innerHTML=rows.map(({index:i,role,level,position,id,reason,changed:swap,review,n,text,why})=>{
  const t=s.parts[i],deps=t.after?.length?' · 依赖 '+t.after.join('、'):'';
  return `<div class="rolegrid">
   <button class="task" data-task="${i}" title="编辑任务、依赖和 Token"><span><b>${i+1}. ${esc(text)} ${icon('edit')}</b><small>${fmt(n)} Token${deps}${t.privacy==='local_only'?' · 仅限本地':''}</small></span></button>
   <select data-role="${i}" class="selectRole" aria-label="第 ${i+1} 项角色">${options(rolesFor(),role)}</select>
   <select data-level="${i}" class="selectLevel ${level}" aria-label="第 ${i+1} 项难度" title="${esc(why)}">${options({auto:'自动'+(t.level==='auto'?' · '+R.levels[level]:''),...R.levels},t.level)}</select>
   <div class="position"><span class="inlineCaption">初选</span>${label(position)}</div>
   <span class="arrow ${swap?'swapped':''}">${icon(swap?'flow':'right')}</span>
   <div class="choice" id="choice-${i}">${logo(id)}<span>${label(id)}${recommendation(rows[i])}</span></div>
   <div class="reason">${swap?'<b>已切换</b>':id==='stop'?'<b class="halt">暂停</b>':''}${review?'<b class="halt">需复核</b>':''}${esc(reason)}<span class="order"><button data-up="${i}" aria-label="↑ ${i+1}" ${i?'':'disabled'}>↑</button><button data-down="${i}" aria-label="↓ ${i+1}" ${i===rows.length-1?'disabled':''}>↓</button></span></div>
   <button class="iconBtn" data-detail="${i}" aria-label="第 ${i+1} 项调度明细" title="查看判断依据与候选评分">${icon('detail')}</button>
  </div>`;
 }).join('');
 $('summary').innerHTML=`<span class="row">${icon('flow')}${s.auto?'自动调度中':'手动分配'} · 本轮可执行 ${rows.length-paused} / ${rows.length} 项</span>
   <span class="group"><span>预计消耗<strong>${fmt(tokens)} Token</strong></span><span>预计 API 费用<strong>${yuan(cash)}</strong></span></span>`;
 analysisStatus();
 $('undo').disabled=!undo;$('clear').disabled=!logs.length;
 $('historyCount').textContent=logs.length?'· '+logs.length:'';
 persist();localize();
}
function renderHistory(){
 $('history').innerHTML=logs.length?logs.map(l=>`<details><summary>${esc(l.head)}</summary>${l.lines.map(line=>`<p>${esc(line)}</p>`).join('')}</details>`).join(''):'<p class="empty">点击「模拟执行一轮」，查看每个子任务的模拟分配和预计扣减。</p>';
}
function update(message){
 undo=null;render();if(message)toast(message);
}
function execute(){
 if(current.paused===s.parts.length||dirty())return;
 stopClock();const prev=R.copy(s);
 undo={prev,logs:[...logs]};
 const result=R.run(s);
 const label=R.presets[prev.preset]?.[0]||'自定义环境';
 const when=new Date().toLocaleTimeString('zh-CN',{hour12:false});
 const lines=result.rows.map(x=>`${x.index+1}. ${x.text} · ${rolesFor()[x.role]} · ${R.levels[x.level]}　${R.name(s,x.position)} → ${R.name(s,x.id)}　${x.reason}`);
 for(const id of R.all(s)){
   const a=result.allocation[id],p=prev.pools[id],v=s.pools[id];
   if(!a.tokens)continue;
   mark(id,'模拟扣减');
   const diff=isLocal(id)?'本地':R.api(s,id)?`预算 ${yuan(p.cash)} → ${yuan(v.cash)}`:`短期 ${p.left}% → ${v.left}% · 周余量 ${p.week}% → ${v.week}%${p.monthly?` · 月余量 ${p.month}% → ${v.month}%`:""}`;
   lines.push(`${R.name(s,id)}　+${fmt(a.tokens)} Token　${diff}`);
 }
 const head=`${when}　${prev.title} · ${label}　${result.rows.length-result.paused} 项 · ${fmt(result.tokens)} Token · ${yuan(result.cash)}`;
 logs.unshift({head,lines});logs=logs.slice(0,30);
 renderHistory();$('history').firstElementChild.open=true;render();
 toast(`已模拟 ${result.rows.length-result.paused} 项 · ${fmt(result.tokens)} Token · API ${yuan(result.cash)}。上方显示下一轮建议。`);
}
function modal(title,body,callback,button='保存设置'){
 $('save').disabled=false;$('dialogTitle').textContent=title;$('body').innerHTML=body;
 $('save').textContent=callback?button:'知道了';$('cancel').hidden=!callback;
 $('editor').onsubmit=e=>{
   e.preventDefault();
   try{if(callback && callback(new FormData(e.target))===false)return}
   catch(error){
     let err=$('err');
     if(!err){err=document.createElement('p');err.className='err';err.id='err';$('body').append(err)}
     err.textContent=error.message;err.scrollIntoView({block:'nearest'});return;
   }
   $('modal').close();
 };
 localize();$('modal').showModal();$('modal').scrollTop=0;
}
function field(key,title,value,min,max,step='any'){
 return `<label class="field">${title}<input required type="number" name="${key}" value="${value}" min="${min}" max="${max}" step="${step}"></label>`;
}
const toggle=(key,label,value)=>`<label class="switchbar">${label}<input class="switch" name="${key}" type="checkbox" ${value?'checked':''}></label>`;
function numeric(form,key,min,max,scale=1){
 const raw=form.get(key),n=Number(raw);
 if(raw===null||!String(raw).trim()||!Number.isFinite(n)||n<min||n>max)throw Error('请输入有效数值，范围 '+min+'–'+max);
 if(key==='tokens'&&!Number.isSafeInteger(n))throw Error(english?'Enter a whole number of tokens.':'Token 数须为整数。');
 return Math.round(n*scale);
}
function configure(id){
 const p=s.pools[id],api=R.api(s,id);
 let form=toggle('enabled','将 '+label(id)+' 加入可用模型',p.enabled);
 form+=api?`<div class="pair">
  ${field('budget','本月项目预算（元）',(p.budget/100).toFixed(2),.01,100000,.01)}
  ${field('cash','剩余预算（元）',(p.cash/100).toFixed(2),0,100000,.01)}
  ${p.pricing?'':field('rate','每百万 Token（元）',p.rate,.01,10000,.01)}
  ${field('used','累计消耗 Token',p.used,0,1e14)}
  </div>${toggle('fast','模拟 API 消耗过快',p.fast)}
  <p class="hint">${p.pricing?esc(rateText(p))+'。模拟按约 75% 未命中输入、25% 输出估算。':'按综合单价模拟。'}每个子任务的费用向上取整到分。消耗过快时优先使用订阅。仅预算偏低时，仍为可负担的简单任务保留 API。</p>`:
  `<div class="pair">
  ${field('left','短期额度剩余（%）',p.left,0,100)}
  ${field('minutes','短期重置倒计时（分钟）',p.minutes,1,300)}
  ${field('week','周额度剩余（%）',p.week,0,100)}
  ${field('weekMinutes','周重置倒计时（分钟）',p.weekMinutes,1,10080)}
  </div>${toggle('monthly','同时模拟月额度',p.monthly)}
  <div class="pair">
  ${field('month','月额度剩余（%）',p.month,0,100)}
  ${field('monthMinutes','月重置倒计时（分钟）',p.monthMinutes,1,43200)}
  </div>
  ${field('used','累计消耗 Token',p.used,0,1e14)}
  <p class="hint">短期剩余 ≤ 10% 或周剩余 ≤ 5% 时暂停分配。设置短期 18 分钟后重置、短期和周余量都在 50% 以上，可观察临期优先。</p>`;
 if(/^extra[123]$/.test(id))form+='<button type="button" class="textbtn danger" id="removeModel">移除此模型</button>';
 form+='<p id="err" role="alert" class="err"></p>';
 modal(R.name(s,id)+' · 资源设置',form,f=>{
    const values={enabled:f.has('enabled'),used:numeric(f,'used',0,1e14)};
    if(api){
      const budget=numeric(f,'budget',.01,1e5,100),cash=numeric(f,'cash',0,1e5,100);
      if(cash>budget)throw Error('剩余预算不能超过本月总预算。');
      Object.assign(values,{budget,cash,rate:p.pricing?p.rate:numeric(f,'rate',.01,10000,100)/100,fast:f.has('fast')});
    }else{
      values.monthly=f.has('monthly');
      for(const k of ['left','week','month'])values[k]=numeric(f,k,0,100);
      for(const [k,max] of [['minutes',300],['weekMinutes',10080],['monthMinutes',43200]])values[k]=numeric(f,k,1,max);
    }
    Object.assign(p,values);markManual(id);update('已更新 '+R.name(s,id)+' 的可用资源');
 });
 if($('removeModel'))$('removeModel').onclick=()=>{
   try{R.removeModel(s,id);delete s.sources?.[id];delete s.resourceNotes?.[id];$('modal').close();cards();update('已移除自定义模型')}catch(err){$('err').textContent=err.message}
 };
}
function ability(r){
 modal(rolesFor()[r]+' · 角色偏好',`
   ${field('tokens','常规任务默认 Token',s.tokens[r],1,1e6,1)}
   <h3>模型能力分</h3>
   <p>按你对此角色的判断打分，范围 0–100。分数越高表示越适合，0 分直接排除该模型。</p>
   <div class="pair">${R.all(s).sort((a,b)=>s.abilities[b][r]-s.abilities[a][r]).map(id=>field(id,label(id),s.abilities[id][r],0,100)).join('')}</div>
   <p class="hint">能力分是演示假设，可自由更改。锁定首选仍受额度、启用状态和 0 分限制。</p>`,f=>{
   const scores=R.all(s).map(id=>numeric(f,id,0,100));
   s.tokens[r]=numeric(f,'tokens',1,1e6);
   R.all(s).forEach((id,i)=>s.abilities[id][r]=scores[i]);
   update('已更新任务量和能力分');
 });
}

function editTask(i){
 const old=s.parts[i],t=old||{text:'',role:2,level:'auto',tokens:null};
 modal(old?'编辑子任务 '+(i+1):'增加子任务',`
 <label class="field">子任务<textarea name="text" required rows="3" maxlength="1800">${esc(t.text)}</textarea></label>
 <div class="pair"><label class="field">角色<select name="role">${options(rolesFor(),t.role)}</select></label>
 <label class="field">难度<select name="level">${options({auto:'自动判断',...R.levels},t.level)}</select></label></div>
 <label class="field">预计 Token，留空自动估算<input name="tokens" type="number" placeholder="自动估算" value="${t.tokens??''}" min="1" max="1000000" step="1"></label>
 ${toggle('private','仅限本地',t.privacy==='local_only')}
 ${s.parts.length?`<label class="field">前置任务编号，用逗号分隔<input name="after" type="text" maxlength="24" placeholder="无依赖" value="${(t.after||[]).join(',')}"></label>`:''}
 ${old?`<p class="hint">当前判断依据 · ${esc(current.rows[i].why)}</p>`:''}
 ${old&&s.parts.length>1?'<button id="removeTask" type="button" class="textbtn danger">移除此项</button>':''}
 <p id="err" class="err"></p>`,f=>{
   const text=f.get('text').trim(),role=Number(f.get('role')),level=f.get('level');
   if(!text)throw Error('请输入任务内容。');
   const after=[...new Set((f.get('after')||'').split(/[\s,，、]+/).filter(Boolean).map(Number))];
   if(after.some(n=>!Number.isInteger(n)||n<1||n>s.parts.length||n===i+1))throw Error('请检查依赖编号');
   const parts=[...s.parts];
   parts[i]={text,role,level,after,privacy:f.has('private')?'local_only':'any',tokens:f.get('tokens')===''?null:numeric(f,'tokens',1,1e6),
     advice:text===t.text&&role===t.role&&level===t.level?t.advice:''};
   R.topology(parts);s.parts=parts;
   s.origin='人工调整';update('已按新任务重新分配');
 });
 if($('removeTask'))$('removeTask').onclick=()=>{
   if(s.parts.some(o=>o.after?.includes(i+1))){$('err').textContent='请先解除其他任务对此项的依赖。';return}
   s.parts.splice(i,1);
   for(const other of s.parts)if(other.after)other.after=other.after.map(n=>n>i+1?n-1:n);
   s.origin='人工调整';$('modal').close();update('已移除此项');
 };
}
function inspect(i){
 const row=current.rows[i];
 modal('任务 '+(i+1)+' · 调度明细',`<h3>${esc(row.text)}</h3>
 <p>${esc(rolesFor()[row.role])} · ${R.levels[row.level]} · ${esc(row.why)}</p>
 <p>角色首选 ${label(row.original)} → 任务初选 ${label(row.position)} → 本轮 <b>${label(row.id)}</b></p>
 <p>${esc(row.reason)}。预计 ${fmt(row.n)} Token，目标能力 ${row.target} 分。</p>
 ${R.all(s).map(id=>{
   const q=current.quotes[i][id],api=R.api(s,id);
   const use=isLocal(id)?'本地':api?'预算 −'+yuan(q.req.cash):`短期 −${q.req.left}% · 周 −${q.req.week}%${q.req.month?' · 月 −'+q.req.month+'%':''}`;
   return `<div class="candidate ${row.id===id?'selected':''}">
    <div class="between"><div class="choice">${logo(id)}<span>${label(id)}</span></div><b>${q.block?'不可选':(row.id===id?'选中 · ':'')+q.score+' 分'}</b></div>
    <p>能力 ${q.q} · ${use}</p>
    <p>${q.block?esc(q.block):`能力折算 ${q.skill} ＋ 偏好 ${q.preference} ＋ 简单任务优惠 ${q.economy} ＋ 余量 ${q.headroom} ＋ 临期 ${q.expire} − 紧张 ${q.pressure} − ${api?'费用':'机会成本'} ${q.costPenalty}`}</p>
   </div>`;
 }).join('')}
 <p class="hint">先满足固定分工，再比较可执行数、复杂任务数和能力达标数，最后比较组合总分。共享额度可能要留给其他任务。</p>`);
}
function ask(){
 if(s.parts.some(t=>t.privacy==='local_only'))return toast(english?'Private tasks cannot be exported':'含仅限本地任务，已禁止导出分析提示词');
 const text=$('brief').value.trim();
 if(!text)return toast('请先填写项目需求');
 modal('外部助手分析 · 可选',`
  <p>仅在需求含糊、存在隐含风险或复杂依赖时使用。检查下方内容，去掉敏感信息，再自行发给你选的助手。外部服务可能收费。</p>
  <textarea id="prompt" rows="4" readonly aria-label="分析提示词">${esc(R.promptFor(text,rolesFor()))}</textarea>
  <button type="button" id="copy" class="textbtn">复制分析提示词</button>
  <label class="field">粘贴助手返回的 JSON<textarea id="reply" name="reply" rows="5" required maxlength="8000" placeholder='{"tasks":[{"text":"修改文案","role":"前端与交互","level":"简单","why":"仅改文字","after":[]}]}'></textarea></label>
  <div id="preview"></div><p class="hint">确认后会替换当前拆分。助手返回的模型名、预算和命令均不生效，之后的重算完全在本地完成。</p>`,f=>{
   const data=R.parseAdvice(f.get('reply'),rolesFor());
   Object.assign(s,data,{brief:text,projectLevel:'auto',origin:'外部助手'});
   update('已保存拆分建议，后续调度使用本地规则');
 },'确认采用拆分');
 $('copy').onclick=async()=>{
   try{await navigator.clipboard.writeText($('prompt').value);$('copy').textContent='已复制'}
   catch{$('prompt').select();$('copy').textContent='已选中，请按 Ctrl+C'}
 };
 $('save').disabled=true;
 $('reply').oninput=()=>{
  try{
   const d=R.parseAdvice($('reply').value,rolesFor());
   $('preview').innerHTML=d.parts.map((p,i)=>`<p class="advice">${i+1}. ${esc(p.text)} · ${esc(rolesFor()[p.role])} · ${R.levels[p.level]}${p.after.length?' · 依赖 '+p.after.join('、'):''}<br>${esc(p.advice)}</p>`).join('')+esc(d.question);
   $('save').disabled=false;
  }catch(err){$('save').disabled=true;$('preview').textContent=err.message}
 };
}
function help(){
 modal('调度说明',`
 <h3>拆解与定位</h3><p>按分号、换行及常见动词拆分需求，最多 6 项。一个小任务只分一个角色。整体取最难一项，各子任务独立判断，支持手动覆盖。项目难度只影响标为自动的子任务。点击任务可改内容、Token 和依赖。</p>
 <p>目标分依次为 70、80、90。简单任务在达标后优先省订阅，复杂任务更看重能力，常规任务更看重首选。点击角色名称可修改能力分。锁定或关闭自动调度后严格按首选，不可用即暂停。</p>
 <h3>本地重算</h3><p>选场景重置三种预设资源的模拟余量与累计 Token。保留启用状态、自定模型、能力分、单价和偏好。切换策略可调整费用权重。短期余量 ≤ 10% 或周、月余量 ≤ 5% 时保护对应订阅。余量充足且临近重置时优先使用。</p>
 <p>只有模拟执行会扣量，执行后立即显示下一轮建议。自动推进每 3 秒走一个选定步长，弹窗期间暂停。每项 API 成本向上取整到分。助手只需提供拆分。</p>
 <p class="hint">资源卡标明数据来源，能力分与单次扣减均为模拟假设。点击本机匹配可查看如何识别已安装的 Agent。</p>`);
}
function analyze(text,level){
 try{R.setProject(s,text,level);s.origin='本地规则';$('brief').value=s.brief;update()}
 catch(err){toast(err.message)}
}
function stopClock(){clearInterval(ticker);ticker=null}
function advance(){
 const resets=R.advance(s,Number($('step').value));
 for(const id of R.all(s))if(!isLocal(id)&&!R.api(s,id))mark(id,'模拟时间');
 update(resets.length?resets.join('、')+' 已重置':'');
}
$('close').onclick=$('cancel').onclick=()=>$('modal').close();
$('modal').addEventListener('click',e=>{if(e.target===$('modal'))$('modal').close()});
$('help').onclick=help;
$('project').onclick=()=>modal('项目名称',`<label class="field">名称<input name="title" type="text" value="${esc(s.title)}" maxlength="32" required pattern=".*\\S.*"></label>`,f=>{
 s.title=f.get('title').trim()||'全栈开发项目';render();
});
$('reset').onclick=()=>modal('恢复初始演示', '<p>将恢复默认角色、资源和策略，清空本页模拟记录。此操作无法撤销。</p>',()=>{
 stopClock();s=fresh();$('brief').value=s.brief;cards();logs=[];renderHistory();update('已恢复默认设置');
},'确认重置');
$('run').onclick=execute;
$('undo').onclick=()=>{
 if(!undo)return;
 s=undo.prev;logs=undo.logs;renderHistory();update('已撤销上一轮模拟扣减');
};
$('clear').onclick=()=>modal('清空模拟记录','<p>仅清空本页的模拟记录，保留当前额度和角色设置。清空后无法撤销上一轮。</p>',()=>{
 logs=[];renderHistory();update('记录已清空');
},'清空记录');
$('template').onchange=e=>{
 const k=e.target.value;
 if(R.templates[k]){
   s.prefer=[...R.templates[k][1],...s.prefer.slice(R.defaultRoles.length)];s.locked.fill(false,0,R.defaultRoles.length);
   update('已应用模板并解除角色锁定');
 }
};
$('auto').onchange=e=>{s.auto=e.target.checked;update(s.auto?'已开启自动调度':'手动模式下，首选不可用时该角色暂停')};
document.addEventListener('change',e=>{
 const {pref:r,role,level}=e.target.dataset;
 if(role!==undefined){s.parts[role].role=Number(e.target.value);s.origin='人工调整';update()}
 if(level!==undefined){s.parts[level].level=e.target.value;s.parts[level].advice='';s.origin='人工调整';update()}
 if(r!==undefined){s.prefer[r]=e.target.value;update('已保存 '+rolesFor()[r]+' 的首选模型')}
});
$('pools').onchange=e=>{
 const id=e.target.dataset.local;
 if(e.target.type!=='checkbox'||!Object.hasOwn(s.pools,id)||!isLocal(id))return;
 s.pools[id].enabled=e.target.checked;markManual(id);update();
};
$('pools').oninput=e=>{
 if(e.target.type!=='range')return;
 const id=e.target.id.slice(6);
 s.pools[id][R.api(s,id)?'cash':'left']=Number(e.target.value);
 markManual(id);update();
};
document.addEventListener('click',e=>{
 const b=e.target.closest('button');
 if(!b)return;
 const d=b.dataset;
 if(d.up!==undefined||d.down!==undefined){
   s.parts=reorder(s.parts,Number(d.up??d.down),d.up!==undefined?-1:1);update();
 }
 if(d.scene){R.applyPreset(s,d.scene);for(const id of R.ids)mark(id,'模拟场景');update('已载入「'+R.presets[d.scene][0]+'」的模拟额度和 Token 基线')}
 if(d.mode){s.mode=d.mode;update()}
 if(d.config)configure(d.config);
 if(d.task!==undefined)editTask(Number(d.task));
 if(d.ability!==undefined)ability(Number(d.ability));
 if(d.example)analyze(R.examples[d.example][1],'auto');
 if(d.detail!==undefined)inspect(Number(d.detail));
 if(d.lock!==undefined){
   const r=Number(d.lock);s.locked[r]=!s.locked[r];update(rolesFor()[r]+(s.locked[r]?'已锁定，额度不足时暂停':'已允许自动切换'));
 }
});

$('brief').oninput=analysisStatus;
$('brief').onkeydown=e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey))$('analyze').click()};
$('analyze').onclick=()=>analyze($('brief').value,$('projectLevel').value);
$('projectLevel').onchange=e=>{s.projectLevel=e.target.value;update('已更新标为自动的任务难度')};
$('addTask').onclick=()=>editTask(s.parts.length);
$('ask').onclick=ask;
$('advance').onclick=advance;
$('tick').onclick=()=>{
 if(ticker)stopClock();
 else ticker=setInterval(()=>{
   if(!$('modal').open&&!document.hidden&&!document.activeElement?.matches('#roles select,input[type=range]'))advance()
 },3000);
 render();toast(ticker?'每 3 秒推进一个步长，仅模拟时间和重置':'已停止自动推进');
};
$('newModel').onclick=()=>modal('添加自定义模型',`
 <label class="field">模型名称<input required type="text" maxlength="24" name="title" placeholder="例如 Qoder CLI"></label>
 <label class="field">资源类型<select name="kind"><option value="api">按量 API</option><option value="subscription">订阅</option></select></label>
 <p>添加后可在资源卡设置模拟额度，在角色旁调整各项能力分。初始分均为 85。</p>`,f=>{
  const name=f.get('title');
  if(/[\r\n\x60]/.test(name))throw Error('名称不支持换行或反引号');
  const id=R.addModel(s,name,f.get('kind'));mark(id,'未核验 · 模拟上限');cards();update('已添加模型，可修改能力分和余量');
 },'添加模型');
$('local').onclick=()=>{
 if(!detected){
   modal('按本机 Agent 匹配',`<p>单文件演示页无法自行读取电脑上的命令。在本项目目录双击 <b>本机匹配.cmd</b>，或使用 Node.js 执行 <b>node cli.cjs --desktop</b> 并打开生成的「本机调度台.html」。</p><p>本机匹配会启动官方 CLI 的只读探针，可能联网读取模型和额度。配置 DeepSeek API 环境变量后也会检查余额。</p>`);
   return;
 }
 modal('按本机 Agent 匹配',`<p>检测到 ${detected.map(k=>esc(R.catalog[k].name)).join('、')||'0 个已知命令'}。这只能说明命令存在。登录、真实额度和具体模型仍需自行确认。</p>
 <p>重新匹配将按当前能力分设置未锁定角色的首选，停用未发现的订阅和手动添加的资源，包括 DeepSeek API。之后仍可逐一启用。重新运行启动脚本可刷新检测结果。</p>`,
 ()=>{R.fit(s,detected);cards();update('已按检测结果和角色能力分匹配')},'重新匹配');
};

$('compare').onclick=()=>{
 const [a,b]=R.compare(s);
 modal('固定分工与自动调度',`<p>在相同任务、资源和能力分下重新计算。两组都遵守额度上限，自动组也遵守已锁定角色。</p>
 ${[a,b].map(x=>`<div class="candidate"><h3>${x.label}</h3><p>${x.choices.map(esc).join(' / ')}</p>
 <p>能分配 ${x.assigned} / ${s.parts.length} 项 · 能力达标 ${x.met} 项 · 需复核 ${x.review} 项</p>
 <p>订阅 ${fmt(x.subscriptionTokens)} Token · 预计 API ${yuan(x.cash)}</p></div>`).join('')}
 <p class="hint">只比较预估分配。能力达标不能证明实际任务通过。订阅 Token 按两路或多路合计，费用只包含按量 API。</p>`);
};
$('export').onclick=()=>{
 const data=R.profile(s);
 for(const pool of Object.values(data.pools))pool.used=0;
 const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,2)],{type:'application/json'}));
 const a=document.createElement('a');a.href=url;a.download='routelab.profile.json';a.click();
 setTimeout(()=>URL.revokeObjectURL(url),10000);toast('已导出资源与分工设置，不包含任务、密钥或执行记录');
};
let simulatorStarted=false;
function startSimulator(){
 if(simulatorStarted)return;
 simulatorStarted=true;
 build();renderHistory();render();
 if(boardView){
 liveReadings();
 const resetView=msg=>()=>{stopClock();s=fresh();logs=[];$('brief').value=s.brief;cards();renderHistory();update(msg)};
 document.title='RouteLab · 项目分工台';
 $('reset').lastChild.textContent='恢复本次分工';
 $('reset').onclick=resetView('已恢复本次分工');
 document.querySelector('.subtitle').textContent='分工快照生成于 '+boardView.time+' · 刷新可读取最新分工，页面调整只用于本次模拟。';
 document.querySelector('footer').textContent='本地分工预览 · 消耗按模拟参数预测 · 页面调整不影响真实账户或插件配置';
 if(boardView.local){
   document.title='RouteLab · 本机调度台';
   document.querySelector('.subtitle').textContent='重新运行本机匹配可刷新采集数据，页面改动仅供试算。';
   $('reset').lastChild.textContent='恢复本机快照';
   $('reset').onclick=resetView('已恢复本机快照');
 }
 if(s.telemetry){
  setInterval(freshness,1000);
  $('local').textContent='查看本机检测';
  $('local').onclick=()=>{$('detected').querySelector('details').open=true;$('detected').scrollIntoView({block:'center'})};
 }
}
}
function showSnapshot(){
 const plan=boardView.finalPlan,bar=$('board-bar'),toggle=$('board-toggle'),original=$('board-original');
 bar.hidden=false;
 if(!plan){
  bar.className='wrap legacy';$('board-note').textContent='旧格式快照，仅供试算';toggle.hidden=true;
  return startSimulator();
 }
 const {total,runnableThisRound,pausedHard,waitingDependency}=plan.summary;
 original.innerHTML='<h1>终局分工计划</h1><p>'+esc(boardView.time)+' · '+esc(boardView.planId)+'</p>'+
  '<p>本轮可执行 '+runnableThisRound+'/'+total+' · 暂停 '+pausedHard+' · 等待依赖 '+waitingDependency+(boardView.needsClarification?' · 仍需澄清':'')+'</p>'+
  plan.items.map(t=>{
   const f=t.final,why=f.reasonCode?RouteLabReasonCatalog.resolveReason(f.reasonCode,f):null;
   return '<article data-task="'+t.task+'"><b>'+esc(t.task+'. '+t.role+' · '+t.level+' → '+t.assigned)+'</b><small>'+
    esc(why?why.message:[f.assignedModel,f.effort,t.tokens+' Token'].filter(Boolean).join(' · '))+'</small></article>';
  }).join('');
 function display(sim){
  $('simulator').hidden=!sim;document.querySelector('header').hidden=!sim;document.querySelector('footer').hidden=!sim;
  original.hidden=sim;
  $('board-note').textContent=sim?'仅模拟试算，不改变原终局计划':'RouteLab · 原终局计划（只读）';
  toggle.textContent=sim?'返回原终局计划':'进入模拟试算（What-If）';
  if(sim)startSimulator();else if(simulatorStarted)stopClock();
  toggle.onclick=()=>display(!sim);
 }
 display(false);
}
if(boardView?.planId)showSnapshot();else startSimulator();
