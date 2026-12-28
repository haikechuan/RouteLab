'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {fixture,inventory,frame,task}=require('./support.cjs'),T=require('../telemetry.cjs'),A=require('../adapters.cjs');
const {buildPoolStatusSnapshot:build}=require('../pool-status.cjs');
test('status and operator agree, polling does not probe, stale plans fail closed',async t=>{
 let now=Date.now(),calls=0;
 const data={...inventory(),at:new Date(now).toISOString(),mcode:{state:'login',detected:true,cliReady:true,models:[],loginState:'unverified'}};
 const f=await fixture(t,{clock:()=>now,scan:async()=>{calls++;return structuredClone(data)}});
 const h=await f.peer(),scan=await f.ui('scan');
 assert.equal(scan.agyPartner,undefined);
 const state=await f.ui('state'),status=await h('status');
 assert.deepEqual(status.pools,state.pools);
 const {codex,mcode,agyPartner}=status.pools;
 assert.equal(codex.eligible,true);assert.equal(mcode.detected,true);assert.equal(mcode.eligible,false);
 assert.equal(mcode.modelCount,0);assert.equal(mcode.localLedger.pct,100);
 assert.deepEqual(agyPartner.blockers,['partner_disabled']);
 for(const age of [74999,75000,75001,95000]){
  now=Date.parse(data.at)+age;
  const pool=(await f.ui('state')).pools.codex;
  assert.equal(pool.vendorQuota.isStale,age>=75000);assert.equal(pool.eligible,age<75000);
 }
 assert.equal(calls,1);
 assert.equal((await h('plan',{tasks:[task()]})).paused,1);
});
test('official reset is fixed at sampling, partner identity and probe-only discovery',async()=>{
 const now=Date.now(),t={...inventory(),at:new Date(now).toISOString()};
 const reset=new Date(now+1000).toISOString();
 t.codex.windows[0].reset=reset;
 for(const age of [-1,0,999,1000,1001]){
  const q=T.quotaFreshness(t.at,t.codex.windows,now+age);
  assert.equal(q.expiresAt,now+1000);assert.equal(q.isStale,age<0||age>=1000);
 }
 const p=frame(['claude-sonnet-5-5-medium']);t.agy={...p,groups:['Gemini','Partner'],selectedGroup:'Gemini',
  groupWindows:p.windows.map(w=>({...w,group:'Partner'}))};
 const {agyPartner:a}=build({telemetry:t,env:{ROUTELAB_AGY_PARTNER:'1'},nowMs:now});
 assert.equal(a.id,'agyPartner');assert.equal(a.parentPoolId,'agy');assert.equal(a.adapterId,'agy');assert.equal(a.budgetGroupId,'agy_partner');
 assert.equal(a.enabled,true);assert.equal(a.vendorQuota.windows.length,2);
 for(const file of [undefined,'mock']){
  const r=await T.readLedgerCli(A.get('qoder'),file,()=>assert.fail());
  assert.equal(r.state,file?'probe_only':'missing');assert.equal(r.detected,!!file);
 }
});
test('dynamic adapters appear without a client whitelist',t=>{
 const list=A.all();t.mock.method(A,'all',()=>[...list,{...A.get('qoder'),id:'fixturealt',name:'Fixture'}]);
 const tel={...inventory(),fixturealt:{state:'probe_only',detected:true,models:[]}};
 const p=build({telemetry:tel}).fixturealt;
 assert.equal(p.detected,true);assert.equal(p.eligible,false);assert.equal(p.name,'Fixture');
});

test('zero global headroom, unlimited global budget and frozen shared groups are separate',()=>{
 const nowMs=Date.now(),telemetry={...inventory(),at:new Date(nowMs).toISOString()};
 const view={pools:{codex:{remaining:{calls:4,tokens:80000}}},global:{remaining:{calls:null,tokens:null}},poolGroups:{codex:'shared'}};
 const status=()=>build({telemetry,ledgerView:view,nowMs}).codex;
 assert(status().eligible);
 view.global.remaining.calls=0;assert(status().blockers.includes('quota_exhausted'));
 view.global.remaining.calls=null;
 view.budgetGroups={shared:{frozen:true}};view.blockedGroups=['shared'];
 assert(!status().eligible);assert.equal(status().blockers[0],'budget_group_frozen');
});
