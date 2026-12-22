'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {fork}=require('node:child_process'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {openLedger,PERIOD}=require('../ledger.cjs');
const id=()=>randomUUID()+':1:1';
if(process.argv[2]==='race'){
 process.once('message',({dir,workflowId,i})=>{
  const book=openLedger({dir,env:{}}),key=id(),pool=['codex','agy','dsh'][i%3];
  const state=book.reserve({id:key,pool,tokens:500,workflowId,workflowLimits:{calls:1,tokens:90000}});
  if(state==='reserved'){book.submit(key,{id:pool});book.settle(key,'confirmed',60)}
  process.send(state,()=>process.disconnect());
 });
 process.send('ready');
}else main().catch(e=>{console.error(e);process.exitCode=1});
async function main(){
 const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-flow-ledger-'));
 try{
  const dir=path.join(tmp,'race'),workflowId=randomUUID(),children=[];
  const races=Array.from({length:20},()=>new Promise((resolve,reject)=>{
   const child=fork(__filename,['race'],{windowsHide:true,env:{...require('../probes.cjs').childEnv(),ROUTELAB_HOME:tmp}});
   let result;
   child.on('error',reject);
   child.on('message',msg=>{
    if(msg!=='ready'){result=msg;return}
    children.push(child);
    if(children.length===20)children.forEach((c,i)=>c.send({dir,workflowId,i}));
   });
   child.on('exit',code=>code===0&&result?resolve(result):reject(Error('race failed')));
  }));
  const race=await Promise.all(races);
  assert.equal(race.filter(x=>x==='reserved').length,1);
  let now=1700000000000;
  const opts={dir:path.join(tmp,'windows'),env:{},clock:()=>now};
  const book=openLedger(opts),scope={workflowId,workflowLimits:{calls:4,tokens:2000}};
  const req={...scope,pool:'codex',tokens:500};
  const a=id();assert.equal(book.reserve({...req,id:a}),'reserved');
  book.submit(a,{id:'codex'});book.settle(a,'confirmed',710);
  assert.equal(book.settle(a,'confirmed',710),false);
  const same=a.split(':')[0]+':2:1';
  assert.equal(book.reserve({id:same,pool:'agy',tokens:500}),'denied');
  assert.equal(book.reserve({...req,id:same,workflowId:randomUUID()}),'denied');
  const b=id();
  assert.equal(book.reserve({...req,id:b}),'denied'); // same-window floor is 710
  assert.equal(book.reserve({...req,id:b,tokens:710,workflowLimits:{calls:3,tokens:1800}}),'reserved');
  book.submit(b,{id:'codex'});book.settle(b,'unknown');
  now+=2*PERIOD;
  const next=openLedger(opts);
  assert.equal(next.reserve({...req,id:id(),pool:'agy'}),'denied');
  const w=next.view(scope).workflow;
  assert.equal(w.unknown,1);assert.deepEqual(w.remaining,{calls:1,tokens:380});
  next.settle(b,'confirmed',570,0,true);
  assert.deepEqual(next.view(scope).workflow.remaining,{calls:1,tokens:520});
  assert.equal(next.reserve({...req,id:id(),tokens:521}),'denied');
  const c=id();
  assert.equal(next.reserve({...req,id:c}),'reserved');next.settle(c,'not_submitted');
  assert.deepEqual(next.view(scope).workflow.remaining,{calls:1,tokens:520});
  const d=id();assert.equal(next.reserve({...req,id:d}),'reserved');next.submit(d,{id:req.pool});
  next.settle(d,'not_submitted');
  assert.equal(next.reserve({...req,id:id()}),'denied');
  assert.equal(next.view(scope).workflow.remaining.calls,0);
  assert.throws(()=>next.reserve({...req,id:id(),workflowLimits:undefined}));
  assert.throws(()=>next.reserve({...req,id:id(),workflowId:undefined}));
  const unbound=id();
  assert.equal(next.reserve({id:unbound,pool:'agy',tokens:600}),'reserved');
  next.settle(unbound,'not_submitted');
  assert.equal(next.reserve({...req,id:unbound.split(':')[0]+':1:2',workflowId:randomUUID()}),'denied');
  const global=openLedger({dir:path.join(tmp,'global'),env:{ROUTELAB_SHARED_CALLS:'1'}});
  assert.equal(global.reserve({...req,id:id()}),'reserved');
  assert.equal(global.reserve({...req,id:id(),pool:'agy',workflowId:randomUUID()}),'denied');
  console.log('Workflow ledger · 20 processes, 1 winner; binding, tighter lifetime limits, unknown across reset and global caps passed.');
 }finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3})}
}
