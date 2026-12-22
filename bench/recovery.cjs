'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {spawnSync}=require('node:child_process'),{randomUUID}=require('node:crypto');
const {reconcile}=require('../recovery.cjs'),{openLedger,PERIOD}=require('../ledger.cjs');
const limits={calls:10,tokens:3000,apiCents:9};
if(process.argv[2]){
 const [phase,dir,id]=process.argv.slice(2);
 if(phase==='wave'){
  const book=openLedger({dir,env:{}}),scope={workflowId:id,workflowLimits:{calls:2,tokens:2000}};
  const pair=['codex','agy'].map((pool,i)=>({...scope,id:id+':'+(i+1)+':1',pool,tokens:800}));
  assert.equal(book.reserveWave(pair,0),'reserved');
  book.submit(pair[0].id,{id:'codex'});
  process.exit(71);
 }
 const b=openLedger({dir,limits});
 assert.equal(b.reserve({id,pool:'ds',tokens:1000,apiCents:3}),'reserved');
 if(phase!=='reserved')b.submit(id,{id:'ds'});
 if(phase==='confirmed')b.settle(id,'confirmed',82,1);
 process.exit(71); // Deliberately skip any graceful shutdown.
}
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rl-crash-'));
try{
 const waveDir=path.join(dir,'wave'),workflowId=randomUUID();
 const killed=spawnSync(process.execPath,[__filename,'wave',waveDir,workflowId],{windowsHide:true,timeout:5000,env:require('../probes.cjs').childEnv()});
 assert.equal(killed.status,71);
 const wave=openLedger({dir:waveDir,env:{}});
 assert.equal(wave.recover(),2);
 const after=wave.view({workflowId,workflowLimits:{calls:2,tokens:2000}}).workflow;
 assert.equal(after.unknown,1);assert.equal(after.held.calls,1);assert.equal(after.remaining.tokens,1200);
 fs.rmSync(waveDir,{recursive:true,force:true});
 const keys=[];
 for(const phase of ['confirmed','reserved','submitted']){
  const id=randomUUID()+':1:1';keys.push(id);
  const r=spawnSync(process.execPath,[__filename,phase,dir,id],{windowsHide:true,timeout:5000,env:require('../probes.cjs').childEnv()});
  assert.equal(r.status,71,r.stderr.toString());
 }
 const b=openLedger({dir,limits});
 assert.equal(b.recover(),2);assert.equal(b.recover(),0);
 const x=b.view();assert.equal(x.blocked[0],'ds');
 assert.equal(x.pending.length,1);assert.equal(x.pending[0].state,'unknown');
 assert.equal(x.remaining.apiCents,5);assert.equal(x.spent.tokens,82);
 assert.equal(b.reserve({id:randomUUID()+':1:1',pool:'ds',tokens:100,apiCents:1}),'denied');
 assert.throws(()=>b.settle(keys[2],'confirmed',23,1));
 const future=openLedger({dir,limits,clock:()=>Date.now()+PERIOD+100});
 assert.equal(future.view().held.apiCents,3);
 assert.throws(()=>reconcile(['--resolve',keys[2],'0','1','--checked-receipt'],future));
 const cmd=['--resolve',keys[2],'23','1','--checked-receipt'];
 const v=reconcile(cmd,future);
 assert.equal(v.held.apiCents,0);assert.equal(v.spent.apiCents,1);
 assert.equal(reconcile(cmd,future).revision,v.revision);
 assert.equal(future.reserve({id:keys[2],pool:'ds',tokens:1,apiCents:1}),'duplicate');
 const root=fs.mkdtempSync(path.join(dir,'scratch-'));
 const alias=path.join(dir,'alias');
 try{fs.symlinkSync(root,alias,'junction');assert.throws(()=>openLedger({dir:alias,limits}).view())}
 catch(e){if(e.code!=='EPERM'||process.platform!=='win32')throw e}
 console.log('Recovery · released unsent, held ambiguous across rollover, preserved confirmed, refused late charge.');
}finally{fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})}
