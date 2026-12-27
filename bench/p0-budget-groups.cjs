'use strict';
// Task 0.1 regression tests: three-layer resource identity and nullable dual-dimension shared budget groups.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto'),{spawnSync}=require('node:child_process');
const A=require('../adapters.cjs');
const K=require('../routing-kernel.cjs');
const MF=require('../model-filter.cjs');
const {createRoutingKernel}=K;
const R=require('../router.js');
const {openLedger,validateGroupLimits}=require('../ledger.cjs');
const {openWorkflowStore,hash}=require('../workflow-store.cjs');
const {createWave}=require('../workflow.cjs');
const {childEnv}=require('../probes.cjs');
const key=()=>randomUUID()+':1:1';
const epoch=1780000000000;

// Register a second logical pool sharing adapterId='dsh' and budgetGroupId='acct-dsh'.
const dshBase=A.get('dsh');
A.register({
 ...dshBase,
 id:'dsh2',
 poolId:'dsh2',
 adapterId:'dsh',
 budgetGroupId:'acct-dsh',
 name:'DSH Window 2'
});

if(process.argv[2]==='peer'){
 const dir=process.argv[3];
 const b=openLedger({dir,clock:()=>epoch+50,env:{}});
 const v=b.view();
 assert.deepEqual(v.budgetGroups['acct-dsh'].limits,{maxCalls:2,maxTokens:3000});
 assert.deepEqual(v.budgetGroups['acct-dsh'].remaining,{calls:1,tokens:1500});
 assert.equal(b.reserve({id:key(),pool:'dsh2',tokens:1501}),'denied');
 const k=key();
 assert.equal(b.reserve({id:k,pool:'dsh2',tokens:1500}),'reserved');
 b.submit(k,{id:'dsh2'});b.settle(k,'confirmed',1200);
 process.exit(0);
}

function testIdentity(){
 const d1=A.identityOf('dsh',{dsh:'acct-dsh'});
 const d2=A.identityOf('dsh2');
 const cx=A.identityOf('codex');
 assert.deepEqual(d1,{adapterId:'dsh',poolId:'dsh',budgetGroupId:'acct-dsh'});
 assert.deepEqual(d2,{adapterId:'dsh',poolId:'dsh2',budgetGroupId:'acct-dsh'});
 assert.deepEqual(cx,{adapterId:'codex',poolId:'codex',budgetGroupId:'codex'});
 assert.equal(A.collaborationKind(['dsh','dsh2'],{dsh:'acct-dsh'}),'same_group_multi_window');
 assert.equal(A.collaborationKind(['dsh','codex'],{dsh:'acct-dsh'}),'heterogeneous_multi_group');
 assert.equal(A.collaborationKind(['dsh']),'single_pool');
 assert.throws(()=>A.register({...dshBase,id:'__proto__'}));
 assert.throws(()=>A.register({...dshBase,id:'constructor'}));
 assert.throws(()=>A.register({...dshBase,id:'bad_pool',poolId:'other_pool'}));
 assert.throws(()=>A.register({...dshBase,id:'bad_grp',budgetGroupId:'__proto__'}));
 assert.throws(()=>A.identityOf('constructor'));
}

function testValidation(){
 assert.deepEqual(validateGroupLimits({maxCalls:null,maxTokens:null}),{maxCalls:null,maxTokens:null});
 assert.deepEqual(validateGroupLimits({maxCalls:2,maxTokens:null}),{maxCalls:2,maxTokens:null});
 assert.deepEqual(validateGroupLimits({maxCalls:null,maxTokens:5000}),{maxCalls:null,maxTokens:5000});
 assert.deepEqual(validateGroupLimits({maxCalls:0,maxTokens:0}),{maxCalls:0,maxTokens:0});
 for(const bad of [
  null,[],{},{maxCalls:1},{maxTokens:100},{maxCalls:1,maxTokens:100,extra:1},
  {maxCalls:NaN,maxTokens:null},{maxCalls:Infinity,maxTokens:null},{maxCalls:-1,maxTokens:null},
  {maxCalls:1.5,maxTokens:null},{maxCalls:'1',maxTokens:null},
  {maxCalls:null,maxTokens:NaN},{maxCalls:null,maxTokens:Infinity},{maxCalls:null,maxTokens:-1},
  {maxCalls:null,maxTokens:10.5},{maxCalls:null,maxTokens:Number.MAX_SAFE_INTEGER+1}
 ])assert.throws(()=>validateGroupLimits(bad));
}

function testSharedCapsAndWaveRollback(root){
 // Shared maxCalls=1 across dsh & dsh2 -> pool A consumes 1 call, pool B denied immediately.
 const dir1=path.join(root,'calls');
 const b1=openLedger({dir:dir1,clock:()=>epoch,env:{},
  poolGroups:{dsh:'acct-dsh',dsh2:'acct-dsh'},
  budgetGroups:{'acct-dsh':{maxCalls:1,maxTokens:null}}});
 const k1=key();
 assert.equal(b1.reserve({id:k1,pool:'dsh',tokens:500}),'reserved');
 assert.equal(b1.reserve({id:key(),pool:'dsh2',tokens:500}),'denied');
 b1.submit(k1,{id:'dsh'});b1.settle(k1,'confirmed',500);
 const v1=b1.view();
 assert.equal(v1.budgetGroups['acct-dsh'].exhausted,true);
 assert.equal(v1.budgetGroups['acct-dsh'].remaining.calls,0);
 assert.equal(v1.budgetGroups['acct-dsh'].remaining.tokens,null);
 assert.equal(b1.reserve({id:key(),pool:'dsh2',tokens:100}),'denied');
 // Distinct budget group codex is unaffected.
 assert.equal(b1.reserve({id:key(),pool:'codex',tokens:500}),'reserved');

 // Shared maxTokens=3000 with maxCalls=null -> tokens enforced across group, calls unlimited.
 const dir2=path.join(root,'tokens');
 const b2=openLedger({dir:dir2,clock:()=>epoch,env:{},
  poolGroups:{dsh:'acct-dsh',dsh2:'acct-dsh'},
  budgetGroups:{'acct-dsh':{maxCalls:null,maxTokens:3000}}});
 const k2=key();
 assert.equal(b2.reserve({id:k2,pool:'dsh',tokens:1800}),'reserved');
 assert.equal(b2.reserve({id:key(),pool:'dsh2',tokens:1201}),'denied');
 b2.submit(k2,{id:'dsh'});b2.settle(k2,'confirmed',1800);
 assert.equal(b2.view().budgetGroups['acct-dsh'].remaining.calls,null);
 assert.equal(b2.view().budgetGroups['acct-dsh'].remaining.tokens,1200);
 assert.equal(b2.reserve({id:key(),pool:'dsh2',tokens:1200}),'reserved');

 // reserveWave rolls back atomically when sibling exhausts the shared budget group.
 const dir3=path.join(root,'wave-rollback');
 const b3=openLedger({dir:dir3,clock:()=>epoch,env:{},
  poolGroups:{dsh:'acct-dsh',dsh2:'acct-dsh'},
  budgetGroups:{'acct-dsh':{maxCalls:1,maxTokens:null}}});
 const wfId=randomUUID(),planId=randomUUID();
 const scope={workflowId:wfId,workflowLimits:{calls:4,tokens:50000}};
 const pair=['dsh','dsh2'].map((pool,i)=>({...scope,id:planId+':'+(i+1)+':1',pool,tokens:1000}));
 assert.equal(b3.reserveWave(pair,0),'denied');
 assert.equal(b3.view(scope).workflow.remaining.calls,4);
 assert.equal(b3.view().held.calls,0);
 assert.equal(b3.view().budgetGroups['acct-dsh'].spent.calls,0);
 assert.equal(b3.view().budgetGroups['acct-dsh'].held.calls,0);

 // Fully unbounded group ({ maxCalls: null, maxTokens: null }) still tracks usage.
 const dir4=path.join(root,'unbounded');
 const b4=openLedger({dir:dir4,clock:()=>epoch,env:{},
  poolGroups:{dsh:'acct-dsh',dsh2:'acct-dsh'},
  budgetGroups:{'acct-dsh':{maxCalls:null,maxTokens:null}}});
 const k4=key();
 assert.equal(b4.reserve({id:k4,pool:'dsh',tokens:500}),'reserved');
 b4.submit(k4,{id:'dsh'});b4.settle(k4,'confirmed',600);
 const v4=b4.view();
 assert.deepEqual(v4.budgetGroups['acct-dsh'].remaining,{calls:null,tokens:null});
 assert.equal(v4.budgetGroups['acct-dsh'].spent.calls,1);
 assert.equal(v4.budgetGroups['acct-dsh'].spent.tokens,600);
 assert.equal(v4.budgetGroups['acct-dsh'].exhausted,false);
}

function testUnknownFreezePropagation(root){
 const dir=path.join(root,'freeze');
 const b=openLedger({dir,clock:()=>epoch,env:{},
  poolGroups:{dsh:'acct-dsh',dsh2:'acct-dsh'},
  budgetGroups:{'acct-dsh':{maxCalls:4,maxTokens:10000}}});
 const k=key();
 assert.equal(b.reserve({id:k,pool:'dsh',tokens:1000}),'reserved');
 b.submit(k,{id:'dsh'});b.settle(k,'unknown');
 const v=b.view();
 assert.equal(v.budgetGroups['acct-dsh'].frozen,true);
 assert.equal(v.budgetGroups['acct-dsh'].status,'unknown_frozen');
 assert(v.blockedGroups.includes('acct-dsh'));
 assert(v.blocked.includes('dsh'));
 assert(v.blocked.includes('dsh2'));
 // Same group sibling pool is immediately denied.
 assert.equal(b.reserve({id:key(),pool:'dsh2',tokens:500}),'denied');
 // Distinct budget group can still reserve cleanly.
 const kc=key();
 assert.equal(b.reserve({id:kc,pool:'codex',tokens:500}),'reserved');
 b.submit(kc,{id:'codex'});b.settle(kc,'confirmed',500);
 // Manual reconciliation unfreezes the group.
 b.settle(k,'confirmed',900,0,true);
 const vAfter=b.view();
 assert.equal(vAfter.budgetGroups['acct-dsh'].frozen,false);
 assert.equal(vAfter.budgetGroups['acct-dsh'].status,'active');
 assert.equal(b.reserve({id:key(),pool:'dsh2',tokens:500}),'reserved');
}

function testCrossProcessReplay(root){
 const dir=path.join(root,'peer');
 let now=epoch;
 const b=openLedger({dir,clock:()=>now,env:{},
  poolGroups:{dsh:'acct-dsh',dsh2:'acct-dsh'},
  budgetGroups:{'acct-dsh':{maxCalls:2,maxTokens:3000}}});
 const k=key();
 assert.equal(b.reserve({id:k,pool:'dsh',tokens:1500}),'reserved');
 b.submit(k,{id:'dsh'});b.settle(k,'confirmed',1500);
 const child=spawnSync(process.execPath,[__filename,'peer',dir],{env:childEnv(),windowsHide:true,timeout:10000});
 assert.equal(child.status,0,child.stderr.toString());
 now=epoch+60;
 const v=b.view();
 assert.equal(v.budgetGroups['acct-dsh'].exhausted,true);
 assert.deepEqual(v.budgetGroups['acct-dsh'].remaining,{calls:0,tokens:300});
 assert.equal(b.reserve({id:key(),pool:'dsh',tokens:100}),'denied');
}

async function testCollaborationTypeAndWaveSelect(root){
 // Direct selectWave respects shared budget group capacity across both branches.
 const baseCand=(pool,budgetGroupId)=>({
  pool,adapterId:pool==='dsh2'?'dsh':pool,budgetGroupId,
  localBudget:true,fresh:true,isolatedReview:true,risks:[],score:90,ability:87,expectedTokens:1000,headroom:95
 });
 const sharedGroups={'acct-dsh':{frozen:false,remaining:{calls:1,tokens:5000}},codex:{frozen:false,remaining:{calls:4,tokens:5000}}};
 assert.equal(R.selectWave([[baseCand('dsh','acct-dsh'),baseCand('dsh2','acct-dsh')],[baseCand('dsh','acct-dsh'),baseCand('dsh2','acct-dsh')]],
  {calls:2,tokens:5000,budgetGroups:sharedGroups}),null);
 const mixed=R.selectWave([[baseCand('dsh','acct-dsh'),baseCand('codex','codex')],[baseCand('dsh2','acct-dsh'),baseCand('codex','codex')]],
  {calls:2,tokens:5000,budgetGroups:sharedGroups});
 assert.equal(mixed.length,2);
 assert.deepEqual(new Set(mixed.map(x=>x.pool)),new Set(['dsh','codex']));

 // Workflow preview surfaces collaborationType for same_group_multi_window vs heterogeneous_multi_group.
 const req='Design an offline ledger check';
 const dshOk={state:'ok',models:['deepseek-flash'],cliReady:true,loginState:'operator_confirmed',walletBinding:'unbound',capabilities:{structured:true}};
 const codexOk={state:'ok',models:['gpt-6.2-sol'],windows:[300,10080].map(minutes=>({minutes,remaining:90,reset:null}))};

 const liveSnap=MF.buildRoutingSnapshot({
  telemetry:{at:new Date().toISOString(),codex:{state:'missing',models:[],windows:[]},agy:{state:'missing',models:[],windows:[]},dsh:dshOk,dsh2:dshOk,ds:{state:'noKey',models:[]}},
  enabledPools:new Set(['dsh','dsh2'])
 });
 assert.equal(liveSnap.pools.dsh2,undefined,'Live snapshot must not admit unregistered clone pool dsh2');

 // Offline multi-window same-group collaboration via L1 kernel (no monkey-patching dispatchSnapshot).
 const simLedger=openLedger({dir:path.join(root,'sim-same-group'),env:{},
  poolGroups:{dsh:'acct-dsh',dsh2:'acct-dsh'},
  budgetGroups:{'acct-dsh':{maxCalls:4,maxTokens:160000}}});
 const simKernel=createRoutingKernel({ledger:simLedger});
 const sameGroupPlan=simKernel.advise({role:'proposal',difficulty:'medium'},{
  mode:'offline_sim',
  candidates:[
   {poolId:'dsh',adapterId:'dsh',budgetGroupId:'acct-dsh',model:'deepseek-flash',ability:88},
   {poolId:'dsh2',adapterId:'dsh',budgetGroupId:'acct-dsh',model:'deepseek-flash',ability:88}
  ],
  workflowBudget:{calls:4,tokens:160000}
 });
 assert.equal(sameGroupPlan.decision,'ALLOW');
 assert.equal(sameGroupPlan.selection.collaborationType,'same_group_multi_window');
 assert.equal(sameGroupPlan.selection.budgetGroupId,'acct-dsh');
 assert.equal(sameGroupPlan.selection.adapterId,'dsh');

 const makePreview=async(codexState,env={})=>{
  const origSnap=K.dispatchSnapshot;
  K.dispatchSnapshot=opts=>{
   const snap=origSnap(opts);
   if(opts.enabledPools.has('dsh2')&&opts.telemetry?.dsh2?.state==='ok'&&snap.pools?.dsh?.activeFamilies?.length){
    const d=snap.pools.dsh;
    snap.pools.dsh2={...d,poolId:'dsh2',budgetGroupId:opts.ledgerView?.poolGroups?.dsh2??'acct-dsh',
     remaining:opts.ledgerView?.pools?.dsh2?.remaining??d.remaining,
     activeFamilies:d.activeFamilies.map(f=>({...f,poolId:'dsh2'}))};
   }
   return snap;
  };
  try{
   const wfId=randomUUID(),sub=path.join(root,'wf-'+wfId);
   const store=openWorkflowStore({base:sub,workflowId:wfId});
   store.append(0,{type:'create',workflowId:wfId,workflowLimits:{calls:10,tokens:160000},requestHash:hash(req)});
   const ledger=openLedger({dir:path.join(sub,'ledger'),env,
    poolGroups:{dsh:'acct-dsh',dsh2:'acct-dsh'},
    budgetGroups:{'acct-dsh':{maxCalls:4,maxTokens:160000}}});
   const scan=async()=>({at:new Date().toISOString(),codex:codexState,agy:{state:'missing',models:[],windows:[]},
    dsh:dshOk,dsh2:dshOk,ds:{state:'noKey',models:[]}});
   const runner=createWave({store,ledger,scan,work:async()=>({content:'x',usage:{total:100}})});
   return await runner.preview(req);
  }finally{K.dispatchSnapshot=origSnap}
 };

 const sameGroup=await makePreview({state:'blocked',models:[],windows:[]});
 assert.equal(sameGroup.collaborationType,'same_group_multi_window');
 assert(sameGroup.assignments.every(a=>a.budgetGroupId==='acct-dsh'&&a.adapterId==='dsh'));

 const hetero=await makePreview(codexOk);
 assert.equal(hetero.collaborationType,'heterogeneous_multi_group');
 assert.equal(new Set(hetero.assignments.map(a=>a.budgetGroupId)).size,2);
}

async function main(){
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-p0-groups-'));
 try{
  testIdentity();
  testValidation();
  testSharedCapsAndWaveRollback(root);
  testUnknownFreezePropagation(root);
  testCrossProcessReplay(root);
  await testCollaborationTypeAndWaveSelect(root);
  console.log('P0-0.1 · three-layer identity, nullable dual-dimension budget groups, freeze propagation and collaborationType passed.');
 }finally{
  fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
 }
}
main().catch(err=>{console.error(err);process.exitCode=1});
