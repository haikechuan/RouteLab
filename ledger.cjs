'use strict';
// Append-only local journal. Atomic create-if-absent of the next event is the
// compare-and-swap. No process owns a filesystem lock while a provider runs.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {randomUUID,createHash}=require('node:crypto');
const {rootOf,validPlanId}=require('./approve.cjs');
const A=require('./adapters.cjs');
const PERIOD=300*60000, units=['calls','tokens','apiCents'];
const LEVELS=['easy','normal','hard'];
const OVERRIDES=['borderline','exhaustion'];
const USAGE_SOURCES=Object.freeze(['official_receipt','verified_bill','manual_estimate','unknown']);
const LEARNABLE_SOURCES=new Set(['official_receipt','verified_bill']);
const CONFIRMED_SOURCES=new Set(['official_receipt','verified_bill','manual_estimate']);
function codedError(message,code){
 const err=Error(message);err.code=code;return err;
}
const validPool=pool=>!A.isForbiddenKey(pool)&&(A.has(pool)||A.validSlug(pool));
const validId=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}:[1-9]\d?:[1-9]\d?$/;
const ROLE_GROUPS=Object.freeze(['coding_exec','arch_review','docs_light']);
const QUALITY_SIGNAL_SOURCES=Object.freeze(['p2_review','p3_acceptance','explicit_quality']);
const QUALITY_SIGNAL_SET=new Set(QUALITY_SIGNAL_SOURCES);
const FAULT_KINDS=Object.freeze(['model_quality','adapter_fault']);
const FAULT_KIND_SET=new Set(FAULT_KINDS);
const CANARY_GRADUATION_CALLS=3;
const CANARY_TRIP_FAULTS=2;
const DRIFT_WINDOW_SIZE=8;
const DRIFT_RESIDUAL_THRESHOLD=-0.18;
const DRIFT_COOLDOWN_MS=24*60*60*1000;
const ALL_EFFORTS_V2=Object.freeze(['off','minimal','low','medium','high','xhigh','max','ultra']);
const REWORK_ESTIMATORS=Object.freeze(['utf8_bytes_div_3_payload_delta']);
const round4=n=>Math.round(n*10000)/10000;
const envSlug=id=>id.toUpperCase().replace(/[^A-Z0-9]/g,'_');
const getOrSet=(map,key,make)=>{if(!map.has(key))map.set(key,make());return map.get(key)};
function assertCallId(id,msg){
 if(typeof id!=='string'||A.isForbiddenKey(id)||!validId.test(id))
  throw codedError(msg,A.isForbiddenKey(id)?'FORBIDDEN_KEY':'INVALID_CALL_ID');
}
function assertPool(pool,optional=false){
 if(optional&&pool===undefined)return;
 if(typeof pool!=='string'||A.isForbiddenKey(pool)||!validPool(pool))
  throw codedError('无效逻辑池编号。',A.isForbiddenKey(pool)?'FORBIDDEN_KEY':'INVALID_POOL');
}
function assertFamily(familyId,model,pool){
 const norm=normalizeFamilyId(familyId??model,pool);
 if(!norm)throw codedError('无效模型族编号。',A.isForbiddenKey(familyId??model)?'FORBIDDEN_KEY':'INVALID_FAMILY_ID');
 return norm;
}
function bucketQualityEvents(qualityEvents,keyFn){
 const buckets=new Map();
 for(const ev of qualityEvents){
  if(!QUALITY_SIGNAL_SET.has(ev.signalSource)||ev.faultKind==='adapter_fault')continue;
  const key=keyFn(ev);
  if(key===null)continue;
  getOrSet(buckets,key,()=>[]).push(ev);
 }
 return buckets;
}
function roleToGroup(role){
 if(['architecture','review','proposal','acceptance'].includes(role))return 'arch_review';
 if(role==='docs')return 'docs_light';
 return 'coding_exec';
}
function normalizeFamilyId(modelOrFamily,pool){
 if(typeof modelOrFamily!=='string')return null;
 const raw=modelOrFamily.trim();
 if(!raw||A.isForbiddenKey(raw))return null;
 const encoded=pool==='agy'||pool==='agyPartner'||(!pool&&/^(gemini|claude)[-.]/i.test(raw));
 const stripped=encoded?require('./model-filter.cjs').parseAgyModelId(raw).familyId:raw;
 return SAFE_META_VAL(stripped)?stripped:null;
}
function trimmedMedian7(values){
 const nums=(Array.isArray(values)?values:[]).filter(v=>typeof v==='number'&&Number.isFinite(v)&&v>=0).slice(-7);
 if(!nums.length)return null;
 const sorted=nums.slice().sort((a,b)=>a-b);
 const core=sorted.length>=3?sorted.slice(1,-1):sorted;
 const mid=Math.floor(core.length/2);
 const med=core.length%2===1?core[mid]:(core[mid-1]+core[mid])/2;
 return round4(med);
}
function buildAbilityResiduals(qualityEvents){
 const buckets=bucketQualityEvents(qualityEvents,ev=>
  (A.isForbiddenKey(ev.familyId)||!ROLE_GROUPS.includes(ev.roleGroup))?null:ev.familyId+'|'+ev.roleGroup);
 const abilityResidualsMap=new Map();
 const detailsMap=new Map();
 for(const [key,all] of buckets){
  const list=all.slice(-20);
  const n=list.length;
  let resSum=0,passCount=0;
  for(const ev of list){
   const actual=ev.passed?1:0;
   passCount+=actual;
   resSum+=(actual-ev.priorPassProb);
  }
  const meanResidual=resSum/n;
  const weight=Math.min(0.40,n/(n+6));
  const shrunkResidual=round4(Math.max(-0.25,Math.min(0.15,weight*meanResidual)));
  abilityResidualsMap.set(key,shrunkResidual);
  detailsMap.set(key,{
   samples:n,
   meanResidual:round4(meanResidual),
   weight:round4(weight),
   shrunkResidual,
   passRate:round4(passCount/n),
   lastAt:list[n-1].at
  });
 }
 return {
  abilityResiduals:Object.fromEntries(abilityResidualsMap),
  abilityResidualDetails:Object.fromEntries(detailsMap)
 };
}
function buildDriftBreaker(qualityEvents,now){
 const buckets=bucketQualityEvents(qualityEvents,ev=>A.isForbiddenKey(ev.familyId)?null:ev.familyId);
 const degradedFamilies=[];
 const breakerMap=new Map();
 for(const [familyId,all] of buckets){
  const window=all.slice(-DRIFT_WINDOW_SIZE);
  const n=window.length;
  let resSum=0;
  for(const ev of window)resSum+=((ev.passed?1:0)-ev.priorPassProb);
  const meanRes=n?resSum/n:0;
  const triggered=n>=DRIFT_WINDOW_SIZE&&meanRes<DRIFT_RESIDUAL_THRESHOLD;
  const triggeredAt=triggered?window[n-1].at:null;
  const untilMs=triggered?triggeredAt+DRIFT_COOLDOWN_MS:null;
  const degraded=Boolean(triggered&&now<untilMs);
  if(degraded)degradedFamilies.push(familyId);
  breakerMap.set(familyId,{
   degraded,
   samples:n,
   recent8MeanResidual:round4(meanRes),
   triggeredAt:triggeredAt?new Date(triggeredAt).toISOString():null,
   until:untilMs?new Date(untilMs).toISOString():null
  });
 }
 return {degradedFamilies,driftBreaker:Object.fromEntries(breakerMap)};
}
function buildCanaryStats(records,qualityEvents){
 // Join before counting. Late reviews do not move a call in the fault history.
 const calls=new Map();
 for(const r of records.values()){
  if(r.state!=='confirmed'||!LEARNABLE_SOURCES.has(r.usageSource))continue;
  const family=normalizeFamilyId(r.familyId??r.model,r.pool);
  if(family)calls.set(r.id,{family,seq:r.settledSeq,confirmed:true});
 }
 for(const ev of qualityEvents){
  const call=getOrSet(calls,ev.id,()=>({family:ev.familyId,seq:ev.seq}));
  call.fault=ev.faultKind==='adapter_fault';
  call.passed=!call.fault&&ev.passed;
 }
 const stats=new Map();
 for(const call of [...calls.values()].sort((a,b)=>a.seq-b.seq)){
  const row=getOrSet(stats,call.family,()=>({confirmedCalls:0,qualityPasses:0,adapterFaults:0,consecutiveFaults:0}));
  if(call.confirmed)row.confirmedCalls++;
  if(call.passed)row.qualityPasses++;
  if(call.fault){
   row.adapterFaults++;
   row.consecutiveFaults++;
  }else if(call.confirmed||call.passed)row.consecutiveFaults=0;
 }
 for(const row of stats.values()){
  row.canaryTripped=row.consecutiveFaults>=CANARY_TRIP_FAULTS;
  row.graduated=!row.canaryTripped&&row.confirmedCalls>=CANARY_GRADUATION_CALLS;
 }
 return Object.fromEntries(stats);
}
// Keep the raw event for audit. A small denominator amplifies unrelated
// window changes, and a clipped value is not a measured rate.
const QUOTA_RATE_CAP=1000;
function addQuotaBurnSample(bucket,sp){
 if(sp.isolatedCalls!==1||sp.crossedReset!==false||!integer(sp.tokens)||sp.tokens<500)return;
 const usable=n=>Number.isFinite(n)&&n>=0&&n<QUOTA_RATE_CAP;
 if(usable(sp.pct5hPer10k))bucket.s5.push(sp.pct5hPer10k);
 if(usable(sp.pct7dPer10k))bucket.s7.push(sp.pct7dPer10k);
}
const isLiveSubPool=id=>{const a=A.get(id);return Boolean(a&&a.kind==='subscription'&&a.quotaMode==='live')};
const isLedgerPool=id=>A.get(id)?.quotaMode==='ledger';
const estimateWindowTokens=pctPer10k=>typeof pctPer10k==='number'&&Number.isFinite(pctPer10k)&&pctPer10k>0
 ?Math.round((100/pctPer10k)*10000):null;
function buildQuotaBurnMedians(quotaSamples){
 const buckets=new Map();
 for(const sp of quotaSamples){
  if(A.isForbiddenKey(sp.pool)||A.isForbiddenKey(sp.familyId))continue;
  const b=getOrSet(buckets,sp.pool+'|'+sp.familyId,()=>({s5:[],s7:[]}));
  addQuotaBurnSample(b,sp);
 }
 const observed=new Map(),routing=new Map();
 for(const [key,b] of buckets){
  const pct5hPer10k=trimmedMedian7(b.s5);
  const pct7dPer10k=trimmedMedian7(b.s7);
  if(pct5hPer10k===null&&pct7dPer10k===null)continue;
  const samples=Math.min(7,Math.max(b.s5.length,b.s7.length));
  observed.set(key,{pct5hPer10k,pct7dPer10k,samples});
  // Three observations are needed to trim one outlier on either side.
  // A sparse window keeps its own model prior, independently of the other.
  if(samples>=3)routing.set(key,{
   pct5hPer10k:b.s5.length>=3?pct5hPer10k:null,
   pct7dPer10k:b.s7.length>=3?pct7dPer10k:null,
   samples
  });
 }
 return {quotaBurnMedians:Object.fromEntries(observed),routingQuotaBurnMedians:Object.fromEntries(routing)};
}
function buildPoolQuotaEstimates(quotaSamples){
 const buckets=new Map();
 for(const sp of quotaSamples){
  if(A.isForbiddenKey(sp.pool)||A.isForbiddenKey(sp.familyId))continue;
  const b=getOrSet(buckets,sp.pool+'|'+sp.familyId,()=>({pool:sp.pool,familyId:sp.familyId,s5:[],s7:[]}));
  addQuotaBurnSample(b,sp);
 }
 const byPool=new Map();
 for(const b of buckets.values()){
  const samples5h=b.s5.length,samples7d=b.s7.length,samples=Math.max(samples5h,samples7d);
  if(!samples)continue;
  const pct5hPer10k=samples5h>=3?trimmedMedian7(b.s5):null;
  const pct7dPer10k=samples7d>=3?trimmedMedian7(b.s7):null;
  const est5hTok=estimateWindowTokens(pct5hPer10k);
  const est7dTok=estimateWindowTokens(pct7dPer10k);
  const list=getOrSet(byPool,b.pool,()=>[]);
  list.push({familyId:b.familyId,samples,samples5h,samples7d,pct5hPer10k,pct7dPer10k,est5hTok,est7dTok});
 }
 const out=new Map();
 for(const [pool,list] of byPool){
  const samples5h=Math.max(0,...list.map(f=>f.samples5h));
  const samples7d=Math.max(0,...list.map(f=>f.samples7d));
  const samples=Math.max(samples5h,samples7d);
  const f5=list.filter(f=>f.est5hTok!==null).sort((a,b)=>b.samples5h-a.samples5h||a.familyId.localeCompare(b.familyId));
  const f7=list.filter(f=>f.est7dTok!==null).sort((a,b)=>b.samples7d-a.samples7d||a.familyId.localeCompare(b.familyId));
  const v5=f5.map(f=>f.est5hTok),v7=f7.map(f=>f.est7dTok);
  const families=Object.fromEntries(list.map(f=>[f.familyId,{
   samples:f.samples,samples5h:f.samples5h,samples7d:f.samples7d,
   pct5hPer10k:f.pct5hPer10k,pct7dPer10k:f.pct7dPer10k,
   est5hTok:f.est5hTok,est7dTok:f.est7dTok
  }]));
  out.set(pool,{
   est5hTok:f5.length?f5[0].est5hTok:null,
   est7dTok:f7.length?f7[0].est7dTok:null,
   est5hRange:v5.length?[Math.min(...v5),Math.max(...v5)]:null,
   est7dRange:v7.length?[Math.min(...v7),Math.max(...v7)]:null,
   pct5hPer10k:f5.length?f5[0].pct5hPer10k:null,
   pct7dPer10k:f7.length?f7[0].pct7dPer10k:null,
   samples,samples5h,samples7d,families
  });
 }
 return Object.fromEntries(out);
}
const GROUP_KEYS=['maxCalls','maxTokens'];
function validateGroupLimits(cfg){
 if(!keys(cfg,GROUP_KEYS))throw Error('无效预算组配额。');
 const {maxCalls,maxTokens}=cfg;
 if(maxCalls!==null&&!integer(maxCalls,10000))throw Error('无效预算组调用上限。');
 if(maxTokens!==null&&!integer(maxTokens,1e9))throw Error('无效预算组 Token 上限。');
 return {maxCalls,maxTokens};
}
const tighterGroupLimits=(a,b)=>({
 maxCalls:tighterLimit(a?.maxCalls??null,b?.maxCalls??null),
 maxTokens:tighterLimit(a?.maxTokens??null,b?.maxTokens??null)
});
function parseGroupEnvVal(raw,max){
 if(raw===undefined)return undefined;
 if(raw==='null')return null;
 if(typeof raw!=='string'||!/^(0|[1-9]\d*)$/.test(raw))throw Error('无效预算组环境变量配额。');
 const n=Number(raw);
 if(!integer(n,max))throw Error('无效预算组环境变量配额。');
 return n;
}
function entriesOf(src){
 if(!src)return [];
 if(src instanceof Map)return [...src.entries()];
 if(typeof src==='object'&&!Array.isArray(src))return Object.keys(src).map(k=>[k,src[k]]);
 throw Error('无效映射配置。');
}
const hash=raw=>createHash('sha256').update(raw).digest('hex');
const terminal=r=>['confirmed','not_submitted'].includes(r.state);
const zero=()=>({calls:0,tokens:0,apiCents:0});
const integer=(n,max=1e12)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
const corrupt=()=>{throw codedError('共享账本异常，已停止派单。请保留原目录并核对记录。','LEDGER_CORRUPT')};
const eventFileName=i=>String(i).padStart(9,'0');
const keys=(obj,list)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&
 Object.keys(obj).length===list.length&&list.every(k=>Object.hasOwn(obj,k));
const allowedKeys=(obj,req,opt=[])=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&
 req.every(k=>Object.hasOwn(obj,k))&&Object.keys(obj).every(k=>req.includes(k)||opt.includes(k));
function home(){
 // Continue using a pre-beta Windows journal without creating one on an arbitrary drive.
 const legacy='D:\\App-Data\\RouteLab';
 const dir=process.env.ROUTELAB_HOME??(process.platform==='win32'&&fs.existsSync(path.join(legacy,'ledger'))
  ?legacy:path.join(os.homedir(),'.routelab'));
 if(!path.isAbsolute(dir)||/^[\\/]{2}/.test(dir)||path.parse(dir).root===path.resolve(dir))throw Error('需要本地独立数据目录。');
 return path.resolve(dir);
}
function ensure(dir,create){
 if(!path.isAbsolute(dir)||/^[\\/]{2}/.test(dir)||path.parse(dir).root===path.resolve(dir))throw Error('数据目录无效。');
 const target=path.resolve(dir),chain=[];
 for(let d=target;d!==path.dirname(d);d=path.dirname(d))chain.push(d);
 for(const d of chain.reverse()){
  let st=fs.lstatSync(d,{throwIfNoEntry:false});
  if(!st){
   if(!create)return false;
   try{fs.mkdirSync(d,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
   st=fs.lstatSync(d);
  }
  if(d!==target&&st.isSymbolicLink()&&process.platform==='darwin'&&['/var','/tmp'].includes(d)&&fs.realpathSync(d)==='/private'+d)continue;
  if(!st.isDirectory()||st.isSymbolicLink())corrupt();
 }
 return rootOf(target);
}
function caps(env=process.env){
 return {calls:Number(env.ROUTELAB_SHARED_CALLS??4),tokens:Number(env.ROUTELAB_SHARED_TOKENS??80000),
  apiCents:Number(env.ROUTELAB_SHARED_API_CENTS??0)};
}
// A null component has no cross-plan ceiling. Pool defaults never inherit a total.
const defaults=caps({});
const totalUnits=['calls','tokens'];
const tighterLimit=(x,y)=>x==null?y:y==null?x:Math.min(x,y);
function totalCaps(a,b){
 return {calls:tighterLimit(a?.calls,b.calls),tokens:tighterLimit(a?.tokens,b.tokens)};
}
function parsePoolEnvCap(raw,max){
 if(raw===undefined)return undefined;
 if(raw==='null')return null;
 const n=Number(raw);
 return Number.isSafeInteger(n)&&n>=0&&n<=max?n:undefined;
}
function poolCap(id,baseLimits,env=process.env){
 if(typeof id!=='string'||A.isForbiddenKey(id))throw codedError('无效逻辑池编号。','FORBIDDEN_KEY');
 const slug=envSlug(id);
 const liveSub=isLiveSubPool(id),ledger=isLedgerPool(id);
 const defaultCalls=liveSub||ledger?null:baseLimits.calls;
 const defaultTokens=liveSub?null:baseLimits.tokens;
 const parsedCalls=parsePoolEnvCap(env['ROUTELAB_'+slug+'_CALLS']??env.ROUTELAB_POOL_CALLS,10000);
 const calls=parsedCalls!==undefined?parsedCalls:defaultCalls;
 const parsedTok=parsePoolEnvCap(env['ROUTELAB_'+slug+'_TOKENS']??env.ROUTELAB_POOL_TOKENS??env.ROUTELAB_AGENT_WINDOW_TOKENS,1e9);
 const tokens=parsedTok!==undefined?parsedTok:defaultTokens;
 return {calls,tokens,apiCents:id==='ds'?baseLimits.apiCents:0};
}
function validCaps(x){
 return keys(x,units)&&integer(x.calls,10000)&&integer(x.tokens,1e9)&&integer(x.apiCents,1e7);
}
function validPoolCaps(x){
 return keys(x,units)&&(x.calls===null||integer(x.calls,10000))&&(x.tokens===null||integer(x.tokens,1e9))&&integer(x.apiCents,1e7);
}
function live(pid){
 try{process.kill(pid,0);return true}catch(e){return e.code!=='ESRCH'}
}
function inferLevel(r){
 if(r.level&&LEVELS.includes(r.level))return r.level;
 const e=r.estimate??r.tokens;
 return e<=3500?'easy':e<=20000?'normal':'hard';
}
function quantile(sorted,q){
 if(!sorted.length)return 0;
 if(sorted.length===1)return sorted[0];
 const idx=(sorted.length-1)*q,lo=Math.floor(idx),hi=Math.ceil(idx);
 return Math.round(sorted[lo]+(sorted[hi]-sorted[lo])*(idx-lo));
}
function buildMemory(records){
 const buckets=new Map();
 const settled=[...records.values()].filter(r=>r.state==='confirmed'&&r.tokens>0&&LEARNABLE_SOURCES.has(r.usageSource))
  .sort((a,b)=>(a.settledAt??a.at)-(b.settledAt??b.at));
 for(const r of settled){
  if(A.isForbiddenKey(r.pool))continue;
  getOrSet(buckets,r.pool+':'+inferLevel(r),()=>[]).push(r.tokens);
 }
 const outMap=new Map();
 for(const [key,allVals] of buckets){
  const vals=allVals.slice(-20),n=vals.length;
  let wSum=0,meanSum=0;
  for(let i=0;i<n;i++){
   const w=Math.pow(0.85,n-1-i);
   wSum+=w;meanSum+=w*vals[i];
  }
  const weightedMean=Math.round(meanSum/wSum);
  let varSum=0;
  for(let i=0;i<n;i++){
   const w=Math.pow(0.85,n-1-i),diff=vals[i]-weightedMean;
   varSum+=w*diff*diff;
  }
  const weightedStd=Math.round(Math.sqrt(varSum/wSum));
  const sorted=vals.slice().sort((a,b)=>a-b);
  outMap.set(key,{
   samples:n,last:vals[n-1],min:sorted[0],max:sorted[n-1],
   weightedMean,weightedStd,
   p25:quantile(sorted,0.25),p50:quantile(sorted,0.5),p85:quantile(sorted,0.85)
  });
 }
 return Object.fromEntries(outMap);
}
const SAFE_META_VAL=v=>typeof v==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,63}$/.test(v)&&!A.isForbiddenKey(v);
const ROLE_5D=['proposal','review','implementation','acceptance','general'];
const DIFF_5D=['low','medium','high'];
const EFFORT_5D=['off','low','medium','high','xhigh'];
const EWMA_ALPHA=0.35;
function buildMemory5D(records){
 const buckets=new Map();
 const push=(key,inp,out,tot)=>getOrSet(buckets,key,()=>[]).push({inp,out,tot});
 const settled=[...records.values()]
  .filter(r=>r.state==='confirmed'&&r.tokens>0&&LEARNABLE_SOURCES.has(r.usageSource)&&
   r.model&&r.role&&r.difficulty&&r.reasoningEffort)
  .sort((a,b)=>(a.settledAt??a.at)-(b.settledAt??b.at));
 for(const r of settled){
  if(A.isForbiddenKey(r.pool))continue;
  const adapterId=r.adapterId??A.identityOf(r.pool).adapterId;
  if(A.isForbiddenKey(adapterId)||A.isForbiddenKey(r.model)||A.isForbiddenKey(r.role))continue;
  const hasSplit=Number.isSafeInteger(r.inputTokens)&&Number.isSafeInteger(r.outputTokens);
  const inp=hasSplit?r.inputTokens:Math.round(r.tokens*0.25);
  const out=hasSplit?r.outputTokens:Math.max(0,r.tokens-inp);
  const tot=r.tokens;
  push([adapterId,r.model,r.role,r.difficulty,r.reasoningEffort].join('|'),inp,out,tot);
  push([adapterId,'*',r.role,r.difficulty,r.reasoningEffort].join('|'),inp,out,tot);
  push([adapterId,'*',r.role,'*',r.reasoningEffort].join('|'),inp,out,tot);
 }
 const outMap=new Map();
 for(const [key,allVals] of buckets){
  const vals=allVals.slice(-20),n=vals.length;
  let ewmaInput=vals[0].inp,ewmaOutput=vals[0].out,ewmaTotal=vals[0].tot;
  for(let i=1;i<n;i++){
   ewmaInput=EWMA_ALPHA*vals[i].inp+(1-EWMA_ALPHA)*ewmaInput;
   ewmaOutput=EWMA_ALPHA*vals[i].out+(1-EWMA_ALPHA)*ewmaOutput;
   ewmaTotal=EWMA_ALPHA*vals[i].tot+(1-EWMA_ALPHA)*ewmaTotal;
  }
  const last=vals[n-1];
  outMap.set(key,{
   samples:n,
   ewmaInput:Math.round(ewmaInput),
   ewmaOutput:Math.round(ewmaOutput),
   ewmaTotal:Math.round(ewmaTotal),
   lastInput:last.inp,
   lastOutput:last.out,
   lastTotal:last.tot
  });
 }
 return Object.fromEntries(outMap);
}
function estimateBand(memory,pool,level,staticPrior,floor=0){
 if(typeof pool!=='string'||A.isForbiddenKey(pool))throw codedError('无效逻辑池编号。','FORBIDDEN_KEY');
 const prior=Math.max(500,Math.round(staticPrior||500));
 const key=pool+':'+level;
 const stat=memory instanceof Map?memory.get(key):(memory&&typeof memory==='object'&&Object.hasOwn(memory,key)?memory[key]:undefined);
 if(!stat||!stat.samples){
  const base=Math.max(prior,floor);
  return {
   low:Math.max(500,Math.round(base*0.65)),
   expected:base,
   high:Math.round(base*1.4),
   samples:0,source:floor>prior?'floor':'prior'
  };
 }
 if(stat.samples<3){
  const expected=Math.max(prior,floor);
  const spread=Math.max(Math.round(expected*0.25),Math.round(1.25*stat.weightedStd),Math.round(Math.abs(stat.max-expected)*0.7));
  return {
   low:Math.max(500,Math.min(expected,Math.round(expected-spread*0.55))),
   expected,
   high:Math.max(expected,Math.round(expected+spread*0.8)),
   samples:stat.samples,source:floor>prior?'floor':'prior'
  };
 }
 const expected=Math.max(500,Math.round(0.6*stat.weightedMean+0.4*stat.p50));
 const margin=Math.max(Math.round(expected*0.2),Math.round(1.3*stat.weightedStd),Math.max(0,stat.p85-expected));
 const low=Math.max(500,Math.min(expected,Math.round(Math.min(stat.p25,expected-margin*0.6))));
 const high=Math.max(expected,Math.round(Math.max(stat.p85,expected+margin)));
 return {low,expected,high,samples:stat.samples,source:'memory'};
}
const tighter=(a,b)=>Object.fromEntries(units.map(k=>[k,tighterLimit(a[k],b[k])]));
const loosened=(a,b)=>units.some(k=>a[k]!=null&&(b[k]==null||b[k]>a[k]));
function officialReset(pool,value,now){
 const ts=parseReset(value);
 return ['codex','agy','agyPartner'].includes(pool)&&integer(ts,1e15)&&ts>now&&ts<=now+PERIOD?ts:null;
}
function parseReset(value){
 if(typeof value==='number'&&Number.isFinite(value)&&value>0)return value;
 if(typeof value==='string'){const ts=Date.parse(value);if(Number.isFinite(ts)&&ts>0)return ts}
 return null;
}
// The adapter's fixed input is paid even for tiny tasks. Preserve the role estimate
// as a cold-start floor. Historical totals already include the earlier inputs.
const outputPrior=estimate=>Math.ceil(estimate/4);
const MEMORY_5D_LEVELS=[
 {level:1,cap:0.85,k:3,key:(a,m,r,d,e)=>[a,m,r,d,e].join('|')},
 {level:2,cap:0.55,k:5,key:(a,m,r,d,e)=>[a,'*',r,d,e].join('|')},
 {level:3,cap:0.35,k:7,key:(a,m,r,d,e)=>[a,'*',r,'*',e].join('|')}
];
function lookupMemory5D(ctx5d){
 if(!ctx5d?.memory5d||!ctx5d.adapterId||!ctx5d.role||!ctx5d.difficulty||!ctx5d.reasoningEffort)return null;
 const mem=ctx5d.memory5d,model=ctx5d.model||'*';
 for(const spec of MEMORY_5D_LEVELS){
  const k=spec.key(ctx5d.adapterId,model,ctx5d.role,ctx5d.difficulty,ctx5d.reasoningEffort);
  const found=mem instanceof Map?mem.get(k):(typeof mem==='object'&&Object.hasOwn(mem,k)?mem[k]:undefined);
  if(found&&found.samples>0){
   return {stat:found,fallbackLevel:spec.level,weight:Math.min(spec.cap,found.samples/(found.samples+spec.k))};
  }
 }
 return null;
}
function taskBand(memory,pool,level,estimate,floor=0,dependencyTokens=0,ctx5d=null){
 const startupTokens=A.get(pool)?.startupTokens??0;
 const outputTokens=outputPrior(estimate);
 const input=startupTokens+dependencyTokens;
 const prior=Math.max(estimate,startupTokens+outputTokens)+dependencyTokens;
 const band=estimateBand(memory,pool,level,prior,floor);
 const expectedCold=Math.max(band.expected,input,floor);
 const shift=expectedCold-band.expected;
 const hit=lookupMemory5D(ctx5d);
 if(hit&&hit.stat.samples>=2){
  const priorInput=Math.max(startupTokens,estimate-outputTokens)+dependencyTokens;
  const blendedInput=Math.max(dependencyTokens,Math.round((1-hit.weight)*priorInput+hit.weight*hit.stat.ewmaInput));
  const blendedOutput=Math.max(100,Math.round((1-hit.weight)*outputTokens+hit.weight*hit.stat.ewmaOutput));
  const expected=Math.max(input,floor,blendedInput+blendedOutput);
  return {
   low:Math.max(500,Math.min(expected,Math.round(expected*0.7))),
   expected,
   high:Math.max(expected,Math.round(expected*1.35)),
   samples:hit.stat.samples,source:'memory5d',
   startupTokens,dependencyTokens,outputTokens:blendedOutput,prior,
   memory5d:{samples:hit.stat.samples,fallbackLevel:hit.fallbackLevel,
    weight:Math.round(hit.weight*10000)/10000,ewmaInput:hit.stat.ewmaInput,ewmaOutput:hit.stat.ewmaOutput}
  };
 }
 return {...band,low:band.low+shift,expected:expectedCold,high:band.high+shift,
  startupTokens,dependencyTokens,outputTokens,prior,
  ...(hit?{memory5d:{samples:hit.stat.samples,fallbackLevel:hit.fallbackLevel,
   weight:Math.round(hit.weight*10000)/10000,ewmaInput:hit.stat.ewmaInput,ewmaOutput:hit.stat.ewmaOutput}}:{})};
}
// A workflow is a lifetime ceiling, independent of every rolling window.
// Only reserve events introduce limits. Replaying a release never resets them.
function checkWorkflow({workflowId,workflowLimits}){
 validPlanId(workflowId);
 if(!keys(workflowLimits,totalUnits)||!integer(workflowLimits.calls,10000)||!integer(workflowLimits.tokens,1e9))
  throw Error('无效工作流上限。');
}
function workflowView(s,scope){
 checkWorkflow(scope);
 const w=s.flows.get(scope.workflowId);
 const limits=totalCaps(w?.limits,scope.workflowLimits);
 const held={...w?.held??{calls:0,tokens:0}},spent={...w?.spent??{calls:0,tokens:0}};
 const remaining=Object.fromEntries(totalUnits.map(k=>[k,Math.max(0,limits[k]-held[k]-spent[k])]));
 return {workflowId:scope.workflowId,limits,held,spent,remaining,unknown:w?.unknown??0};
}
function recordHold(s,id,d){
 const plan=id.split(':')[0];
 if(s.owners.has(plan)&&s.owners.get(plan)!==d.workflowId)corrupt();
 s.owners.set(plan,d.workflowId);
 if(!Object.hasOwn(d,'workflowId')&&!Object.hasOwn(d,'workflowLimits'))return;
 let w;
 try{w=workflowView(s,d)}catch{corrupt()}
 if(w.unknown||!w.remaining.calls||d.tokens>w.remaining.tokens||totalUnits.some(k=>d.workflowLimits[k]!==w.limits[k]))corrupt();
 w.held.calls++;w.held.tokens+=d.tokens;
 s.flows.set(d.workflowId,w);
}
function recordSettlement(s,r,state,d){
 if(!r.workflowId)return;
 const w=s.flows.get(r.workflowId);
 if(state==='unknown'){w.unknown++;return}
 if(r.state==='unknown')w.unknown--;
 w.held.calls--;w.held.tokens-=r.tokens;
 // Cancelling an unlaunched batch releases its slots. Once attempted,
 // an adapter launch counts even if the provider never received a prompt.
 if(r.state!=='reserved')w.spent.calls++;
 w.spent.tokens+=d.tokens;
}
function apply(s,e){
 if(!keys(e,['seq','prev','at','type','id','data'])||e.seq!==s.seq+1||e.prev!==s.prev||
   !integer(e.at,1e15)||e.at<s.at||typeof e.id!=='string'||!validId.test(e.id))corrupt();
 const {data:d,type,id,at}=e,r=s.records.get(id);
 if(type==='reserve'){
  // v1: base fields; v2: +estimate; v3: +optional level, override, windowUntil; v4: +poolLimits; v5: +totalLimits; v6: +identity/budgetGroup; v7: +5D metadata.
  const fields=['pool','tokens','apiCents','pid','limits'];
  const opt=['estimate','level','override','windowUntil','poolLimits','totalLimits','workflowId','workflowLimits','adapterId','budgetGroupId','budgetGroupLimits','model','familyId','role','difficulty','reasoningEffort'];
  if(r||!allowedKeys(d,fields,opt)||!validPool(d.pool)||
   !integer(d.tokens)||!d.tokens||!integer(d.apiCents)||d.pool!=='ds'&&d.apiCents||
   !integer(d.pid,4294967295)||!d.pid||!validCaps(d.limits))corrupt();
  if(d.estimate!==undefined&&(!integer(d.estimate)||!d.estimate))corrupt();
  if(d.level!==undefined&&!LEVELS.includes(d.level))corrupt();
  if(d.override!==undefined&&!OVERRIDES.includes(d.override))corrupt();
  if(d.windowUntil!==undefined&&(!integer(d.windowUntil,1e15)||!d.windowUntil))corrupt();
  if(d.adapterId!==undefined&&!A.validSlug(d.adapterId))corrupt();
  if(d.budgetGroupId!==undefined&&!A.validGroupId(d.budgetGroupId))corrupt();
  if(d.model!==undefined&&!SAFE_META_VAL(d.model))corrupt();
  if(d.familyId!==undefined&&!SAFE_META_VAL(d.familyId))corrupt();
  if(d.role!==undefined&&!ROLE_5D.includes(d.role))corrupt();
  if(d.difficulty!==undefined&&!DIFF_5D.includes(d.difficulty))corrupt();
  if(d.reasoningEffort!==undefined&&!EFFORT_5D.includes(d.reasoningEffort))corrupt();
  let groupLim;
  if(d.budgetGroupLimits!==undefined){
   try{groupLim=validateGroupLimits(d.budgetGroupLimits)}catch{corrupt()}
  }
  if(d.poolLimits!==undefined&&(d.override==='exhaustion'||!validPoolCaps(d.poolLimits)||d.pool!=='ds'&&d.poolLimits.apiCents||
    d.windowUntil!==undefined&&!officialReset(d.pool,d.windowUntil,at)))corrupt();
  // Old isolated journals stored nominal 4 / 80k limits even with no total.
  const totals=Object.hasOwn(d,'totalLimits')?d.totalLimits:Object.fromEntries(totalUnits.map(k=>[k,
   d.poolLimits&&d.limits[k]===defaults[k]?null:d.limits[k]]));
  if(!keys(totals,totalUnits)||totalUnits.some(k=>totals[k]!==null&&totals[k]!==d.limits[k]))corrupt();
  if(!s.limits||at>=s.until){
   s.limits=d.limits;s.totals=totals;s.from=at;s.until=at+PERIOD;
  }else{
   if(d.totalLimits&&totalUnits.some(k=>s.totals[k]!=null&&(totals[k]==null||totals[k]>s.totals[k])))corrupt();
   s.totals=totalCaps(s.totals,totals);
   s.limits=tighter(s.limits,d.limits);
  }
  if(!isLedgerPool(d.pool)){
   let pw=s.poolWindows.get(d.pool);
   // Older entries did not persist overrides. Use their recorded base as a conservative ceiling.
   const effective=d.poolLimits??d.limits;
   if(!pw||at>=pw.until){
    const reset=officialReset(d.pool,d.windowUntil,at);
    pw={limits:effective,from:reset?reset-PERIOD:at,until:reset??at+PERIOD,official:!!reset};
    s.poolWindows.set(d.pool,pw);
   }else{
    if(d.poolLimits&&loosened(pw.limits,effective))corrupt();
    pw.limits=tighter(pw.limits,effective);
    const reset=officialReset(d.pool,d.windowUntil,at);
    if(!pw.official&&reset){pw.from=reset-PERIOD;pw.until=reset;pw.official=true}
   }
  }
  if(d.budgetGroupId!==undefined){
   const nextLim=groupLim??{maxCalls:null,maxTokens:null};
   let gw=s.groupWindows.get(d.budgetGroupId);
   if(!gw||at>=gw.until){
    gw={limits:nextLim,from:at,until:at+PERIOD};
    s.groupWindows.set(d.budgetGroupId,gw);
   }else{
    if(groupLim&&GROUP_KEYS.some(k=>gw.limits[k]!=null&&(groupLim[k]==null||groupLim[k]>gw.limits[k])))corrupt();
    gw.limits=tighterGroupLimits(gw.limits,nextLim);
   }
  }
  recordHold(s,id,d);
  s.records.set(id,{id,...d,estimate:d.estimate??d.tokens,state:'reserved',at,reservedSeq:e.seq});
 }else if(type==='quality_feedback'){
  if(!allowedKeys(d,['familyId','roleGroup','passed','priorPassProb','signalSource'],['pool','model','difficulty','effort','blockerCount','faultKind'])||
    !SAFE_META_VAL(d.familyId)||!ROLE_GROUPS.includes(d.roleGroup)||typeof d.passed!=='boolean'||
    typeof d.priorPassProb!=='number'||!Number.isFinite(d.priorPassProb)||d.priorPassProb<0.01||d.priorPassProb>0.99||
    !QUALITY_SIGNAL_SET.has(d.signalSource))corrupt();
  if(d.faultKind!==undefined&&!FAULT_KIND_SET.has(d.faultKind))corrupt();
  if(d.pool!==undefined&&!validPool(d.pool))corrupt();
  if(d.model!==undefined&&!SAFE_META_VAL(d.model))corrupt();
  if(d.difficulty!==undefined&&!LEVELS.includes(d.difficulty)&&!DIFF_5D.includes(d.difficulty))corrupt();
  if(d.effort!==undefined&&!ALL_EFFORTS_V2.includes(d.effort))corrupt();
  if(d.blockerCount!==undefined&&!integer(d.blockerCount))corrupt();
  if(!s.qualityIds.has(id)){
   s.qualityIds.add(id);
   s.qualityEvents.push({id,at,seq:e.seq,...d});
  }
 }else if(type==='quota_sample'){
  if(!allowedKeys(d,['pool','familyId','tokens','isolatedCalls','crossedReset'],['pct5hPer10k','pct7dPer10k','delta5h','delta7d'])||
    !validPool(d.pool)||!SAFE_META_VAL(d.familyId)||!integer(d.tokens)||d.tokens<=0||
    d.isolatedCalls!==1||d.crossedReset!==false)corrupt();
  const validBurn=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=1000;
  if(d.pct5hPer10k!==undefined&&!validBurn(d.pct5hPer10k))corrupt();
  if(d.pct7dPer10k!==undefined&&!validBurn(d.pct7dPer10k))corrupt();
  if(d.delta5h!==undefined&&!validBurn(d.delta5h))corrupt();
  if(d.delta7d!==undefined&&!validBurn(d.delta7d))corrupt();
  if(d.pct5hPer10k===undefined&&d.pct7dPer10k===undefined)corrupt();
  s.quotaSamples.push({id,at,...d});
 }else if(type==='rework_compression'){
  if(!allowedKeys(d,['round','baselineBytes','incrementalBytes','savedBytes','baselineTokens','incrementalTokens','estimatedSavedTokens','droppedDefects','estimator'])||
    !integer(d.round,100)||d.round<2||
    !integer(d.baselineBytes,1e9)||!integer(d.incrementalBytes,1e9)||!integer(d.savedBytes,1e9)||
    d.baselineBytes!==d.incrementalBytes+d.savedBytes||
    !integer(d.baselineTokens,1e9)||!integer(d.incrementalTokens,1e9)||!integer(d.estimatedSavedTokens,1e9)||
    d.estimatedSavedTokens>d.baselineTokens||
    !integer(d.droppedDefects,10000)||
    !REWORK_ESTIMATORS.includes(d.estimator))corrupt();
  if(!s.reworkCompressionIds.has(id)){
   s.reworkCompressionIds.add(id);
   s.reworkCompressions.push({id,at,...d});
  }
 }else{
  if(!r||terminal(r))corrupt();
  if(type==='confirmed'&&at>=s.until){s.from=at;s.until=at+PERIOD}
  if(type==='confirmed'){
   const pw=s.poolWindows.get(r.pool);
   if(pw&&!isLedgerPool(r.pool)&&at>=pw.until){pw.from=at;pw.until=at+PERIOD;pw.official=false}
   if(r.budgetGroupId!==undefined){
    const gw=s.groupWindows.get(r.budgetGroupId);
    if(gw&&at>=gw.until){gw.from=at;gw.until=at+PERIOD}
   }
  }
  if(type==='submit'&&r.state==='reserved'&&d===null)r.state='submitted';
  else if(type==='unknown'&&r.state==='submitted'&&(d===null||(keys(d,['usageSource'])&&d.usageSource==='unknown'))){
   recordSettlement(s,r,type,d);r.state='unknown';r.usageSource='unknown';
  }else if(['confirmed','not_submitted'].includes(type)&&allowedKeys(d,['tokens','apiCents','manual'],['usageSource','inputTokens','outputTokens'])&&
    integer(d.tokens)&&integer(d.apiCents)&&(!d.apiCents||r.pool==='ds')&&
    (type==='confirmed'?d.tokens>0&&r.state!=='reserved':!d.tokens&&!d.apiCents)&&
    d.manual===(r.state==='unknown')){
   if(Object.hasOwn(d,'inputTokens')&&!integer(d.inputTokens))corrupt();
   if(Object.hasOwn(d,'outputTokens')&&!integer(d.outputTokens))corrupt();
   if((d.inputTokens??0)+(d.outputTokens??0)>d.tokens)corrupt();
   let usageSource;
   if(type==='confirmed'){
    if(Object.hasOwn(d,'usageSource')){
     if(!CONFIRMED_SOURCES.has(d.usageSource)||(d.manual&&d.usageSource==='official_receipt'))corrupt();
     usageSource=d.usageSource;
    }else{
     usageSource=d.manual?'manual_estimate':'official_receipt';
    }
   }else{
    if(Object.hasOwn(d,'usageSource')&&d.usageSource!==null&&d.usageSource!=='not_submitted')corrupt();
    usageSource=null;
   }
   recordSettlement(s,r,type,d);
   Object.assign(r,d,{state:type,usageSource,settledAt:at,settledSeq:e.seq});
  }else corrupt();
 }
 s.seq=e.seq;s.at=e.at;s.prev=hash(JSON.stringify(e));
}
const POOL_CAPS_FILENAME='pool-caps.json';
const POOL_CAP_MIN=1000,POOL_CAP_MAX=1e9;
function poolCapsPath(dir){
 return path.join(path.dirname(path.resolve(dir)),POOL_CAPS_FILENAME);
}
function readPoolTokenCaps(dir){
 const file=poolCapsPath(dir);
 try{
  const st=fs.lstatSync(file,{throwIfNoEntry:false});
  if(!st||!st.isFile()||st.isSymbolicLink()||st.size>65536)return new Map();
  const parsed=JSON.parse(fs.readFileSync(file,'utf8'));
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||parsed.schemaVersion!==1||
     !parsed.pools||typeof parsed.pools!=='object'||Array.isArray(parsed.pools))return new Map();
  const out=new Map();
  for(const [poolId,entry] of Object.entries(parsed.pools)){
   if(A.isForbiddenKey(poolId)||A.get(poolId)?.quotaMode!=='ledger')continue;
   const t=entry?.tokens;
   if(Number.isSafeInteger(t)&&t>=POOL_CAP_MIN&&t<=POOL_CAP_MAX)out.set(poolId,t);
  }
  return out;
 }catch{return new Map()}
}
function writePoolTokenCaps(dir,capsMap){
 const file=poolCapsPath(dir),parent=path.dirname(file);
 const root=ensure(parent,true);
 const st=fs.lstatSync(file,{throwIfNoEntry:false});
 if(st&&(st.isSymbolicLink()||!st.isFile()))throw Error('pool-caps.json 无效或为符号链接。');
 const nowIso=new Date().toISOString();
 const poolsObj={};
 for(const [poolId,tokens] of capsMap){
  if(A.isForbiddenKey(poolId)||A.get(poolId)?.quotaMode!=='ledger')continue;
  if(!Number.isSafeInteger(tokens)||tokens<POOL_CAP_MIN||tokens>POOL_CAP_MAX)continue;
  poolsObj[poolId]={tokens,updatedAt:nowIso};
 }
 const payload=JSON.stringify({schemaVersion:1,pools:poolsObj},null,2)+'\n';
 const tmp=path.join(root,'.tmp-pool-caps-'+randomUUID());
 const fd=fs.openSync(tmp,'wx',0o600);
 try{
  try{fs.writeFileSync(fd,payload,'utf8');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
  if(rootOf(parent)!==root)corrupt();
  fs.renameSync(tmp,file);
 }catch(e){
  try{fs.unlinkSync(tmp)}catch{}
  throw e;
 }
}
function summary(s,limits,now,{resets={},poolIsolated,totals,env,poolGroupMap=new Map(),groupConfigs=new Map(),customTokenCaps=new Map()}){
 if(now<s.at)throw Error('本机时间回退，请核对时间后重试。');
 const active=s.limits&&now<s.until;
 const known=new Set([...A.ids(),...poolGroupMap.keys(),...[...s.records.values()].map(r=>r.pool)]);
 const floorsMap=new Map([...known].map(pool=>[pool,new Map()]));
 const byPoolMap=new Map([...known].map(pool=>[pool,zero()]));
 const heldByPoolMap=new Map([...known].map(pool=>[pool,zero()]));
 const cap=zero(),spent=zero(),held=zero(),remaining=zero(),pending=[],blocked=new Set(),inFlight=new Set(),blockedGroups=new Set();
 const totalLimits=totalCaps(active?s.totals:null,totals);
 for(const k of totalUnits)cap[k]=totalLimits[k]??defaults[k];
 cap.apiCents=active?Math.min(limits.apiCents,s.limits.apiCents):limits.apiCents;
 const memory=buildMemory(s.records);
 const memory5d=buildMemory5D(s.records);
 const {abilityResiduals,abilityResidualDetails}=buildAbilityResiduals(s.qualityEvents);
 const {degradedFamilies,driftBreaker}=buildDriftBreaker(s.qualityEvents,now);
 const canaryStats=buildCanaryStats(s.records,s.qualityEvents);
 const {quotaBurnMedians,routingQuotaBurnMedians}=buildQuotaBurnMedians(s.quotaSamples);
 const poolQuotaEstimates=buildPoolQuotaEstimates(s.quotaSamples);
 // Per-pool independent windows aligned to official 5h resets when provided.
 const poolStateMap=new Map();
 const poolGroupResolved=new Map();
 const groupMembers=new Map();
 const recordGroup=pool=>{
  const id=A.identityOf(pool,poolGroupMap).budgetGroupId;
  return id;
 };
 for(const pool of known){
  let pBase=poolCap(pool,{...defaults,apiCents:limits.apiCents},env);
  if(isLedgerPool(pool)){
   if(customTokenCaps?.has(pool)){
    pBase={...pBase,tokens:customTokenCaps.get(pool)};
   }
   poolStateMap.set(pool,{limits:pBase,spent:zero(),held:zero(),remaining:zero(),from:0,until:null,resetSource:'budget',active:true,overrun:[]});
  }else{
   const pw=s.poolWindows.get(pool),liveWindow=pw&&now<pw.until;
   // A published reset stays pinned across stale/missing probes and process restarts.
   const officialUntil=liveWindow&&pw.official?pw.until:officialReset(pool,resets?.[pool],now);
   let from=0,until=null,resetSource='idle',pActive=false;
   if(officialUntil){
    until=officialUntil;from=until-PERIOD;resetSource='official';pActive=true;
   }else if(liveWindow){
    from=pw.from;until=pw.until;resetSource='local';pActive=true;
   }
   const pCap=liveWindow?tighter(pBase,pw.limits):pBase;
   if(pool==='ds')pCap.apiCents=Math.min(pCap.apiCents,cap.apiCents);
   poolStateMap.set(pool,{limits:pCap,spent:zero(),held:zero(),remaining:zero(),from,until:until?new Date(until).toISOString():null,resetSource,active:pActive,overrun:[]});
  }
  const gid=recordGroup(pool);
  poolGroupResolved.set(pool,gid);
  getOrSet(groupMembers,gid,()=>new Set()).add(pool);
 }
 for(const gid of [...groupConfigs.keys(),...s.groupWindows.keys()])getOrSet(groupMembers,gid,()=>new Set());
 for(const r of s.records.values()){
  const gid=r.budgetGroupId??poolGroupResolved.get(r.pool)??recordGroup(r.pool);
  getOrSet(groupMembers,gid,()=>new Set()).add(r.pool);
 }
 const groupStateMap=new Map();
 for(const [gid,members] of groupMembers){
  const cfg=groupConfigs.get(gid)??{maxCalls:null,maxTokens:null};
  const gw=s.groupWindows.get(gid),liveGroup=gw&&now<gw.until;
  const gLim=liveGroup?tighterGroupLimits(cfg,gw.limits):{...cfg};
  groupStateMap.set(gid,{
   budgetGroupId:gid,
   limits:gLim,
   spent:{calls:0,tokens:0},
   held:{calls:0,tokens:0},
   remaining:{calls:null,tokens:null},
   unknown:0,
   frozen:false,
   exhausted:false,
   overrun:[],
   status:'active',
   pools:[...members],
   from:liveGroup?gw.from:0,
   until:liveGroup?new Date(gw.until).toISOString():null,
   active:!!liveGroup,
   hasGroupWindow:!!gw
  });
 }
 for(const r of s.records.values()){
  if(r.state==='not_submitted')continue;
  const paid=r.state==='confirmed';
  const ps=poolStateMap.get(r.pool);
  const gid=r.budgetGroupId??poolGroupResolved.get(r.pool)??recordGroup(r.pool);
  const gs=groupStateMap.get(gid);
  if(!paid){
   held.calls++;held.tokens+=r.tokens;held.apiCents+=r.apiCents;
   const h=getOrSet(heldByPoolMap,r.pool,zero);
   h.calls++;h.tokens+=r.tokens;h.apiCents+=r.apiCents;
   if(ps){ps.held.calls++;ps.held.tokens+=r.tokens;ps.held.apiCents+=r.apiCents}
   if(gs){gs.held.calls++;gs.held.tokens+=r.tokens}
   const state=r.state==='submitted'&&!live(r.pid)?'unknown':r.state;
   pending.push({id:r.id,pool:r.pool,budgetGroupId:gid,state,tokens:r.tokens,apiCents:r.apiCents});
   if(state==='unknown'){
    blocked.add(r.pool);
    if(gs){gs.unknown++;gs.frozen=true;blockedGroups.add(gid)}
   }else inFlight.add(r.pool);
   continue;
  }
  if(ps&&ps.active&&r.settledAt>=ps.from){
   ps.spent.calls++;ps.spent.tokens+=r.tokens;ps.spent.apiCents+=r.apiCents;
   const bucket=floorsMap.get(r.pool);
   if(bucket&&LEARNABLE_SOURCES.has(r.usageSource)&&r.tokens>r.estimate)bucket.set(String(r.estimate),Math.max(bucket.get(String(r.estimate))||0,r.tokens));
  }
  if(gs){
   const inGroupWindow=gs.hasGroupWindow?(gs.active&&r.settledAt>=gs.from):!!(ps&&ps.active&&r.settledAt>=ps.from);
   if(inGroupWindow){gs.spent.calls++;gs.spent.tokens+=r.tokens}
  }
  if(r.settledAt<(active?s.from:s.until))continue;
  spent.calls++;spent.tokens+=r.tokens;spent.apiCents+=r.apiCents;
  const p=getOrSet(byPoolMap,r.pool,zero);
  p.calls++;p.tokens+=r.tokens;p.apiCents+=r.apiCents;
 }
 // Propagate unknown_frozen from a budget group to every sibling pool in that group.
 for(const gid of blockedGroups){
  const members=groupMembers.get(gid);
  if(members)for(const pool of members)blocked.add(pool);
 }
 for(const k of units)remaining[k]=Math.max(0,cap[k]-held[k]-spent[k]);
 const poolsMap=new Map();
 for(const [pool,ps] of poolStateMap){
  for(const k of units)ps.remaining[k]=ps.limits[k]==null?null:Math.max(0,ps.limits[k]-ps.held[k]-ps.spent[k]);
  ps.overrun=units.filter(k=>ps.limits[k]!=null&&ps.held[k]+ps.spent[k]>ps.limits[k]);
  poolsMap.set(pool,{limits:ps.limits,spent:ps.spent,held:ps.held,remaining:ps.remaining,
   until:ps.until,resetSource:ps.resetSource,overrun:ps.overrun});
 }
 const budgetGroupsMap=new Map();
 for(const [gid,gs] of groupStateMap){
  const remCalls=gs.limits.maxCalls===null?null:Math.max(0,gs.limits.maxCalls-gs.held.calls-gs.spent.calls);
  const remTokens=gs.limits.maxTokens===null?null:Math.max(0,gs.limits.maxTokens-gs.held.tokens-gs.spent.tokens);
  const overrun=[];
  if(gs.limits.maxCalls!==null&&gs.held.calls+gs.spent.calls>gs.limits.maxCalls)overrun.push('calls');
  if(gs.limits.maxTokens!==null&&gs.held.tokens+gs.spent.tokens>gs.limits.maxTokens)overrun.push('tokens');
  const exhausted=(remCalls!==null&&remCalls===0)||(remTokens!==null&&remTokens===0);
  const status=gs.frozen?'unknown_frozen':exhausted?'exhausted':'active';
  budgetGroupsMap.set(gid,{
   limits:gs.limits,spent:gs.spent,held:gs.held,remaining:{calls:remCalls,tokens:remTokens},
   unknown:gs.unknown,frozen:gs.frozen,exhausted,overrun,status,pools:gs.pools,until:gs.until
  });
 }
 const floors=Object.fromEntries([...floorsMap.entries()].map(([pool,m])=>[pool,Object.fromEntries(m)]));
 const byPool=Object.fromEntries(byPoolMap);
 const heldByPool=Object.fromEntries(heldByPoolMap);
 const pools=Object.fromEntries(poolsMap);
 const budgetGroups=Object.fromEntries(budgetGroupsMap);
 const poolGroups=Object.fromEntries(poolGroupResolved);
 const until=active?new Date(s.until).toISOString():null;
 // Keep the original numeric summary for older clients. Only global.remaining
 // describes enforced cross-plan budgets, including a single enabled dimension.
 const global={limits:totalLimits,until,
  remaining:Object.fromEntries(totalUnits.map(k=>[k,totalLimits[k]==null?null:remaining[k]]))};
 return {revision:s.seq,limits:cap,spent,held,remaining,byPool,heldByPool,pools,poolIsolated,global,
  budgetGroups,poolGroups,blockedGroups:[...blockedGroups],memory,memory5d,
  abilityResiduals,abilityResidualDetails,degradedFamilies,driftBreaker,canaryStats,quotaBurnMedians,routingQuotaBurnMedians,poolQuotaEstimates,
  floors,until,
  pending,blocked:[...blocked],inFlight:[...inFlight],overrun:units.filter(k=>(k==='apiCents'||totalLimits[k]!=null)&&held[k]+spent[k]>cap[k])};
}
// Unforgeable within the normal adapter API. This is not OS isolation from a
// caller with independent shell access or the ability to replace application code.
const grants=new WeakMap();
function consume(grant,{id,model,effort,task}){
 const g=grants.get(grant);
 if(!g)return false;
 grants.delete(grant);
 return g.id===id&&g.model===model&&g.effort===effort&&g.task===task;
}
function readJournalReadOnly(dir=path.join(home(),'ledger')){
 const s={seq:0,at:0,prev:'start',records:new Map(),poolWindows:new Map(),groupWindows:new Map(),owners:new Map(),flows:new Map(),qualityEvents:[],qualityIds:new Set(),quotaSamples:[],reworkCompressions:[],reworkCompressionIds:new Set(),until:0};
 const root=ensure(dir,false);
 if(!root)return {exists:false,root:null,state:s};
 const list=fs.readdirSync(root);
 const files=list.filter(f=>/^\d{9}\.json$/.test(f)).sort();
 if(list.some(f=>!/^(\d{9}\.(?:json|ok)|\.pending-[a-f0-9-]{36})$/.test(f)||
  (f.endsWith('.ok')&&Number(f.slice(0,9))>files.length))||files.length>50000)corrupt();
 for(const f of files){
  if(f!==eventFileName(s.seq+1)+'.json')corrupt();
  const file=path.join(root,f),st=fs.lstatSync(file);
  if(!st.isFile()||st.size>2048)corrupt();
  const raw=fs.readFileSync(file,'utf8');
  let record;try{record=JSON.parse(raw)}catch{corrupt()}
  if(!keys(record,['event','digest'])||hash(JSON.stringify(record.event))!==record.digest)corrupt();
  apply(s,record.event);
 }
 return {exists:true,root,state:s};
}
function openLedger({dir=path.join(home(),'ledger'),limits,clock=Date.now,poolIsolated,env=process.env,budgetGroups,poolGroups}={}){
 const supplied=limits!==undefined||poolIsolated===false;
 const resolvedLimits=limits??caps(env);
 if(!validCaps(resolvedLimits))throw Error('无效共享上限。');
 const baseLimits={...resolvedLimits},isolated=poolIsolated??true;
 const totals={calls:supplied||env.ROUTELAB_SHARED_CALLS!==undefined?baseLimits.calls:null,
  tokens:supplied||env.ROUTELAB_SHARED_TOKENS!==undefined?baseLimits.tokens:null};
 const poolGroupMap=new Map();
 for(const pool of A.ids()){
  const envGroup=env?.['ROUTELAB_'+envSlug(pool)+'_GROUP'];
  if(envGroup!==undefined){
   if(!A.validGroupId(envGroup))throw Error('无效共享预算组编号。');
   poolGroupMap.set(pool,envGroup);
  }
 }
 for(const [pool,gid] of entriesOf(poolGroups)){
  if(!validPool(pool))throw Error('无效逻辑池编号。');
  if(!A.validGroupId(gid))throw Error('无效共享预算组编号。');
  poolGroupMap.set(pool,gid);
 }
 const groupConfigs=new Map();
 for(const [gid,cfg] of entriesOf(budgetGroups)){
  if(!A.validGroupId(gid))throw Error('无效共享预算组编号。');
  groupConfigs.set(gid,validateGroupLimits(cfg));
 }
 const knownGroupIds=new Set([...groupConfigs.keys(),...poolGroupMap.values(),...A.all().map(a=>a.budgetGroupId)]);
 for(const gid of knownGroupIds){
  const slug=envSlug(gid);
  const envCalls=parseGroupEnvVal(env?.['ROUTELAB_GROUP_'+slug+'_CALLS'],10000);
  const envTokens=parseGroupEnvVal(env?.['ROUTELAB_GROUP_'+slug+'_TOKENS'],1e9);
  if(envCalls!==undefined||envTokens!==undefined){
   const cur=groupConfigs.get(gid)??{maxCalls:null,maxTokens:null};
   groupConfigs.set(gid,{
    maxCalls:envCalls===undefined?cur.maxCalls:tighterLimit(cur.maxCalls,envCalls),
    maxTokens:envTokens===undefined?cur.maxTokens:tighterLimit(cur.maxTokens,envTokens)
   });
  }
 }
 const customTokenCaps=readPoolTokenCaps(dir);
 const resolveIdentity=pool=>A.identityOf(pool,poolGroupMap);
 const options={poolIsolated:isolated,env,totals,poolGroupMap,groupConfigs,customTokenCaps};
 function getPoolTokenCaps(){
  return Object.fromEntries(customTokenCaps);
 }
 function setPoolTokenCap(poolId,tokens){
  if(typeof poolId!=='string'||A.isForbiddenKey(poolId)||!A.has(poolId)||A.get(poolId)?.quotaMode!=='ledger')
   throw Error('仅支持为本地账本型 Agent 自定义 Token 池量。');
  if(tokens!==null&&(!Number.isSafeInteger(tokens)||tokens<POOL_CAP_MIN||tokens>POOL_CAP_MAX))
   throw Error('Token 池量须为 1,000 至 1,000,000,000 的安全整数，或传 null 恢复默认。');
  const next=new Map(customTokenCaps);
  if(tokens===null)next.delete(poolId);
  else next.set(poolId,tokens);
  writePoolTokenCaps(dir,next);
  customTokenCaps.clear();
  for(const [k,val] of next)customTokenCaps.set(k,val);
  const v=view();
  const effectiveTokens=v.pools[poolId]?.limits?.tokens??null;
  const activeWindowLocked=false;
  return {ok:true,pool:poolId,tokens,effectiveTokens,activeWindowLocked};
 }
 let highest=0;
 function read(){
  const {state:s}=readJournalReadOnly(dir);
  if(s.seq<highest)corrupt();
  highest=s.seq;
  return s;
 }
 function change(make,opts){
  const root=ensure(dir,true);
  for(let tries=0;tries<96;tries++){
   const s=read(),at=clock(),v=summary(s,baseLimits,at,{...options,resets:opts?.resets});
   const op=make(s,v);
   if(!op.event)return op.result;
   const event={seq:s.seq+1,prev:s.prev,at,...op.event};
   apply(s,event);
   const file=path.join(root,eventFileName(event.seq)),tmp=path.join(root,'.pending-'+randomUUID());
   const fd=fs.openSync(tmp,'wx',0o600);
   try{
    try{fs.writeFileSync(fd,JSON.stringify({event,digest:s.prev}));fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
    if(rootOf(dir)!==root)corrupt();
    try{fs.linkSync(tmp,file+'.json')}catch(e){if(e.code==='EEXIST')continue;throw e}
    highest=event.seq;
    // A separate high-water witness detects accidental truncation of the last event.
    fs.writeFileSync(file+'.ok','',{flag:'wx',mode:0o600,flush:true});
    if(process.platform!=='win32'){
     const d=fs.openSync(root,'r');try{fs.fsyncSync(d)}finally{fs.closeSync(d)}
    }
    if(event.seq===40000)console.warn('[RouteLab] 账本已写入 40,000 条事件，请检查账本容量。');
    return op.result;
   }finally{fs.unlinkSync(tmp)}
  }
  throw Error('共享账本繁忙，未获准发送。');
 }
 // Rebuild one quick plan from the validated journal, including settled attempts.
 function planCalls(planId){
  validPlanId(planId);
  return [...read().records.values()].filter(r=>!r.workflowId&&r.id.startsWith(planId+':'))
   .map(({id,state,pool,model,familyId,tokens,apiCents,usageSource})=>({id,state,pool,model,familyId,tokens,apiCents,usageSource}));
 }
 function view(opts){
  const s=read(),v=summary(s,baseLimits,clock(),{...options,resets:opts?.resets});
  if(opts?.workflowId!==undefined||opts?.workflowLimits!==undefined)v.workflow=workflowView(s,opts);
  return v;
 }
 function reserve({id,pool,tokens,estimate=tokens,apiCents=0,revision,level,override,windowUntil,resets,dependencyTokens,workflowId,workflowLimits,model,familyId,role,difficulty,reasoningEffort}){
  const safeResets=new Map();
  if(resets&&typeof resets==='object'&&!Array.isArray(resets)){
   for(const [k,val] of entriesOf(resets)){
    if(A.isForbiddenKey(k))return 'denied';
    safeResets.set(k,val);
   }
  }
  const resolvedResets=safeResets.size?Object.fromEntries(safeResets):
   (typeof pool==='string'&&!A.isForbiddenKey(pool)&&windowUntil!==undefined?{[pool]:windowUntil}:{});
  return change((s,v)=>{
   if(typeof id!=='string'||A.isForbiddenKey(id)||!validId.test(id))return {result:'denied'};
   if(typeof pool!=='string'||A.isForbiddenKey(pool)||!validPool(pool))return {result:'denied'};
   if(!integer(tokens)||!tokens||!integer(estimate)||!estimate||!integer(apiCents))return {result:'denied'};
   if(s.records.has(id))return {result:'duplicate'};
   if(revision!==undefined&&revision!==v.revision)return {result:'changed'};
   const identity=resolveIdentity(pool),gid=identity.budgetGroupId;
   const bg=v.budgetGroups[gid];
   if(v.blocked.includes(pool)||v.blockedGroups.includes(gid)||bg?.frozen)return {result:'denied'};
   const plan=id.split(':')[0];
   if(s.owners.has(plan)&&s.owners.get(plan)!==workflowId)return {result:'denied'};
   if(v.inFlight.includes(pool)&&[...s.records.values()].some(r=>r.pool===pool&&r.workflowId&&!terminal(r)))return {result:'denied'};
   let w;
   if(workflowId!==undefined||workflowLimits!==undefined){
    w=workflowView(s,{workflowId,workflowLimits});
    if(w.unknown||!w.remaining.calls||tokens>w.remaining.tokens||pool==='ds'||v.inFlight.includes(pool))
     return {result:'denied'};
   }
   if(pool==='ds'&&apiCents===0)return {result:'denied'};
   if(apiCents>v.remaining.apiCents)return {result:'denied'};
   const ps=v.pools[pool];
   if(!ps||level!==undefined&&!LEVELS.includes(level)||override!==undefined&&override!=='borderline')return {result:'denied'};
   const rem=ps.remaining,total=v.global.remaining;
   if(total.calls===0||tokens>(total.tokens??Infinity))return {result:'denied'};
   if(bg){
    if(bg.limits.maxCalls!==null&&bg.remaining.calls<=0)return {result:'denied'};
    if(bg.limits.maxTokens!==null&&tokens>bg.remaining.tokens)return {result:'denied'};
   }
   if(rem.calls===0||tokens>(rem.tokens??Infinity)||apiCents>(rem.apiCents??Infinity))return {result:'denied'};
   const effectiveRem=Math.min(rem.tokens??Infinity,bg?.remaining.tokens??Infinity);
   const floor=v.floors[pool]?.[estimate]??0;
   if(dependencyTokens!==undefined&&!integer(dependencyTokens))return {result:'denied'};
   const safeModel=model!==undefined&&SAFE_META_VAL(model)?model:undefined;
   const safeRole=role!==undefined&&ROLE_5D.includes(role)?role:undefined;
   const safeDiff=difficulty!==undefined&&DIFF_5D.includes(difficulty)?difficulty:undefined;
   const safeEffort=reasoningEffort!==undefined&&EFFORT_5D.includes(reasoningEffort)?reasoningEffort:undefined;
   const ctx5d=safeRole&&safeDiff&&safeEffort
    ?{memory5d:v.memory5d,adapterId:identity.adapterId,model:safeModel??'*',role:safeRole,difficulty:safeDiff,reasoningEffort:safeEffort}
    :null;
   const band=dependencyTokens===undefined
    ?estimateBand(v.memory,pool,level??inferLevel({estimate}),estimate,floor)
    :taskBand(v.memory,pool,level??inferLevel({estimate}),estimate,floor,dependencyTokens,ctx5d);
   if(override==='borderline'&&band.expected>Math.min(total.tokens??Infinity,w?.remaining.tokens??Infinity))return {result:'denied'};
   const minimum=override==='borderline'?band.low:(level||dependencyTokens!==undefined||band.samples>=3)?band.expected:Math.max(estimate,floor);
   if(tokens<minimum||override==='borderline'&&(tokens!==effectiveRem||tokens>=band.expected))return {result:'denied'};
   const data={pool,tokens,estimate,apiCents,pid:process.pid,limits:v.limits,poolLimits:ps.limits,totalLimits:v.global.limits};
   if(gid!==pool||identity.adapterId!==pool||(bg&&(bg.limits.maxCalls!==null||bg.limits.maxTokens!==null))){
    data.adapterId=identity.adapterId;
    data.budgetGroupId=gid;
    data.budgetGroupLimits=bg?.limits??{maxCalls:null,maxTokens:null};
   }
   if(w)Object.assign(data,{workflowId,workflowLimits:w.limits});
   if(level&&LEVELS.includes(level))data.level=level;
   if(override&&OVERRIDES.includes(override))data.override=override;
   if(ps.resetSource==='official')data.windowUntil=Date.parse(ps.until);
   if(safeModel)data.model=safeModel;
   const family=normalizeFamilyId(familyId??data.model,pool);
   if(family)data.familyId=family;
   if(safeRole)data.role=safeRole;
   if(safeDiff)data.difficulty=safeDiff;
   if(safeEffort)data.reasoningEffort=safeEffort;
   return {event:{id,type:'reserve',data},result:'reserved'};
  },{resets:resolvedResets});
 }
 function reserveCall(req={}){
  const {id,pool,tokens,estimate=tokens,apiCents=0}=req;
  if(typeof id!=='string'||A.isForbiddenKey(id))return {ok:false,status:'denied',code:A.isForbiddenKey(id)?'FORBIDDEN_KEY':'INVALID_CALL_ID'};
  if(!validId.test(id))return {ok:false,status:'denied',code:'INVALID_CALL_ID'};
  if(typeof pool!=='string'||A.isForbiddenKey(pool))return {ok:false,status:'denied',code:'FORBIDDEN_KEY'};
  if(!integer(tokens)||tokens<=0||!integer(estimate)||estimate<=0||!integer(apiCents))return {ok:false,status:'denied',code:'INVALID_SAFE_INTEGER'};
  const status=reserve(req);
  if(status==='reserved')return {ok:true,status,code:'RESERVED'};
  if(status==='duplicate')return {ok:false,status,code:'DUPLICATE_CALL_ID'};
  if(status==='changed')return {ok:false,status,code:'REVISION_CHANGED'};
  const v=view({resets:req.resets});
  const gid=resolveIdentity(pool).budgetGroupId;
  const bg=v.budgetGroups[gid];
  if(bg?.frozen||v.blockedGroups.includes(gid))return {ok:false,status,code:'BUDGET_GROUP_FROZEN'};
  if(bg?.exhausted||(bg?.limits.maxTokens!==null&&tokens>bg.remaining.tokens))return {ok:false,status,code:'BUDGET_GROUP_EXHAUSTED'};
  return {ok:false,status,code:'DENIED'};
 }
 // Acquire in deterministic slot order. Each CAS checks the latest balances;
 // a revision race invalidates the whole preview, never launch a partial pair.
 function reserveWave(items,revision){
  if(!Array.isArray(items)||![1,2].includes(items.length)||!integer(revision)||
   new Set(items.map(x=>x.pool)).size!==items.length)throw Error('无效联合预留。');
  const first=items[0];
  items.forEach((x,i)=>{
   checkWorkflow(x);
   if(!validId.test(x.id)||x.id!==first.id.split(':')[0]+':'+(i+1)+':1'||x.workflowId!==first.workflowId||
    totalUnits.some(k=>x.workflowLimits[k]!==first.workflowLimits[k]))throw Error('分支身份或预算不一致。');
  });
  let ok=false;
  const held=[];
  try{
   for(const item of items){
    const result=reserve({...item,revision:revision+held.length});
    if(result!=='reserved')return result;
    held.push(item.id);
   }
   if(read().seq!==revision+held.length)return 'changed';
   ok=true;
   return 'reserved';
  }finally{
   if(!ok)for(const id of held)settle(id,'not_submitted');
  }
 }
 function submit(id,args){
  const token=Object.freeze({});
  change(s=>{
   const r=s.records.get(id);
   if(r?.state!=='reserved'||r.pid!==process.pid||r.pool!==args.id)throw Error('无可用预留。');
   if(r.workflowId&&s.flows.get(r.workflowId).unknown)throw Error('工作流有待核对的消耗。');
   return {event:{id,type:'submit',data:null}};
  });
  grants.set(token,{id:args.id,model:args.model,effort:args.effort,task:args.task});
  return token;
 }
 function settle(id,state,tokens=0,apiCents=0,manual=false,opts={}){
  assertCallId(id,'无效调用编号。');
  const normalized=state==='unknown_frozen'?'unknown':state;
  if(!['unknown','not_submitted','confirmed'].includes(normalized))throw codedError('无效结算类型。','INVALID_TRANSITION');
  if(!integer(tokens)||!integer(apiCents))throw codedError('结算数值必须为安全非负整数。','INVALID_SAFE_INTEGER');
  const hasExplicitSource=opts&&typeof opts==='object'&&Object.hasOwn(opts,'usageSource')&&opts.usageSource!==undefined;
  let usageSource;
  if(normalized==='unknown')usageSource='unknown';
  else if(normalized==='not_submitted')usageSource=null;
  else{
   usageSource=hasExplicitSource?opts.usageSource:(manual?'manual_estimate':'official_receipt');
   if(!CONFIRMED_SOURCES.has(usageSource)||(manual&&usageSource==='official_receipt'))
    throw codedError('无效用量来源分级。','INVALID_USAGE_SOURCE');
  }
  if(hasExplicitSource&&normalized==='unknown'&&opts.usageSource!=='unknown')
   throw codedError('无效用量来源分级。','INVALID_USAGE_SOURCE');
  const hasSplit=opts&&typeof opts==='object'&&(Object.hasOwn(opts,'inputTokens')||Object.hasOwn(opts,'outputTokens'));
  const inputTokens=hasSplit&&opts.inputTokens!==undefined?opts.inputTokens:undefined;
  const outputTokens=hasSplit&&opts.outputTokens!==undefined?opts.outputTokens:undefined;
  if(inputTokens!==undefined&&!integer(inputTokens))throw codedError('inputTokens 必须为安全非负整数。','INVALID_SAFE_INTEGER');
  if(outputTokens!==undefined&&!integer(outputTokens))throw codedError('outputTokens 必须为安全非负整数。','INVALID_SAFE_INTEGER');
  if((inputTokens??0)+(outputTokens??0)>tokens)throw codedError('Token 明细之和超出总数。','INVALID_SAFE_INTEGER');
  return change(s=>{
   const r=s.records.get(id);
   if(!r)throw codedError('没有该笔预留。','UNKNOWN_CALL_ID');
   if(terminal(r)||r.state==='unknown'&&!manual){
    const sourceMismatch=normalized==='confirmed'&&hasExplicitSource&&r.usageSource!==usageSource;
    if(r.state!==normalized||normalized!=='unknown'&&(r.tokens!==tokens||r.apiCents!==apiCents)||sourceMismatch)
     throw codedError('回执冲突，已拒绝重复入账。','IDEMPOTENT_CONFLICT');
    return {result:false};
   }
   if((manual?r.state!=='unknown':r.pid!==process.pid)||normalized==='unknown'&&(tokens||apiCents))
    throw codedError('无法确认该笔调用。','INVALID_TRANSITION');
   const split={...(inputTokens!==undefined?{inputTokens}:{}),...(outputTokens!==undefined?{outputTokens}:{})};
   const data=normalized==='unknown'?null:normalized==='confirmed'?{tokens,apiCents,manual,usageSource,...split}:{tokens,apiCents,manual};
   return {event:{id,type:normalized,data},result:true};
  });
 }
 function settleCall(id,{state,tokens=0,apiCents=0,manual=false,usageSource,inputTokens,outputTokens}={}){
  const normalized=state==='unknown_frozen'?'unknown':state;
  const resolvedSource=normalized==='unknown'?'unknown':normalized==='not_submitted'?null:
   (usageSource!==undefined?usageSource:(manual?'manual_estimate':'official_receipt'));
  try{
   const settleOpts={};
   if(usageSource!==undefined)settleOpts.usageSource=usageSource;
   if(inputTokens!==undefined)settleOpts.inputTokens=inputTokens;
   if(outputTokens!==undefined)settleOpts.outputTokens=outputTokens;
   const applied=settle(id,state,tokens,apiCents,manual,settleOpts);
   return {ok:true,applied,duplicate:!applied,code:applied?'SETTLED':'DUPLICATE_CALL_ID',state:normalized,usageSource:resolvedSource};
  }catch(err){
   return {ok:false,applied:false,duplicate:err.code==='IDEMPOTENT_CONFLICT',code:err.code||'INVALID_TRANSITION',state:normalized,usageSource:resolvedSource,error:err.message};
  }
 }
 // After a rejected branch promise, consult the durable marker. Unlaunched
 // reservations are refundable. A possible submission remains held.
 function closeInterrupted(id){
  const r=read().records.get(id);
  if(!r?.workflowId||r.pid!==process.pid)throw Error('无此工作流预留。');
  if(terminal(r)||r.state==='unknown')return r.state;
  const state=r.state==='reserved'?'not_submitted':'unknown';
  settle(id,state);
  return state;
 }
 function recover(){
  let changed=0;
  for(const r of read().records.values()){
   if(!['reserved','submitted'].includes(r.state)||live(r.pid))continue;
   changed+=change(s=>{
    const current=s.records.get(r.id);
    if(current?.state!==r.state||live(r.pid))return {result:0};
    const lost=r.state==='submitted';
    return {event:{id:r.id,type:lost?'unknown':'not_submitted',data:lost?null:{tokens:0,apiCents:0,manual:false}},result:1};
   });
  }
  return changed;
 }
 function recordQualityFeedback({id,familyId,model,pool,role,roleGroup,difficulty,effort,passed,priorPassProb,signalSource,blockerCount=0,faultKind}={}){
  assertCallId(id,'无效质量反馈编号。');
  if(!QUALITY_SIGNAL_SET.has(signalSource))
   throw codedError('仅接收明确的 P2/P3 或显式质量信号。','INVALID_QUALITY_SIGNAL');
  if(faultKind!==undefined&&!FAULT_KIND_SET.has(faultKind))
   throw codedError('无效故障分类。','INVALID_FAULT_KIND');
  if(typeof passed!=='boolean')throw codedError('passed 必须为布尔值。','INVALID_QUALITY_OUTCOME');
  if(typeof priorPassProb!=='number'||!Number.isFinite(priorPassProb)||priorPassProb<0.01||priorPassProb>0.99)
   throw codedError('无效先验通过率。','INVALID_QUALITY_OUTCOME');
  if(!integer(blockerCount))throw codedError('blockerCount 必须为安全非负整数。','INVALID_SAFE_INTEGER');
  const normFamily=assertFamily(familyId,model,pool);
  const resolvedGroup=roleGroup!==undefined?roleGroup:roleToGroup(role);
  if(!ROLE_GROUPS.includes(resolvedGroup))throw codedError('无效统计族。','INVALID_ROLE_GROUP');
  assertPool(pool,true);
  if(model!==undefined&&!SAFE_META_VAL(model))
   throw codedError('无效模型编号。',A.isForbiddenKey(model)?'FORBIDDEN_KEY':'INVALID_MODEL');
  if(difficulty!==undefined&&!LEVELS.includes(difficulty)&&!DIFF_5D.includes(difficulty))
   throw codedError('无效难度等级。','INVALID_DIFFICULTY');
  if(effort!==undefined&&!ALL_EFFORTS_V2.includes(effort))
   throw codedError('无效推理档位。','INVALID_EFFORT');
  const data={familyId:normFamily,roleGroup:resolvedGroup,passed,priorPassProb:round4(priorPassProb),signalSource,
   ...(pool!==undefined?{pool}:{}),
   ...(model!==undefined?{model}:{}),
   ...(difficulty!==undefined?{difficulty}:{}),
   ...(effort!==undefined?{effort}:{}),
   ...(faultKind!==undefined?{faultKind}:{}),
   ...(blockerCount>0?{blockerCount}:{})
  };
  return change(s=>{
   const call=s.records.get(id);
   if(call&&(pool&&call.pool!==pool||call.familyId&&call.familyId!==normFamily))
    throw codedError('质量反馈与调用身份不符。','ROUTE_MISMATCH');
   if(s.qualityIds.has(id))return {result:{ok:true,id,duplicate:true,recorded:false}};
   return {event:{id,type:'quality_feedback',data},
    result:{ok:true,id,recorded:true,familyId:normFamily,roleGroup:resolvedGroup,residual:round4((passed?1:0)-data.priorPassProb)}};
  });
 }
 function recordAdapterFault(id,error){
  if(!['protocol','protocol_error','overflow','worker_tool','worker_failed','empty_output','missing_usage','invalid_usage','model_replacement',
       'missing','launch','transport','adapter_fault','unknown_adapter'].includes(error))return;
  const call=read().records.get(id);
  if(!call?.model)return;
  return recordQualityFeedback({id,pool:call.pool,familyId:call.familyId,model:call.model,role:call.role,
   passed:false,priorPassProb:0.5,signalSource:'explicit_quality',faultKind:'adapter_fault'});
 }
 function recordQuotaSample({id,pool,familyId,model,tokens,delta5h=null,delta7d=null,isolatedCalls=1,crossedReset=false,contaminated=false,sinceRevision}={}){
  assertCallId(id,'无效配额样本编号。');
  assertPool(pool);
  const normFamily=assertFamily(familyId,model,pool);
  if(!integer(tokens)||tokens<=0)throw codedError('tokens 必须为安全正整数。','INVALID_SAFE_INTEGER');
  if(contaminated!==false||isolatedCalls!==1)return {ok:false,recorded:false,reason:'not_isolated'};
  if(crossedReset===true||(delta5h!==null&&(!Number.isFinite(delta5h)||delta5h<0))||(delta7d!==null&&(!Number.isFinite(delta7d)||delta7d<0)))
   return {ok:false,recorded:false,reason:'crossed_reset'};
  const pct5hPer10k=delta5h!==null?Math.min(QUOTA_RATE_CAP,round4((delta5h/tokens)*10000)):null;
  const pct7dPer10k=delta7d!==null?Math.min(QUOTA_RATE_CAP,round4((delta7d/tokens)*10000)):null;
  if(pct5hPer10k===null&&pct7dPer10k===null)return {ok:false,recorded:false,reason:'no_window_delta'};
  const data={pool,familyId:normFamily,tokens,isolatedCalls:1,crossedReset:false,
   ...(pct5hPer10k!==null?{pct5hPer10k}:{}),
   ...(pct7dPer10k!==null?{pct7dPer10k}:{}),
   ...(delta5h!==null?{delta5h:Math.min(1000,round4(delta5h))}:{}),
   ...(delta7d!==null?{delta7d:Math.min(1000,round4(delta7d))}:{})
  };
  return change(s=>{
   const skip=reason=>({result:{ok:false,recorded:false,reason}});
   if(s.quotaSamples.some(row=>row.id===id))return skip('duplicate_sample');
   const call=s.records.get(id);
   if(call){
    if(call.state!=='confirmed'||!LEARNABLE_SOURCES.has(call.usageSource)||call.tokens!==tokens||
       call.pool!==pool||(call.familyId&&call.familyId!==normFamily))return skip('receipt_mismatch');
    const start=sinceRevision??call.reservedSeq-1;
    if(!integer(start)||start>=call.reservedSeq)return skip('not_isolated');
    // An overlapping process may have both started and settled between scans.
    for(const other of s.records.values()){
     if(other.id!==id&&other.state!=='not_submitted'&&(other.settledSeq??Infinity)>start)return skip('not_isolated');
    }
   }
   return {event:{id,type:'quota_sample',data},
    result:{ok:true,recorded:true,pool,familyId:normFamily,pct5hPer10k,pct7dPer10k}};
  });
 }
 function recordReworkCompression({id,round,baselineBytes,incrementalBytes,savedBytes,baselineTokens,incrementalTokens,estimatedSavedTokens,droppedDefects=0,estimator='utf8_bytes_div_3_payload_delta'}={}){
  assertCallId(id,'无效返工压缩编号。');
  if(!integer(round,100)||round<2)throw codedError('无效返工轮次。','INVALID_SAFE_INTEGER');
  if(!integer(baselineBytes,1e9)||!integer(incrementalBytes,1e9)||!integer(savedBytes,1e9)||baselineBytes!==incrementalBytes+savedBytes)
   throw codedError('无效返工压缩字节指标。','INVALID_SAFE_INTEGER');
  if(!integer(baselineTokens,1e9)||!integer(incrementalTokens,1e9)||!integer(estimatedSavedTokens,1e9)||estimatedSavedTokens>baselineTokens)
   throw codedError('无效返工压缩 Token 指标。','INVALID_SAFE_INTEGER');
  if(!integer(droppedDefects,10000))throw codedError('无效被过滤缺陷数。','INVALID_SAFE_INTEGER');
  if(!REWORK_ESTIMATORS.includes(estimator))throw codedError('无效返工压缩估算器标识。','INVALID_ESTIMATOR');
  const data={round,baselineBytes,incrementalBytes,savedBytes,baselineTokens,incrementalTokens,estimatedSavedTokens,droppedDefects,estimator};
  return change(s=>{
   if(s.reworkCompressionIds.has(id))return {result:{ok:true,id,duplicate:true,recorded:false}};
   return {event:{id,type:'rework_compression',data},result:{ok:true,id,recorded:true}};
  });
 }
 return {dir,planCalls,reserve,reserveCall,reserveWave,closeInterrupted,submit,settle,settleCall,recordQualityFeedback,recordAdapterFault,recordQuotaSample,recordReworkCompression,view,recover,getPoolTokenCaps,setPoolTokenCap,poolIsolated:isolated};
}
module.exports={openLedger,readJournalReadOnly,checkWorkflow,consume,home,ensure,PERIOD,estimateBand,taskBand,outputPrior,poolCap,validateGroupLimits,USAGE_SOURCES,LEARNABLE_SOURCES,
 ROLE_GROUPS,QUALITY_SIGNAL_SOURCES,FAULT_KINDS,REWORK_ESTIMATORS,CANARY_GRADUATION_CALLS,CANARY_TRIP_FAULTS,DRIFT_WINDOW_SIZE,DRIFT_RESIDUAL_THRESHOLD,DRIFT_COOLDOWN_MS,trimmedMedian7,addQuotaBurnSample,estimateWindowTokens,buildPoolQuotaEstimates,roleToGroup,normalizeFamilyId};