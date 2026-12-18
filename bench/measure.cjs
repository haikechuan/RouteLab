'use strict';
const old=require('./previous.cjs'), R=require('../router.js'),assert=require('node:assert/strict');
let seed=4117;
const rand=n=>(seed=seed*16807%2147483647)%n;
const sample=(n,m,scene='daily')=>{
 const s=R.init();s.rules={marginal:false};R.applyPreset(s,scene);
 for(let j=3;j<m;j++)R.addModel(s,'Extra'+j,j%2?'api':'subscription');
 s.parts=Array.from({length:n},(_,i)=>({...s.parts[i%3],level:['easy','hard','normal'][i%3]}));return s;
};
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
 for(const k of ['rows','cash','tokens','paused','review','allocation'])assert.deepEqual(b[k],a[k],'case '+n+' key '+k);
}
const results=[];
for(const [n,m,scene,reps] of [[3,3,'daily',2000],[4,3,'apiTiny',1400],[6,3,'daily',300],[6,6,'daily',3],[6,6,'tight',3],[6,3,'zero',500]]){
 const state=sample(n,m,scene);
 assert.deepEqual(R.plan(state).rows,old.plan(state).rows);
 const time=(fn,k)=>{
  let check=0;
  const start=performance.now();
  for(let i=0;i<k;i++)check+=fn(state).tokens;
  assert(check>=0);
  return (performance.now()-start)*1000/k;
 };
 const current=[],baseline=[];
 time(old.plan,Math.min(reps,20));time(R.plan,100);
 for(let i=0;i<11;i++){
   if(i%2)baseline.push(time(old.plan,reps));
   current.push(time(R.plan,Math.max(reps,250)));
   if(!(i%2))baseline.push(time(old.plan,reps));
 }
 const med=a=>+a.sort((a,b)=>a-b)[5].toFixed(3);
 const before=med(baseline),after=med(current);
 results.push({n,m,scene,before,after,speedup:+(before/after).toFixed(2)});
}
console.log(JSON.stringify({node:process.version,at:new Date(),count,paths,unit:'microseconds / plan, median of 11 batches',results},null,2));
