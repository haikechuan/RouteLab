'use strict';
const old=require('./previous.cjs'), R=require('../router.js'),assert=require('node:assert/strict');
const {version}=require('../package.json');
const fs=require('node:fs'),path=require('node:path');
const initialSeed=4117;
let seed=initialSeed;
const rand=n=>(seed=seed*16807%2147483647)%n;
const sample=(n,m,scene='daily')=>{
 const s=R.init();s.rules={marginal:false};R.applyPreset(s,scene);
 for(let j=3;j<m;j++)R.addModel(s,'Extra'+j,j%2?'api':'subscription');
 s.parts=Array.from({length:n},(_,i)=>({...s.parts[i%3],level:['easy','hard','normal'][i%3]}));return s;
};
// Compare every legacy field and separately assert the additive stop diagnostics.
function legacyRows(rows,parts){
 return rows.map(({stopReasonCode,blockedBy,...row})=>{
  if(row.id==='stop'){
   assert.equal(typeof stopReasonCode,'string');
   const missing=(parts[row.index].after||[]).filter(n=>rows[n-1].id==='stop');
   assert.deepEqual(blockedBy,missing);
   if(missing.length)assert.equal(stopReasonCode,'blocked_by_dependency');
  }else assert.equal(stopReasonCode,undefined);
  return row;
 });
}
const count=4000,paths={independent:0,bounded:0};
for(let n=0;n<count;n++){
 const s=sample(rand(6)+1,rand(4)+3);
 const ids=R.all(s);
 s.mode=Object.keys(R.policies)[rand(3)];
 for(const id of ids){
  const p=s.pools[id];p.enabled=rand(5)>0;
  if(R.api(s,id)){p.cash=rand(40);p.rate=(1+rand(3000))/100;p.fast=rand(4)===0}
  else {p.week=rand(75);p.left=rand(80);p.monthly=!!rand(2);p.month=rand(40);p.minutes=1+rand(200)}
  s.abilities[id]=s.abilities[id].map(()=>rand(8)?70+rand(31):0);
 }
 s.prefer=s.prefer.map(()=>ids[rand(ids.length)]);
 s.locked=s.locked.map(()=>!rand(5));s.auto=!!rand(6);
 s.parts.forEach((p,i)=>{p.role=rand(3);p.level=['easy','normal','hard'][rand(3)];if(i&&rand(3)===0)p.after=[1+rand(i)];p.tokens=1+rand(33000)});
 const a=old.plan(s),b=R.plan(s);paths[b.solver]++;
 for(const k of ['rows','cash','tokens','paused','review','allocation'])assert.deepEqual(k==='rows'?legacyRows(b.rows,s.parts):b[k],a[k],'case '+n+' key '+k);
}
const results=[];
for(const [n,m,scene,reps] of [[3,3,'daily',2000],[4,3,'apiTiny',1400],[6,3,'daily',300],[6,6,'daily',3],[6,6,'tight',3],[6,3,'zero',500]]){
 const state=sample(n,m,scene);
 assert.deepEqual(legacyRows(R.plan(state).rows,state.parts),old.plan(state).rows);
 const marginal={...state,rules:{marginal:true}};
 // A reverse-numbered fork/join, with tasks 1..n-1 needing task n.
 const dag={...marginal,parts:state.parts.map((part,i)=>({...part,after:i===n-1?[]:i===0?[2,3]:[n]}))};
 const time=(fn,input,k)=>{
  let check=0;
  const start=performance.now();
  for(let i=0;i<k;i++)check+=fn(input).tokens;
  assert(check>=0);
  return (performance.now()-start)*1000/k;
 };
 const modes={static:state,marginal,dag};
 const samples={reference:[],static:[],marginal:[],dag:[]};
 time(old.plan,state,Math.min(reps,20));
 for(const input of Object.values(modes))time(R.plan,input,100);
 const runs=Math.max(reps,250);
 for(let i=0;i<11;i++){
   if(i%2)samples.reference.push(time(old.plan,state,reps));
   for(let j=0;j<3;j++){
    const key=Object.keys(modes)[(i+j)%3];
    samples[key].push(time(R.plan,modes[key],runs));
   }
   if(!(i%2))samples.reference.push(time(old.plan,state,reps));
 }
 const med=a=>+a.sort((a,b)=>a-b)[5].toFixed(3);
 const times=Object.fromEntries(Object.entries(samples).map(([key,a])=>[key,med(a)]));
 results.push({n,m,scene,runs,referenceRuns:reps,...times,staticSpeedup:+(times.reference/times.static).toFixed(2)});
}
const data={version,node:process.version,platform:process.platform,arch:process.arch,at:new Date(),seed:initialSeed,count,paths,
 unit:'microseconds / plan, median of 11 batches',modes:{reference:'previous.cjs static',static:'marginal:false',marginal:'marginal:true',dag:'marginal:true, reverse fork/join'},results};
const json=JSON.stringify(data,null,2)+'\n';
if(process.argv.includes('--write'))fs.writeFileSync(path.join(__dirname,'results.json'),json);
process.stdout.write(json);
