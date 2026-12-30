'use strict';
const R=require('./router.js'),A=require('./adapters.cjs'),T=require('./telemetry.cjs'),MF=require('./model-filter.cjs');
const {quotaFreshness,TELEMETRY_FRESH_MS}=require('./freshness.cjs');
function statusState(t,profile,env,nowMs){
 const s=R.init();
 if(profile&&typeof profile==='object'&&profile.pools)Object.assign(s,R.copy(profile));
 if(t)T.apply(s,t,{strict:true,profile,env,nowMs});
 return s;
}
function reason(id,raw,blockers){
 const first=blockers[0];
 if(first==='unverified'&&['dsh','mcode'].includes(id))return '尚未确认登录。请在外部终端核验登录，再在启动实验台的环境设置 ROUTELAB_'+id.toUpperCase()+'_LOGIN_CONFIRMED=1。';
 if(first==='auth_http_error')return 'HTTP '+raw.httpStatus+' · 请核对账户与访问权限';
 return ({partner_disabled:'未开启独立 Partner 池，当前不可执行',missing:'未检测到适配器，当前不可执行',unscanned:'尚未探测',probe_only:'仅探测，不可派单',
  native_module_mismatch:'包装器使用当前 Node，原生模块 ABI 不兼容。请使用兼容的 Node 重启。',
  probe_timeout:'探针超时，请重新探测',launch_failed:'探针启动失败，请核对 CLI 路径',
  login_required:'CLI 报告尚未登录，请在外部终端完成登录',stale:'上次读数已过期，请重新探测',
  budget_group_frozen:'共享预算组已冻结',group_exhausted:'共享预算组已耗尽',blocked:'上次用量待核对',
  pool_busy:'其他任务正在使用此订阅',no_models:'没有通过准入的模型',unavailable:'本次不可执行',
  quota_exhausted:'当前额度已用尽',wallet_empty:'账户余额已耗尽',not_configured:'未配置可用的 API 预算或价格',
  disabled:'配置已停用',no_key:'未提供独立 API Key'})[first]??(first?'本次不可执行':'已通过资源准入');
}
// The supplied pool already carries the profile, protocol and model-directory filters.
// Neither the ledger snapshot nor the caller's simulator state is mutated.
function evaluatePoolEligibility({poolId:id,telemetry:t,ledgerView:shared={},profile,env=process.env,nowMs=Date.now(),
 adapter=A.get(id),pool,limits={},cost=0,profileCents=limits.apiCents??0,avoid=false}){
 const partner=id==='agyPartner',raw=t?.[partner?'agy':id]??{};
 const r={...(pool??statusState(t,profile,env,nowMs).pools[id]??{})};
 const detected=raw.detected??Boolean(t&&raw.state&&!['missing','noKey'].includes(raw.state));
 const enabled=(!partner||env.ROUTELAB_AGY_PARTNER==='1')&&adapter?.admissionMode!=='probe_only';
 const windows=partner?MF.partnerWindowsOf(t):raw.windows??[];
 const freshness=quotaFreshness(t?.at,windows,nowMs);
 const vendorQuota={...freshness,windows:windows.map(({minutes,remaining,reset})=>({minutes,remaining,reset,...freshness})),...(id==='ds'?{cents:raw.cents??null}:{})};
 const gid=shared.poolGroups?.[id]??adapter?.budgetGroupId,bg=shared.budgetGroups?.[gid],win=shared.pools?.[id];
 const left=k=>{
  const pVal=win?(win.remaining?.[k]===undefined?0:win.remaining[k]):(shared.pools?0:null);
  const gVal=bg?.remaining?.[k]??null;
  if(pVal===null)return gVal;
  if(gVal===null)return pVal;
  return Math.min(pVal,gVal);
 };
 const remaining={calls:left('calls'),tokens:left('tokens')};
 const auth=T.probeDetails({...raw,quotaMode:adapter?.quotaMode}),blockers=[];
 r.models=(r.models??[]).filter(x=>R.slug(x)&&raw.models?.includes(x));
 const block=code=>{if(!blockers.includes(code))blockers.push(code)};
 if(partner&&!enabled)block('partner_disabled');
 else if(!t)block('unscanned');
 else if(!detected)block(id==='ds'?'no_key':'missing');
 else if(!enabled)block('probe_only');
 else{
  if(auth.runtimeError)block(auth.runtimeError);
  if(['unverified','auth_http_error','login_required'].includes(auth.loginState))block(auth.loginState);
  if(freshness.isStale)block('stale');
  if(bg?.frozen||shared.blockedGroups?.includes(gid))block('budget_group_frozen');
  if(bg?.exhausted)block('group_exhausted');
  if(shared.blocked?.includes(id))block('blocked');
  if(id!=='ds'&&shared.inFlight?.includes(id))block('pool_busy');
  if(!adapter||avoid||raw.state!=='ok'||raw.capabilities?.structured===false)block('unavailable');
  if(!r.models.length)block('no_models');
  if(windows.some(w=>w.remaining<=0))block('quota_exhausted');
  if(id==='agy'||partner){
   if(!raw.capabilities?.model||!raw.capabilities.structured||!r.models.every(m=>partner?/^(claude|gpt)[- .]/i.test(m):R.gemini(m)))block('unavailable');
  }
  if(!r.enabled)block('disabled');
 }
 let localLedger=null;
 if(adapter?.quotaMode==='ledger'){
  const cap=win?.limits?.tokens??shared.limits?.tokens??null,used=(win?.spent?.tokens??0)+(win?.held?.tokens??0);
  const pct=cap==null?null:Math.max(0,Math.ceil((cap-used)/Math.max(1,cap)*100));
  localLedger={pct,used,cap};r.left=r.week=pct??0;r.used=win?.spent?.tokens??0;
  if(win?.until)r.minutes=Math.min(300,Math.max(1,Math.ceil((Date.parse(win.until)-nowMs)/60000)));
  if(r.walletVerified&&r.walletCents<=0)block('wallet_empty');
  if(pct===0)block('quota_exhausted');
 }
 if(id==='ds'){
  r.cash=Math.max(0,Math.min((r.cash??0)-(shared.held?.apiCents??0),Math.min(limits.apiCents??0,profileCents)-cost,shared.remaining?.apiCents??0));
  r.models=r.models.filter(R.dsModel);
  const price=r.pricing;
  if(!r.models.length||!r.cash||!profile||!env.DEEPSEEK_API_KEY?.trim()||!price||
   ![price.hit,price.miss,price.output].every(v=>Number.isFinite(v)&&Math.round(v*10000)/10000===v)||
   price.hit<0||price.hit>price.miss||price.miss<=0||price.output<=0)block('not_configured');
 }
 let learnedQuota=null;
 if(adapter?.kind==='subscription'&&adapter?.quotaMode==='live'){
  const est=shared.poolQuotaEstimates?.[id]??null;
  learnedQuota=est?{...est}:{est5hTok:null,est7dTok:null,est5hRange:null,est7dRange:null,pct5hPer10k:null,pct7dPer10k:null,samples:0,samples5h:0,samples7d:0,families:{}};
 }
 r.enabled=Boolean(r.enabled&&!blockers.length);
 if(!blockers.length&&[remaining.calls,remaining.tokens,shared.global?.remaining?.calls,shared.global?.remaining?.tokens].includes(0))block('quota_exhausted');
 return {id,adapterId:adapter?.adapterId??id,budgetGroupId:gid,parentPoolId:partner?'agy':null,name:adapter?.name??id,
  enabled,detected,eligible:!blockers.length,blockers,message:reason(id,raw,blockers),pool:r,remaining,localLedger,learnedQuota,vendorQuota,
  version:raw.version??null,cliReady:raw.cliReady??null,...auth};
}
function modelEffortsOf(adapter,id,families,standbyFamilies,telemetry,poolModels){
 if(!adapter?.efforts?.length)return {};
 const tel=telemetry?.[id==='agyPartner'?'agy':id];
 const catalog=Array.isArray(tel?.modelCatalog)?tel.modelCatalog:[];
 let reg=null;
 try{reg=MF.loadModelRegistry()}catch{}
 const out={};
 const allFams=[...families,...standbyFamilies];
 for(const modelId of poolModels){
  const fam=allFams.find(f=>f.rawIds?.includes(modelId)||f.defaultSlug===modelId||f.familyId===modelId);
  const regFam=reg?.families?.[fam?.familyId??modelId];
  if(fam?.slugEncodedEffort||regFam?.slugEncodedEffort)continue;
  let allowed=Array.isArray(fam?.efforts)&&fam.efforts.length?fam.efforts:
   (Array.isArray(regFam?.efforts)&&regFam.efforts.length?regFam.efforts:[...adapter.efforts]);
  allowed=allowed.filter(e=>adapter.efforts.includes(e));
  const entry=catalog.find(x=>x.id===modelId);
  if(entry?.supportedEfforts?.length)allowed=allowed.filter(e=>entry.supportedEfforts.includes(e));
  if(id==='mcode'&&/^MiniMax-M(?:3|2\.7(?:-highspeed)?)$/i.test(modelId))allowed=[];
  if(id==='codex')allowed=allowed.filter(e=>['low','medium','high'].includes(e)||((e==='xhigh'||e==='max')&&/^gpt-6/i.test(modelId))||(e==='ultra'&&/^gpt-(?:6\.[1-9]|[7-9])/i.test(modelId)));
  const unique=[...new Set(allowed)];
  if(unique.length>1)out[modelId]=unique;
 }
 return out;
}
function buildPoolStatusSnapshot({telemetry,ledgerView,profile,env=process.env,nowMs=Date.now(),state,limits,profileCents}){
 const s=state??statusState(telemetry,profile,env,nowMs);
 const adapters=A.all(),pools={};
 const snapshot=telemetry?require('./routing-kernel.cjs').dispatchSnapshot({telemetry,ledgerView,nowMs,
  enabledPools:new Set(adapters.filter(a=>s.pools[a.id]?.enabled).map(a=>a.id))}):null;
 for(const adapter of adapters){
  const {id}=adapter;
  const {pool,...item}=evaluatePoolEligibility({poolId:id,adapter,telemetry,ledgerView,profile,env,nowMs,pool:s.pools[id]??{},limits,profileCents});
  const families=snapshot?.pools?.[id]?.activeFamilies??[];
  const models=pool.models.filter(m=>families.some(f=>f.rawIds?.includes(m)||f.defaultSlug===m||f.familyId===m));
  // Standby (legacy) families still exist upstream but are not auto-recommended.
  // Surface them separately so the workbench can list every model the CLI reports,
  // while routing keeps recommending active families only.
  const standbyFamilies=snapshot?.pools?.[id]?.standbyFamilies??[];
  const standbyModels=[...new Set(standbyFamilies.flatMap(f=>(f.rawIds?.length?f.rawIds:[f.defaultSlug]).filter(Boolean)))]
   .filter(m=>pool.models.includes(m)&&!models.includes(m));
  const modelEfforts=modelEffortsOf(adapter,id,families,standbyFamilies,telemetry,[...models,...standbyModels]);
  if(!models.length&&item.eligible){
   item.eligible=false;item.blockers.push('no_models');item.message=reason(id,{},item.blockers);
  }
  pools[id]={...item,models,modelCount:models.length,standbyModels,modelEfforts};
 }
 for(const [id,name,key] of [['ollama','Ollama','ollama'],['lmstudio','LM Studio','lms']]){
  const models=telemetry?.[id]?.models??telemetry?.localModels?.[key]??[];
  if(!models.length)continue;
  pools[id]={id,name,models:[],modelCount:0,detected:true,enabled:false,eligible:false,blockers:['no_local_executor'],
   vendorQuota:{...quotaFreshness(telemetry.at,[],nowMs),windows:[]},message:'检测到 '+models.length+' 个本地模型，尚无受控执行器，当前不可执行'};
 }
 return pools;
}
module.exports={TELEMETRY_FRESH_MS,evaluatePoolEligibility,buildPoolStatusSnapshot};
