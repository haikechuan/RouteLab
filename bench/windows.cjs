'use strict';
// Only isolated synthetic journals. Exercise real replay and create-if-absent across processes.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID,createHash}=require('node:crypto'),{spawnSync}=require('node:child_process');
const {openLedger,estimateBand,PERIOD}=require('../ledger.cjs');
const {childEnv}=require('../probes.cjs');
const id=()=>randomUUID()+':1:1';
const epoch=1780000000000;
if(process.argv[2]==='peer'){
 const dir=process.argv[3],clock=()=>epoch+1;
 const env={ROUTELAB_CODEX_TOKENS:'90000',ROUTELAB_CODEX_CALLS:'99'};
 const b=openLedger({dir,clock,env});
 const resets={codex:epoch+PERIOD};
 assert.equal(b.view({resets}).pools.codex.remaining.tokens,3500);
 assert.equal(b.view().pools.codex.remaining.calls,2);
 assert.equal(b.reserve({id:id(),pool:'codex',tokens:3501,resets}),'denied');
 const tighter=openLedger({dir,clock,env:{ROUTELAB_CODEX_TOKENS:'3000',ROUTELAB_CODEX_CALLS:'2'}});
 const k=id();
 assert.equal(tighter.reserve({id:k,pool:'codex',tokens:500,resets}),'reserved');
 tighter.submit(k,{id:'codex'});tighter.settle(k,'confirmed',500);
}else{
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-windows-'));
 try{windows(root);calibration(root);oldJournal(root)}
 finally{fs.rmSync(root,{recursive:true,force:true,maxRetries:3})}
 console.log('分池窗口与记账 · 跨进程固化、独立重置、跨窗记忆边界、旧事件与篡改拒绝通过。');
}
function spend(b,pool,tokens,actual,opts={}){
 const k=id();
 assert.equal(b.reserve({id:k,pool,tokens,...opts}),'reserved');
 b.submit(k,{id:pool});b.settle(k,'confirmed',actual);
}
function windows(root){
 let now=epoch;
 const clock=()=>now,dir=path.join(root,'caps');
 const a=openLedger({dir,clock,env:{ROUTELAB_CODEX_TOKENS:'5000',ROUTELAB_CODEX_CALLS:'3'}});
 const reset=now+60000;
 spend(a,'codex',1000,1500,{resets:{codex:reset}});
 const event=JSON.parse(fs.readFileSync(path.join(dir,'000000001.json'),'utf8')).event;
 assert.deepEqual(event.data.poolLimits,{calls:3,tokens:5000,apiCents:0});
 assert.equal(event.data.windowUntil,reset);
 assert.equal(a.view().floors.codex[1000],1500);
 const child=spawnSync(process.execPath,[__filename,'peer',dir],{env:childEnv(),windowsHide:true,timeout:5000});
 assert.equal(child.status,0,child.stderr.toString());
 now+=2;
 const b=openLedger({dir,clock,env:{}});
 const current=b.view({resets:{codex:now+1}});
 assert.equal(current.pools.codex.until,new Date(reset).toISOString());
 assert.deepEqual(current.pools.codex.limits,{calls:2,tokens:3000,apiCents:0});
 assert.equal(b.reserve({id:id(),pool:'codex',tokens:500,override:'exhaustion'}),'denied');
 assert.equal(b.reserve({id:id(),pool:'codex',tokens:500}),'denied');
 spend(b,'dsh',1000,2400,{resets:{dsh:now+1}});
 assert.equal(b.view().pools.dsh.resetSource,'budget');
 assert.equal(b.view().pools.dsh.until,null);
 assert.equal(b.view().pools.dsh.limits.calls,null);
 assert.equal(b.view().pools.dsh.remaining.calls,null);
 now=reset;
 let v=b.view({resets:{codex:now+PERIOD}});
 assert.deepEqual(v.floors.codex,{});assert.equal(v.floors.dsh[1000],2400);
 assert.equal(v.pools.codex.remaining.tokens,null);
 assert.equal(v.pools.codex.remaining.calls,null);
 assert.equal(v.pools.codex.spent.tokens,0);assert.equal(v.byPool.codex.tokens,2000);
 assert.equal(v.memory['codex:easy'].samples,2);
 spend(b,'codex',1000,1700,{resets:{codex:now+PERIOD}});
 now=epoch+PERIOD+3;v=b.view();
 assert.equal(v.spent.tokens,0);assert.equal(v.floors.codex[1000],1700);
 assert.equal(v.floors.dsh[1000],2400);
 assert.equal(v.pools.dsh.spent.tokens,2400);
 assert.equal(b.reserve({id:id(),pool:'codex',tokens:1000}),'denied');
 assert.equal(b.view({resets:{agy:now+PERIOD+1}}).pools.agy.resetSource,'idle');
 assert.equal(b.view({resets:{agy:now-1}}).pools.agy.resetSource,'idle');
 for(const name of ['ROUTELAB_DSH_CALLS','ROUTELAB_DSH_TOKENS']){
  const off=openLedger({dir:path.join(root,name),env:{[name]:'0'},clock});
  assert.equal(off.reserve({id:id(),pool:'dsh',tokens:500}),'denied');
 }
 const tiny=openLedger({dir:path.join(root,'tiny'),env:{ROUTELAB_DSH_TOKENS:'3000'},clock});
 assert.equal(tiny.reserve({id:id(),pool:'dsh',tokens:3000,estimate:10000,level:'normal',override:'borderline'}),'denied');
 assert.equal(tiny.reserve({id:id(),pool:'dsh',tokens:5000,estimate:6000,override:'borderline'}),'denied');
}
function calibration(root){
 let now=epoch;
 const b=openLedger({dir:path.join(root,'history'),clock:()=>now,env:{}});
 for(let n=0;n<=21;n++){
  const v=b.view(),memory=v.memory['codex:normal'],band=estimateBand(v.memory,'codex','normal',15000);
  assert.equal(band.samples,Math.min(n,20));
  assert(band.low<=band.expected&&band.expected<=band.high);
  if(n<3)assert.equal(band.expected,15000);
  else{
   assert.equal(band.source,'memory');assert(band.expected>15000);
   assert.equal(b.reserve({id:id(),pool:'codex',tokens:band.low-1,level:'normal',estimate:15000}),'denied');
  }
  if(n===21){assert.equal(memory.min,26000);assert.equal(memory.last,45000);break}
  spend(b,'codex',band.expected,25000+n*1000,{level:'normal',estimate:15000});
  now+=PERIOD;
 }
}
function oldJournal(root){
 const dir=path.join(root,'legacy');fs.mkdirSync(dir);
 let prev='start',seq=0;
 const put=(type,id,data)=>{
  const event={seq:++seq,prev,at:epoch,type,id,data};
  prev=createHash('sha256').update(JSON.stringify(event)).digest('hex');
  fs.writeFileSync(path.join(dir,String(seq).padStart(9,'0')+'.json'),JSON.stringify({event,digest:prev}));
 };
 const limits={calls:4,tokens:20000,apiCents:0};
 for(const fields of [{},{estimate:1000},{estimate:1000,level:'easy',override:'exhaustion'}]){
  const key=id();
  put('reserve',key,{pool:'codex',tokens:1000,apiCents:0,pid:12,limits,...fields});put('submit',key,null);
  put('confirmed',key,{tokens:1500,apiCents:0,manual:false});
 }
 const b=openLedger({dir,clock:()=>epoch+1,env:{}});
 assert.equal(b.view().memory['codex:easy'].samples,3);
 assert.equal(b.view().pools.codex.limits.tokens,20000);
 assert.equal(b.view().floors.codex[1000],1500);
 put('reserve',id(),{pool:'codex',tokens:1000,apiCents:0,pid:12,limits,poolLimits:{...limits,tokens:21000}});
 assert.throws(()=>b.view(),/账本异常/);
}
