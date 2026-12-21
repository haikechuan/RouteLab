'use strict';
// Append-only local journal. Atomic create-if-absent of the next event is the
// compare-and-swap. No process owns a filesystem lock while a provider runs.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {randomUUID,createHash}=require('node:crypto');
const {rootOf}=require('./approve.cjs');
const A=require('./adapters.cjs');
const PERIOD=300*60000, units=['calls','tokens','apiCents'];
const validPool=pool=>A.has(pool)||A.validSlug(pool);
const validId=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}:[1-6]:[12]$/;
const hash=raw=>createHash('sha256').update(raw).digest('hex');
const terminal=r=>['confirmed','not_submitted'].includes(r.state);
const zero=()=>({calls:0,tokens:0,apiCents:0});
const integer=(n,max=1e12)=>Number.isSafeInteger(n)&&n>=0&&n<=max;
const corrupt=()=>{throw Error('共享账本异常，已停止派单。请保留原目录并核对记录。')};
const keys=(obj,list)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&
 Object.keys(obj).length===list.length&&list.every(k=>Object.hasOwn(obj,k));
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
function validCaps(x){
 return keys(x,units)&&integer(x.calls,10000)&&integer(x.tokens,1e9)&&integer(x.apiCents,1e7);
}
function live(pid){
 try{process.kill(pid,0);return true}catch(e){return e.code!=='ESRCH'}
}
function apply(s,e){
 if(!keys(e,['seq','prev','at','type','id','data'])||e.seq!==s.seq+1||e.prev!==s.prev||
   !integer(e.at,1e15)||e.at<s.at||typeof e.id!=='string'||!validId.test(e.id))corrupt();
 const {data:d,type,id,at}=e,r=s.records.get(id);
 if(type==='reserve'){
  // Original v1 events had no separate estimate. The reserve was the estimate.
  const fields=['pool','tokens','apiCents','pid','limits'];
  if(r||!(keys(d,fields)||keys(d,[...fields,'estimate'])&&integer(d.estimate,d.tokens)&&d.estimate>0)||!validPool(d.pool)||
   !integer(d.tokens)||!d.tokens||!integer(d.apiCents)||d.pool!=='ds'&&d.apiCents||
   !integer(d.pid,4294967295)||!d.pid||!validCaps(d.limits))corrupt();
  if(!s.limits||at>=s.until){s.limits=d.limits;s.from=at;s.until=at+PERIOD}
  s.records.set(id,{id,...d,estimate:d.estimate??d.tokens,state:'reserved',at});
 }else{
  if(!r||terminal(r))corrupt();
  if(type==='confirmed'&&at>=s.until){s.from=at;s.until=at+PERIOD}
  if(type==='submit'&&r.state==='reserved'&&d===null)r.state='submitted';
  else if(type==='unknown'&&r.state==='submitted'&&d===null)r.state='unknown';
  else if(['confirmed','not_submitted'].includes(type)&&keys(d,['tokens','apiCents','manual'])&&
    integer(d.tokens)&&integer(d.apiCents)&&(!d.apiCents||r.pool==='ds')&&
    (type==='confirmed'?d.tokens>0&&r.state!=='reserved':!d.tokens&&!d.apiCents)&&
    d.manual===(r.state==='unknown')){
   Object.assign(r,d,{state:type,settledAt:at});
  }else corrupt();
 }
 s.seq=e.seq;s.at=e.at;s.prev=hash(JSON.stringify(e));
}
function summary(s,limits,now){
 if(now<s.at)throw Error('本机时间回退，请核对时间后重试。');
 const active=s.limits&&now<s.until;
 const known=new Set([...A.ids(),...[...s.records.values()].map(r=>r.pool)]);
 const floors=Object.fromEntries([...known].map(pool=>[pool,{}]));
 const byPool=Object.fromEntries([...known].map(pool=>[pool,zero()]));
 const heldByPool=Object.fromEntries([...known].map(pool=>[pool,zero()]));
 const cap=zero(),spent=zero(),held=zero(),remaining=zero(),pending=[],blocked=new Set(),inFlight=new Set();
 for(const k of units)cap[k]=active?Math.min(limits[k],s.limits[k]):limits[k];
 for(const r of s.records.values()){
  if(r.state==='not_submitted')continue;
  const paid=r.state==='confirmed';
  if(paid&&r.settledAt<(active?s.from:s.until))continue;
  const amounts=paid?spent:held;
  amounts.calls++;amounts.tokens+=r.tokens;amounts.apiCents+=r.apiCents;
  if(paid){
   const p=byPool[r.pool]??=zero();p.calls++;p.tokens+=r.tokens;p.apiCents+=r.apiCents;
   const bucket=floors[r.pool]??={};
   if(r.tokens>r.estimate)bucket[r.estimate]=Math.max(bucket[r.estimate]||0,r.tokens);
  }
  if(!paid){
   const h=heldByPool[r.pool]??=zero();h.calls++;h.tokens+=r.tokens;h.apiCents+=r.apiCents;
   const state=r.state==='submitted'&&!live(r.pid)?'unknown':r.state;
   pending.push({id:r.id,pool:r.pool,state,tokens:r.tokens,apiCents:r.apiCents});
   (state==='unknown'?blocked:inFlight).add(r.pool);
  }
 }
 for(const k of units)remaining[k]=Math.max(0,cap[k]-held[k]-spent[k]);
 return {revision:s.seq,limits:cap,spent,held,remaining,byPool,heldByPool,floors,until:active?new Date(s.until).toISOString():null,
  pending,blocked:[...blocked],inFlight:[...inFlight],overrun:units.filter(k=>held[k]+spent[k]>cap[k])};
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
function openLedger({dir=path.join(home(),'ledger'),limits=caps(),clock=Date.now}={}){
 if(!validCaps(limits))throw Error('无效共享上限。');
 limits={...limits};
 let highest=0;
 const name=i=>String(i).padStart(9,'0');
 function read(){
  const s={seq:0,at:0,prev:'start',records:new Map(),until:0};
  const root=ensure(dir,false);
  if(root){
   const list=fs.readdirSync(root);
   const files=list.filter(f=>/^\d{9}\.json$/.test(f)).sort();
   if(list.some(f=>!/^(\d{9}\.(?:json|ok)|\.pending-[a-f0-9-]{36})$/.test(f)||
    (f.endsWith('.ok')&&Number(f.slice(0,9))>files.length))||files.length>50000)corrupt();
   for(const f of files){
    if(f!==name(s.seq+1)+'.json')corrupt();
    const file=path.join(root,f),st=fs.lstatSync(file);
    if(!st.isFile()||st.size>2048)corrupt();
    const raw=fs.readFileSync(file,'utf8');
    let record;try{record=JSON.parse(raw)}catch{corrupt()}
    if(!keys(record,['event','digest'])||hash(JSON.stringify(record.event))!==record.digest)corrupt();
    apply(s,record.event);
   }
  }
  if(s.seq<highest)corrupt();
  highest=s.seq;
  return s;
 }
 function change(make){
  const root=ensure(dir,true);
  for(let tries=0;tries<96;tries++){
   const s=read(),at=clock(),v=summary(s,limits,at);
   const op=make(s,v);
   if(!op.event)return op.result;
   const event={seq:s.seq+1,prev:s.prev,at,...op.event};
   apply(s,event);
   const file=path.join(root,name(event.seq)),tmp=path.join(root,'.pending-'+randomUUID());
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
    return op.result;
   }finally{fs.unlinkSync(tmp)}
  }
  throw Error('共享账本繁忙，未获准发送。');
 }
 function view(){return summary(read(),limits,clock())}
 function reserve({id,pool,tokens,estimate=tokens,apiCents=0,revision}){
  return change((s,v)=>{
   if(s.records.has(id))return {result:'duplicate'};
   if(revision!==undefined&&revision!==v.revision)return {result:'changed'};
   if(tokens<(v.floors[pool]?.[estimate]??0)||v.blocked.includes(pool)||!v.remaining.calls||tokens>v.remaining.tokens||apiCents>v.remaining.apiCents||
    pool==='ds'&&apiCents===0)return {result:'denied'};
   return {event:{id,type:'reserve',data:{pool,tokens,estimate,apiCents,pid:process.pid,limits}},result:'reserved'};
  });
 }
 function submit(id,args){
  const token=Object.freeze({});
  change(s=>{
   const r=s.records.get(id);
   if(r?.state!=='reserved'||r.pid!==process.pid||r.pool!==args.id)throw Error('无可用预留。');
   return {event:{id,type:'submit',data:null}};
  });
  grants.set(token,{id:args.id,model:args.model,effort:args.effort,task:args.task});
  return token;
 }
 function settle(id,state,tokens=0,apiCents=0,manual=false){
  if(!['unknown','not_submitted','confirmed'].includes(state))throw Error('无效结算类型。');
  return change(s=>{
   const r=s.records.get(id);
   if(!r)throw Error('没有该笔预留。');
   if(terminal(r)||r.state==='unknown'&&!manual){
    if(r.state!==state||state!=='unknown'&&(r.tokens!==tokens||r.apiCents!==apiCents))throw Error('回执冲突，已拒绝重复入账。');
    return {result:false};
   }
   if((manual?r.state!=='unknown':r.pid!==process.pid)||state==='unknown'&&(tokens||apiCents))throw Error('无法确认该笔调用。');
   return {event:{id,type:state,data:state==='unknown'?null:{tokens,apiCents,manual}},result:true};
  });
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
 return {reserve,submit,settle,view,recover};
}
module.exports={openLedger,consume,home,ensure,PERIOD};
