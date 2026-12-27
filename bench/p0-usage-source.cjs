'use strict';
// Task 0.2 regression tests: usageSource classification, learning purification, idempotency, safe integers, special-key defense.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const A=require('../adapters.cjs');
const {openLedger,estimateBand,taskBand,poolCap,USAGE_SOURCES,LEARNABLE_SOURCES}=require('../ledger.cjs');
const {executor}=require('../execution.cjs');
const {approve}=require('../approve.cjs');
const {reconcile}=require('../recovery.cjs');
const key=()=>randomUUID()+':1:1';
const epoch=1780000000000;

function testConstants(){
 assert.deepEqual(USAGE_SOURCES,['official_receipt','verified_bill','manual_estimate','unknown']);
 assert(LEARNABLE_SOURCES.has('official_receipt'));
 assert(LEARNABLE_SOURCES.has('verified_bill'));
 assert(!LEARNABLE_SOURCES.has('manual_estimate'));
 assert(!LEARNABLE_SOURCES.has('unknown'));
}

function testManualEstimateAndUnknownDoNotPolluteLearning(root){
 let now=epoch;
 const dir=path.join(root,'purify');
 const b=openLedger({dir,clock:()=>now,env:{ROUTELAB_POOL_CALLS:'20',ROUTELAB_POOL_TOKENS:'500000'},
  poolGroups:{dsh:'grp-dsh'},budgetGroups:{'grp-dsh':{maxCalls:20,maxTokens:500000}}});
 // Seed 3 official_receipt records so memory enters 'memory' source.
 let prevFloor=10000;
 for(const actual of [10000,11000,12000]){
  const k=key();
  assert.equal(b.reserve({id:k,pool:'dsh',tokens:prevFloor,estimate:10000,level:'normal'}),'reserved');
  b.submit(k,{id:'dsh'});
  assert.equal(b.settleCall(k,{state:'confirmed',tokens:actual,usageSource:'official_receipt'}).code,'SETTLED');
  prevFloor=Math.max(prevFloor,actual);
 }
 const before=b.view();
 const bandBefore=estimateBand(before.memory,'dsh','normal',10000,before.floors.dsh?.[10000]??0);
 const taskBefore=taskBand(before.memory,'dsh','normal',10000,before.floors.dsh?.[10000]??0,0);
 assert.equal(before.memory['dsh:normal'].samples,3);
 assert.equal(before.floors.dsh['10000'],12000);

 // 1) manual_estimate updates balances conservatively but MUST NOT touch memory, floors, or bands.
 const km=key();
 assert.equal(b.reserve({id:km,pool:'dsh',tokens:13000,estimate:10000,level:'normal'}),'reserved');
 b.submit(km,{id:'dsh'});
 const manRes=b.settleCall(km,{state:'confirmed',tokens:99000,usageSource:'manual_estimate'});
 assert.equal(manRes.ok,true);
 assert.equal(manRes.usageSource,'manual_estimate');
 const afterManual=b.view();
 assert.equal(afterManual.spent.tokens,before.spent.tokens+99000);
 assert.equal(afterManual.spent.calls,before.spent.calls+1);
 assert.deepEqual(afterManual.memory,before.memory);
 assert.deepEqual(afterManual.floors,before.floors);
 assert.deepEqual(estimateBand(afterManual.memory,'dsh','normal',10000,afterManual.floors.dsh?.[10000]??0),bandBefore);
 assert.deepEqual(taskBand(afterManual.memory,'dsh','normal',10000,afterManual.floors.dsh?.[10000]??0,0),taskBefore);

 // 2) unknown / unknown_frozen holds tokens and freezes group, MUST NOT touch memory or floors.
 const ku=key();
 assert.equal(b.reserve({id:ku,pool:'dsh',tokens:13000,estimate:10000,level:'normal'}),'reserved');
 b.submit(ku,{id:'dsh'});
 const unkRes=b.settleCall(ku,{state:'unknown_frozen'});
 assert.equal(unkRes.ok,true);
 assert.equal(unkRes.state,'unknown');
 assert.equal(unkRes.usageSource,'unknown');
 const afterUnknown=b.view();
 assert.equal(afterUnknown.budgetGroups['grp-dsh'].frozen,true);
 assert.equal(afterUnknown.held.tokens,13000);
 assert.deepEqual(afterUnknown.memory,before.memory);
 assert.deepEqual(afterUnknown.floors,before.floors);

 // 3) Manual resolution via recovery defaults to manual_estimate (does NOT pollute learning).
 const recView=reconcile(['--resolve',ku,'88000','0','--checked-receipt'],b);
 assert.equal(recView.budgetGroups['grp-dsh'].frozen,false);
 assert.equal(recView.spent.tokens,afterManual.spent.tokens+88000);
 assert.deepEqual(recView.memory,before.memory);
 assert.deepEqual(recView.floors,before.floors);

 // 4) verified_bill IS a clean sample and updates both memory & floors.
 const kb=key();
 assert.equal(b.reserve({id:kb,pool:'dsh',tokens:13000,estimate:10000,level:'normal'}),'reserved');
 b.submit(kb,{id:'dsh'});
 b.settle(kb,'unknown');
 const vbRes=b.settleCall(kb,{state:'confirmed',tokens:14000,manual:true,usageSource:'verified_bill'});
 assert.equal(vbRes.ok,true);
 const afterBill=b.view();
 assert.equal(afterBill.memory['dsh:normal'].samples,4);
 assert.equal(afterBill.floors.dsh['10000'],14000);

 // 5) Manual settlement cannot claim official_receipt.
 const kx=key();
 assert.equal(b.reserve({id:kx,pool:'dsh',tokens:15000,estimate:10000,level:'normal'}),'reserved');
 b.submit(kx,{id:'dsh'});
 b.settle(kx,'unknown');
 assert.equal(b.settleCall(kx,{state:'confirmed',tokens:15000,manual:true,usageSource:'official_receipt'}).code,'INVALID_USAGE_SOURCE');
}

function testLegacyJournalDowngrade(root){
 const dir=path.join(root,'legacy-source');
 fs.mkdirSync(dir);
 let prev='start',seq=0;
 const put=(type,id,data)=>{
  const event={seq:++seq,prev,at:epoch,type,id,data};
  prev=createHash('sha256').update(JSON.stringify(event)).digest('hex');
  fs.writeFileSync(path.join(dir,String(seq).padStart(9,'0')+'.json'),JSON.stringify({event,digest:prev}));
 };
 const limits={calls:10,tokens:100000,apiCents:0};
 // Record 1: legacy official receipt (manual:false, no usageSource) -> learnable.
 const k1=key();
 put('reserve',k1,{pool:'codex',tokens:1000,estimate:1000,apiCents:0,pid:12,limits});
 put('submit',k1,null);
 put('confirmed',k1,{tokens:1400,apiCents:0,manual:false});
 // Record 2: legacy manual settlement (manual:true, no usageSource) -> downgraded to manual_estimate (NOT learnable).
 const k2=key();
 put('reserve',k2,{pool:'codex',tokens:1000,estimate:1000,apiCents:0,pid:12,limits});
 put('submit',k2,null);
 put('unknown',k2,null);
 put('confirmed',k2,{tokens:9500,apiCents:0,manual:true});

 const b=openLedger({dir,clock:()=>epoch+10,env:{}});
 const v=b.view();
 assert.equal(v.spent.tokens,10900); // Both billed conservatively.
 assert.equal(v.memory['codex:easy'].samples,1);
 assert.equal(v.memory['codex:easy'].last,1400);
 assert.equal(v.floors.codex['1000'],1400);
}

function testIdempotencySafeIntAndSpecialKeys(root){
 const dir=path.join(root,'guards');
 const b=openLedger({dir,clock:()=>epoch,env:{}});
 const k=key();
 const r1=b.reserveCall({id:k,pool:'codex',tokens:1000});
 assert.equal(r1.ok,true);assert.equal(r1.code,'RESERVED');
 const rDup=b.reserveCall({id:k,pool:'codex',tokens:1000});
 assert.equal(rDup.ok,false);assert.equal(rDup.code,'DUPLICATE_CALL_ID');

 b.submit(k,{id:'codex'});
 assert.equal(b.settle(k,'confirmed',800),true);
 // Legacy settle() still returns false on identical replay.
 assert.equal(b.settle(k,'confirmed',800),false);
 // settleCall() exposes explicit DUPLICATE_CALL_ID & IDEMPOTENT_CONFLICT codes.
 const sDup=b.settleCall(k,{state:'confirmed',tokens:800});
 assert.equal(sDup.ok,true);assert.equal(sDup.duplicate,true);assert.equal(sDup.code,'DUPLICATE_CALL_ID');
 const sConflict=b.settleCall(k,{state:'confirmed',tokens:801});
 assert.equal(sConflict.ok,false);assert.equal(sConflict.code,'IDEMPOTENT_CONFLICT');
 const sSrcConflict=b.settleCall(k,{state:'confirmed',tokens:800,usageSource:'manual_estimate'});
 assert.equal(sSrcConflict.ok,false);assert.equal(sSrcConflict.code,'IDEMPOTENT_CONFLICT');
 assert.equal(b.view().spent.tokens,800);

 // Safe integer rejections.
 for(const bad of [NaN,Infinity,-1,1.5,Number.MAX_SAFE_INTEGER+1,'100']){
  assert.equal(b.reserveCall({id:key(),pool:'codex',tokens:bad}).code,'INVALID_SAFE_INTEGER');
  assert.equal(b.settleCall(key(),{state:'confirmed',tokens:bad}).code,'INVALID_SAFE_INTEGER');
 }

 // Special-key / prototype pollution defense.
 for(const badKey of ['__proto__','constructor','prototype']){
  assert.throws(()=>A.register({...A.get('dsh'),id:badKey}));
  assert.throws(()=>openLedger({dir:path.join(root,'bad-'+badKey),poolGroups:{[badKey]:'grp'},env:{}}));
  assert.throws(()=>openLedger({dir:path.join(root,'badg-'+badKey),budgetGroups:{[badKey]:{maxCalls:1,maxTokens:1}},env:{}}));
  assert.equal(b.reserve({id:k,pool:badKey,tokens:100}),'denied');
  assert.equal(b.reserveCall({id:badKey,pool:'codex',tokens:100}).code,'FORBIDDEN_KEY');
  assert.equal(b.settleCall(badKey,{state:'confirmed',tokens:100}).code,'FORBIDDEN_KEY');
  assert.throws(()=>estimateBand({},badKey,'easy',1000));
  assert.throws(()=>poolCap(badKey,{calls:1,tokens:1000,apiCents:0}));
 }
 assert.equal(({}).polluted,undefined);
 assert.equal(Object.hasOwn(Object.prototype,'polluted'),false);
 assert.equal(b.reserve({id:key(),pool:'codex',tokens:1000,resets:JSON.parse('{"__proto__":'+(epoch+1000)+'}')}),'denied');
}

async function testExitCodeZeroWithoutUsage(root){
 const dir=path.join(root,'exit-zero');
 fs.mkdirSync(dir);
 const ledger=openLedger({dir:path.join(dir,'ledger'),env:{}});
 const scan=async()=>({
  at:new Date().toISOString(),
  codex:{state:'ok',models:['gpt-6.2-sol'],windows:[300,10080].map(minutes=>({minutes,remaining:90,reset:null}))},
  agy:{state:'missing',models:[],windows:[]},
  ds:{state:'noKey',models:[]}
 });
 const runner=executor({
  dir,ledger,scan,
  work:async({onSubmission})=>{
   onSubmission(true);
   return {exitCode:0,content:'',usage:null};
  }
 });
 const planId=randomUUID();
 approve(dir,planId);
 runner.begin(planId,{parts:[{text:'empty exit zero',role:2,level:'easy',after:[],format:'js'}]});
 await runner.wait();
 const job=runner.status(planId);
 assert.equal(job.unaccountedCalls,1);
 assert.equal(job.tokens,null);
 assert.equal(job.receipts[0].usageStatus,'unknown');
 assert.equal(job.receipts[0].usageSource,'unknown');
 assert.equal(ledger.view().budgetGroups.codex.frozen,true);
}

async function main(){
 const root=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-p0-source-'));
 try{
  testConstants();
  testManualEstimateAndUnknownDoNotPolluteLearning(root);
  testLegacyJournalDowngrade(root);
  testIdempotencySafeIntAndSpecialKeys(root);
  await testExitCodeZeroWithoutUsage(root);
  console.log('P0-0.2 · usageSource purification, legacy downgrade, idempotency codes, safe ints and special-key defense passed.');
 }finally{
  fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
 }
}
main().catch(err=>{console.error(err);process.exitCode=1});
