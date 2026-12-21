'use strict';
const assert=require('node:assert/strict'),R=require('../router.js');
const s=R.init();
const v1=R.profile(s);
assert.deepEqual(R.validateProfile(v1),v1);
s.roleIds=[...R.defaultRoles,'accessibility'];s.roleLabels={accessibility:'可访问性'};
s.locked.push(false);s.tokens.push(2500);s.prefer.push('agy');
for(const a of Object.values(s.abilities))a.push(83);
const v2=R.profile(s),extended=R.validateProfile(v2);
assert.deepEqual(R.profile(extended),v2);
R.fit(extended,['codex']);assert.equal(extended.prefer.at(-1),'codex');
const t=(role,after=[],privacy='any')=>({role,level:'normal',text:'test',after,privacy});
{
 const state=R.init(),pricing={hit:0.5,miss:2,output:8},tiers={fast:'deepseek-flash'};
 Object.assign(state.pools.ds,{pricing,tiers});
 const original=R.need(state,'ds',1000000);
 for(const scene of Object.keys(R.presets)){
  R.applyPreset(state,scene);
  assert.deepEqual(state.pools.ds.pricing,pricing);
  assert.deepEqual(state.pools.ds.tiers,tiers);
  assert.deepEqual(R.need(state,'ds',1000000),original);
 }
 const pool=state.pools.codex;
 const cost=(left,week,month)=>R.opportunity({...pool,monthly:true},{left,week,month},{left:0,week:0,month:0},4000,R.defaults);
 assert.equal(cost(0,0,0),0);assert.equal(cost(-1,0,0),0);assert.equal(cost(0,1,0),5);
 for(const marginal of [false,true]){
  state.rules={marginal};
  for(const [parts,order] of [[[],[]],[[t(0)],[0]],[[t(0),t(1,[1])],[0,1]],[[t(0,[2]),t(1)],[1,0]]]){
   state.parts=parts;assert.deepEqual(R.plan(state).order,order);
  }
 }
}
s.parts=[t(R.defaultRoles.length,[2]),t(0,[],'local_only')];
assert.deepEqual(R.topology(s.parts),[1,0]);
assert.throws(()=>R.topology([t(0,[2]),t(0,[1])]),/循环/);
assert.equal(R.plan(s).paused,2);
const reversed=R.init();
reversed.parts=[t(1,[2]),t(0)];reversed.locked[0]=true;reversed.pools.agy.enabled=false;
const blocked=R.plan(reversed);
assert.equal(blocked.rows[0].reason,'等待前序任务 2');
for(const id of ['ds','codex'])assert.equal(blocked.quotes[0][id].block,'等待前序任务 2');
s.pools.ollama={kind:'local',enabled:true,used:0,models:['tiny']};s.abilities.ollama=s.prefer.map(()=>82);
const p=R.run(s);assert.equal(p.cash,0);assert.equal(p.paused,0);
assert(p.rows.every((r,i)=>r.index===i&&r.id==='ollama'));assert.equal(s.pools.ollama.used,12500);
assert.equal(R.guessRole('make a button'),0);assert.equal(R.guessRole('implement endpoint'),1);
assert.equal(R.split('Translate the distributed systems website documentation').length,1);
assert.equal(R.detect('translate concurrency docs').level,'easy');
assert.equal(R.detect('fix race condition').level,'hard');
assert.equal(R.apiCost({pricing:{hit:1,miss:2,output:5}},{input:1e6,cached:500000,output:1e6}),650);
s.telemetry={agy:{capabilities:{model:true,effort:false},models:['gemini-low']}};
const pick={id:'agy',level:'hard'},desktopModels=['gemini-high'];
assert.equal(R.recommend(s,pick,{desktopModels}).model,'gemini-high');
assert.equal(R.recommend(s,pick,{automatic:true,desktopModels}).model,'gemini-low');
assert.equal(R.recommend(s,pick,{automatic:true}).effort,null);
s.telemetry.agy.capabilities.model=false;
assert.equal(R.recommend(s,pick,{automatic:true}).model,null);
// Synthetic family examples, with explicit effort overriding the name.
for(const [id,list] of [
 ['agy',['gemini-hydrogen','gemini-carbon','gemini-neon']],
 ['agy',['Gemini Neon (Low)','Gemini Hydrogen (Medium)','Gemini Carbon (High)']],
 ['agy',['gemini-carbon-low','gemini-neon-medium','gemini-hydrogen-xhigh']],
 ['codex',['gpt-codex-mini','gpt-terra','gpt-astra']],
 ['codex',['gpt-luna','gpt-sol','gpt-codex-max']],
 ['ds',['deepseek-chat','deepseek-chat','deepseek-reasoner']]
]){
 const p=R.init();p.pools[id].models=[...list].reverse();
 for(const [i,level] of ['easy','normal','hard'].entries()){
  const a=R.recommend(p,{id,level});assert.equal(a.model,list[i]);assert(!a.notes.some(x=>x.includes('深度档')));
 }
}
const custom=R.init();custom.pools.agy.tiers={fast:'gemini-new',standard:'Gemini Other (Medium)',deep:'gemini-manual'};
const config=R.profile(custom);assert.deepEqual(R.profile(R.validateProfile(config)),config);
const withRoles=R.copy(v2);withRoles.pools.agy.tiers=custom.pools.agy.tiers;
assert.deepEqual(R.profile(R.validateProfile(withRoles)),withRoles);
custom.telemetry={agy:{capabilities:{model:true},models:['gemini-high','gemini-new','gemini-low']}};
assert.equal(R.recommend(custom,pick).model,'gemini-manual');
assert.equal(R.recommend(custom,{...pick,level:'easy'},{automatic:true}).model,'gemini-new');
assert.equal(R.recommend(custom,pick,{automatic:true}).model,'gemini-high');
for(const bad of [{other:'abc'},{deep:'--bad; command'},{fast:123},null,[]]){
 config.pools.agy.tiers=bad;assert.throws(()=>R.validateProfile(config));
}
const shared=R.init();
shared.pools.ds.models=['deepseek-flash','deepseek-v4-pro'];shared.pools.ds.cash=3;
shared.parts=[{...t(0),level:'easy'},{...t(0),level:'hard'}];
shared.prefer[0]='ds';shared.locked[0]=true;
assert.equal(R.plan(shared).paused,1);
assert.deepEqual(shared.parts.map(x=>R.recommend(shared,{...x,id:'ds'}).pool),['ds','ds']);
// Independent exhaustive comparison with no early return or upper-bound pruning.
function reference(s){
 // Independently remove one ready vertex at a time. Do not reuse plan's ordering.
 const order=[],tasks=R.describe(s),parts=s.parts;
 const key=i=>[-tasks[i].target,tasks[i].role,-tasks[i].n,parts[i].privacy||'any',String(parts[i].id??''),parts[i].text];
 const compare=(a,b)=>{
  const x=key(a),y=key(b);
  for(let j=0;j<x.length;j++)if(x[j]!==y[j])return x[j]<y[j]?-1:1;
  return 0;
 };
 while(order.length<tasks.length){
  const available=tasks.map(t=>t.index).filter(i=>!order.includes(i)&&parts[i].after.every(n=>order.includes(n-1)));
  if(s.rules?.marginal!==false)available.sort(compare);
  order.push(available[0]);
 }
 const sorted=order.map(i=>({...parts[i],after:parts[i].after.map(n=>order.indexOf(n-1)+1)}));
 const {picks,score}=exhaustive({...s,parts:sorted});
 return {picks:tasks.map(t=>picks[order.indexOf(t.index)]),score};
}
function exhaustive(state){
 const tasks=R.describe(state),ids=R.all(state),remaining={},initial=[];
 for(const id of ids)remaining[id]=R.available(state,id);
 const price=(task,id)=>R.quote(state,task,id,{free:state.rules?.marginal===false?R.available(state,id):remaining[id],state:R.status(state,id)});
 for(const task of tasks){
  let best;
  for(const id of ids){
   const q=price(task,id);
   if(q.q>0&&state.pools[id].enabled&&(!best||q.meets>best.meets||q.meets===best.meets&&q.affinity>best.affinity))best=q;
  }
  initial.push(task.fixed?task.preferred:best?.id);
 }
 let best,picks;
 function search(path,rank){
  const i=path.length;
  if(i===tasks.length){
   const k=rank.findIndex((v,i)=>v!==best?.[i]);
   if(!best||k>=0&&rank[k]>best[k]){best=rank;picks=path}
   return;
  }
  const task=tasks[i],h=+(task.level==='hard');
  if(!state.parts[i].after.some(n=>path[n-1]==='stop'))for(const id of ids){
   const q=price(task,id);
   if(q.block||q.keys.some(k=>remaining[id][k]<q.req[k]))continue;
   const diff=[+task.fixed,1,h,h* +q.meets,+q.meets,Math.round(q.score*1000),+(id===initial[i])];
   for(const k of q.keys)remaining[id][k]-=q.req[k];
   search([...path,id],rank.map((v,i)=>v+diff[i]));
   for(const k of q.keys)remaining[id][k]+=q.req[k];
  }
  search([...path,'stop'],rank);
 }
 search([],Array(7).fill(0));return {picks,score:best[5]};
}
let seed=2903,changes=0;
const rand=n=>(seed=seed*16807%2147483647)%n;
for(let i=0;i<500;i++){
 const s=R.init();s.mode=['quality','balanced','value'][rand(3)];
 for(const k of ['codex','agy'])Object.assign(s.pools[k],{left:rand(80)+5,week:rand(50)+5,minutes:rand(300)+1,weekMinutes:rand(10080)+1});
 s.pools.ds.cash=rand(30);s.locked=s.locked.map(()=>!rand(5));
 s.parts=Array.from({length:rand(4)+1},(_,j)=>({...t(rand(R.roles.length),j&&!rand(3)?[1+rand(j)]:[]),level:['easy','normal','hard'][rand(3)],tokens:rand(30000)+1}));
 const actual=state=>{
  const p=R.plan(state);
  return {picks:p.rows.map(x=>x.id),score:p.scoreUnits};
 };
 const a=actual(s),legacy={...s,rules:{marginal:false}},b=actual(legacy);
 assert.deepEqual(a,reference(s),'marginal fixture '+i);
 assert.deepEqual(b,reference(legacy),'static fixture '+i);
 if(String(a.picks)!==String(b.picks))changes++;
}
assert(changes>0);
let adjusted=0;
for(let i=0;i<1000;i++){
 const s=R.init();R.applyPreset(s,i%2?'tight':'daily');
 s.pools.ds.cash=rand(20);
 s.pools.codex.minutes=1+rand(300);s.pools.agy.minutes=1+rand(300);
 s.parts=Array.from({length:2+rand(5)},(_,j)=>({...t(rand(R.roles.length)),text:'item '+j,
  level:['easy','normal','hard'][rand(3)],tokens:rand(4)?rand(35000)+1:12000}));
 const a=R.plan(s),idx=s.parts.map((_,j)=>j);
 for(let j=idx.length-1;j>0;j--){const k=rand(j+1);[idx[j],idx[k]]=[idx[k],idx[j]]}
 const b=R.plan({...s,parts:idx.map(j=>s.parts[j])});
 assert.equal(a.scoreUnits,b.scoreUnits);
 assert.deepEqual(idx.map(j=>a.rows[j].id),b.rows.map(x=>x.id));
 assert.deepEqual(idx.map(j=>a.quotes[j]),b.quotes);
 for(const row of a.quotes)for(const q of Object.values(row)){
  assert.equal(Math.round((q.opportunityCost-q.baseOpportunityCost)*1000)/1000,q.marginalDelta);
  if(q.marginalDelta>0)adjusted++;
 }
}
assert(adjusted>0);
const equal=R.init();equal.locked[0]=true;equal.prefer[0]='ds';equal.pools.ds.cash=6;
equal.parts=['z','a'].map(text=>({...t(0),text,tokens:10000}));
const expected=R.plan(equal).rows.map(x=>x.id);
assert.deepEqual(expected,['stop','ds']);
const ranks=R.tieRanks(equal.parts);
assert.deepEqual(R.plan({...equal,parts:equal.parts.map((p,i)=>({...p,text:'',tieRank:ranks[i]}))}).rows.map(x=>x.id),expected);
const demand=R.need(s,'codex',4000);
assert.deepEqual(demand,{left:2,week:1});
assert.equal(R.opportunity(s.pools.codex,demand,{left:0,week:0},4000,R.defaults),5);
console.log('DAG、角色、分档、500 组双模式穷举与 1,000 组随机置换通过。分配变化',changes);
