'use strict';
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const {hash,openWorkflowStore}=require('../workflow-store.cjs');
const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-flow-store-'));
try{
 const workflowId=randomUUID(),planId=randomUUID();
 const create={type:'create',workflowId,workflowLimits:{calls:10,tokens:60000},requestHash:hash('test')};
 const opts={base,workflowId},store=openWorkflowStore(opts);
 const start={type:'begin',planId,phase:'proposals',inputHash:hash('data')};
 const secret='synthetic body should only exist in outputs';
 const index=path.join(base,'workflows',workflowId),out=path.join(base,'outputs',workflowId);
 assert.throws(()=>openWorkflowStore({base,workflowId:'../'}));
 assert.throws(()=>store.append(0,{...create,text:secret}));
 store.append(0,create);assert.throws(()=>store.append(0,create));
 store.append(1,start);assert.throws(()=>store.append(2,start));
 const bodies=['codex','agy'].map((pool,i)=>({slot:i+1,pool,...store.save(secret+i)}));
 assert.throws(()=>store.content({...bodies[0],file:'../x'}));
 const finish={type:'finish',planId,artifacts:bodies};
 assert.throws(()=>store.append(2,{...finish,artifacts:[{...bodies[0],text:secret},bodies[1]]}));
 assert.throws(()=>store.append(2,{...finish,artifacts:[{...bodies[0],pool:'agy'},bodies[1]]}));
 store.append(2,finish);
 store.material(3,'draft',{plan:secret+'draft',repository:'local modules',packages:[]});
 assert.equal(openWorkflowStore(opts).snapshot().phase,'plan_review');
 assert.equal(store.content(bodies[0]),secret+0);
 for(const f of fs.readdirSync(index))assert(!fs.readFileSync(path.join(index,f),'utf8').includes(secret));
 const artifact=path.join(out,bodies[0].file);
 if(process.platform!=='win32'){
  assert.equal(fs.statSync(out).mode&0o777,0o700);
  assert.equal(fs.statSync(artifact).mode&0o777,0o600);
 }
 fs.writeFileSync(artifact,'tampered');
 assert.throws(()=>openWorkflowStore(opts).snapshot());
 fs.writeFileSync(artifact,secret+0);
 fs.unlinkSync(path.join(index,'00000004.json'));
 assert.throws(()=>openWorkflowStore(opts).snapshot());
 const other=randomUUID(),a=openWorkflowStore({base,workflowId:other});
 a.append(0,{...create,workflowId:other});a.append(1,start);
 const reopened=openWorkflowStore({base,workflowId:other});
 assert.equal(reopened.snapshot().state,'running');
 assert.equal(reopened.recover(2).state,'interrupted');
 assert.throws(()=>a.append(2,finish));assert.throws(()=>a.append(3,start));
 console.log('Workflow store · body isolation, stale events, artifact tampering, truncation and interrupted recovery passed.');
}finally{fs.rmSync(base,{recursive:true,force:true})}
