'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {randomUUID,createHash}=require('node:crypto');
const {openLedger,poolCap,PERIOD,consume}=require('../ledger.cjs');
const {buildPoolStatusSnapshot}=require('../pool-status.cjs');
const {fixture,temp,task,inventory,frame}=require('./support.cjs');
const {withBrowser}=require('./browser.cjs');
const R=require('../router.js');

const callId=()=>randomUUID()+':1:1';
const epoch=1780000000000;
const dshTel={state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash','deepseek-v4-pro'],version:'1.0.0',capabilities:{model:true,structured:true}};
const okRes={usage:{input:21,output:9,total:30},content:'ok'};

function spend(book,pool,tokens,actual=tokens,opts={}){
 const id=callId();
 assert.equal(book.reserve({id,pool,tokens,...opts}),'reserved');
 book.submit(id,{id:pool});
 book.settle(id,'confirmed',actual);
 return id;
}

test('subscription pools have no hardcoded 80k or 4-call local cap and remain eligible via telemetry',t=>{
 const now=epoch;
 const dir=path.join(temp(t),'ledger');
 const book=openLedger({dir,clock:()=>now,env:{}});
 assert.deepEqual(poolCap('codex',{calls:4,tokens:80000,apiCents:0},{}),{calls:null,tokens:null,apiCents:0});
 assert.deepEqual(poolCap('agy',{calls:4,tokens:80000,apiCents:0},{}),{calls:null,tokens:null,apiCents:0});
 assert.deepEqual(poolCap('agyPartner',{calls:4,tokens:80000,apiCents:0},{}),{calls:null,tokens:null,apiCents:0});

 const initial=book.view();
 assert.equal(initial.pools.codex.limits.calls,null);
 assert.equal(initial.pools.codex.limits.tokens,null);
 assert.equal(initial.pools.codex.remaining.calls,null);
 assert.equal(initial.pools.codex.remaining.tokens,null);

 // 5 calls x 30,000 tokens = 150,000 tokens (> 80k and > 4 calls) in the same 5h window.
 for(let i=0;i<5;i++)spend(book,'codex',30000,30000);
 const v=book.view();
 assert.equal(v.pools.codex.spent.calls,5);
 assert.equal(v.pools.codex.spent.tokens,150000);
 assert.equal(v.pools.codex.remaining.calls,null);
 assert.equal(v.pools.codex.remaining.tokens,null);
 assert.deepEqual(v.pools.codex.overrun,[]);

 const tel={...inventory(),at:new Date(now).toISOString()};
 const status=buildPoolStatusSnapshot({telemetry:tel,ledgerView:v,nowMs:now});
 assert.equal(status.codex.eligible,true);
 assert.deepEqual(status.codex.remaining,{calls:null,tokens:null});
});

test('learned subscription window capacity activates at 3 samples, stays independent per window, and drives router.need and execution redline',async t=>{
 const now=epoch;
 const dir=path.join(temp(t),'ledger');
 const book=openLedger({dir,clock:()=>now,env:{}});
 const addSample=(tokens,delta5h,delta7d,familyId='gpt-6.2-sol')=>{
  const r=book.recordQuotaSample({id:callId(),pool:'codex',familyId,tokens,delta5h,delta7d,isolatedCalls:1,crossedReset:false});
  assert.equal(r.recorded,true);
 };

 // 0, 1, 2 samples -> fallback to default 1% ~= 2000 (5h) / 7500 (7d)
 for(const n of [0,1,2]){
  const v=book.view();
  const s=R.init();
  s.quotaBurnMedians=v.routingQuotaBurnMedians;
  s.poolQuotaEstimates=v.poolQuotaEstimates;
  assert.deepEqual(R.need(s,'codex',15000,'gpt-6.2-sol'),{left:8,week:2});
  if(n===0)assert.equal(v.poolQuotaEstimates.codex,undefined);
  else{
   assert.equal(v.poolQuotaEstimates.codex.samples,n);
   assert.equal(v.poolQuotaEstimates.codex.est5hTok,null);
   assert.equal(v.poolQuotaEstimates.codex.est7dTok,null);
  }
  addSample(10000,2.0,0.5);
 }

 // 3rd sample -> pct5hPer10k=2.0 (est5hTok=500,000), pct7dPer10k=0.5 (est7dTok=2,000,000)
 const v3=book.view();
 const est3=v3.poolQuotaEstimates.codex;
 assert.equal(est3.samples,3);
 assert.equal(est3.est5hTok,500000);
 assert.equal(est3.est7dTok,2000000);
 assert.deepEqual(est3.est5hRange,[500000,500000]);
 assert.deepEqual(est3.est7dRange,[2000000,2000000]);
 const s3=R.init();
 s3.quotaBurnMedians=v3.routingQuotaBurnMedians;
 s3.poolQuotaEstimates=v3.poolQuotaEstimates;
 assert.deepEqual(R.need(s3,'codex',15000,'gpt-6.2-sol'),{left:3,week:1});

 // Per-window independence: another family with 3 samples on 5h and 2 samples on 7d.
 for(let i=0;i<3;i++)addSample(10000,1.0,i<2?0.5:null,'gpt-6-luna');
 const vInd=book.view();
 const sInd=R.init();
 sInd.quotaBurnMedians=vInd.routingQuotaBurnMedians;
 sInd.poolQuotaEstimates=vInd.poolQuotaEstimates;
 // 5h uses learned 1.0%/10k -> 15000 => 2%; 7d has only 2 samples -> fallback ceil(15000/7500)=2%.
 assert.deepEqual(R.need(sInd,'codex',15000,'gpt-6-luna'),{left:2,week:2});
 assert.deepEqual(vInd.poolQuotaEstimates.codex.est5hRange,[500000,1000000]);

 // Zero-burn guard: pct5hPer10k === 0 -> est5hTok === null, no Infinity/NaN, fallback to default.
 const zeroDir=path.join(temp(t),'zero-burn');
 const zeroBook=openLedger({dir:zeroDir,clock:()=>now,env:{}});
 for(let i=0;i<3;i++){
  zeroBook.recordQuotaSample({id:callId(),pool:'codex',familyId:'gpt-6.2-sol',tokens:10000,delta5h:0,delta7d:0.5});
 }
 const vz=zeroBook.view();
 assert.equal(vz.poolQuotaEstimates.codex.est5hTok,null);
 assert.equal(vz.poolQuotaEstimates.codex.est7dTok,2000000);
 const sz=R.init();
 sz.quotaBurnMedians=vz.routingQuotaBurnMedians;
 sz.poolQuotaEstimates=vz.poolQuotaEstimates;
 assert.deepEqual(R.need(sz,'codex',15000,'gpt-6.2-sol'),{left:8,week:1});

 // Execution planning uses learned rate for near_redline: at 10% left, a ~16,950-token task under default
 // rate (ceil(16950/2000)=9%) drops to 1% (<=5% guard -> near_redline), while under learned
 // 1%/10k rate (ceil(16950*1/10000)=2%) it stays at 8% (>5% guard -> no near_redline).
 const exBase=temp(t);
 const exLedger=openLedger({dir:path.join(exBase,'ledger'),clock:()=>now,env:{}});
 const fDefault=await fixture(t,{
  base:exBase,ledger:exLedger,clock:()=>now,
  scan:async()=>({...inventory(['gpt-6.2-sol']),at:new Date(now).toISOString(),codex:frame(['gpt-6.2-sol'],10)})
 });
 const pBefore=await fDefault.ui('plan',{tasks:[task('编写常规模块',{level:'常规'})]});
 assert.equal(pBefore.decision?.kind,'near_redline');
 assert.equal(pBefore.decision.projectedRemainingPct.short,1);
 for(let i=0;i<3;i++){
  exLedger.recordQuotaSample({id:callId(),pool:'codex',familyId:'gpt-6.2-sol',tokens:10000,delta5h:1.0,delta7d:0.25});
 }
 const pAfter=await fDefault.ui('plan',{tasks:[task('编写常规模块',{level:'常规'})]});
 // Verify learned rate changed the quote projection from 9% (left=1%) to 2% (left=8%).
 // Note: router.available() reserves shortReserve=8 (10-8=2), so `near_redline` also triggers
 // via q.block === '预留后额度不足' when free < req; with 12% left, free=4 >= learned req=2 (no block),
 // while free=4 < default req=9 (blocked -> near_redline).
 assert.equal(pAfter.decision?.projectedRemainingPct.short,8);
 const fLearned=await fixture(t,{
  base:temp(t),ledger:exLedger,clock:()=>now,
  scan:async()=>({...inventory(['gpt-6.2-sol']),at:new Date(now).toISOString(),codex:frame(['gpt-6.2-sol'],12)})
 });
 const pLearned=await fLearned.ui('plan',{tasks:[task('编写常规模块',{level:'常规'})]});
 assert.equal(pLearned.decision,undefined);
 assert.equal(pLearned.items[0].final.assignedPool,'codex');
});

test('API ledger pool is a pure token budget: no 5h window, no call cap, immediate set_pool_cap, and legacy journal compat',t=>{
 let now=epoch;
 const dir=path.join(temp(t),'dsh-budget');
 const book=openLedger({dir,clock:()=>now,env:{}});

 const v0=book.view();
 assert.equal(v0.pools.dsh.limits.calls,null);
 assert.equal(v0.pools.dsh.limits.tokens,80000);
 assert.equal(v0.pools.dsh.remaining.calls,null);
 assert.equal(v0.pools.dsh.remaining.tokens,80000);
 assert.equal(v0.pools.dsh.until,null);
 assert.equal(v0.pools.dsh.resetSource,'budget');

 // 5 calls exceeding old 4-call cap all succeed within 80k token budget.
 for(let i=0;i<5;i++)spend(book,'dsh',5000,5000);
 assert.equal(book.view().pools.dsh.spent.calls,5);
 assert.equal(book.view().pools.dsh.spent.tokens,25000);
 assert.equal(book.view().pools.dsh.remaining.calls,null);
 assert.equal(book.view().pools.dsh.remaining.tokens,55000);

 // Advance 2 full 5h periods: cumulative spent does NOT reset.
 now+=2*PERIOD;
 const vLater=book.view();
 assert.equal(vLater.pools.dsh.spent.tokens,25000);
 assert.equal(vLater.pools.dsh.remaining.tokens,55000);
 assert.equal(vLater.pools.dsh.until,null);

 // Raise -> lower -> raise immediately takes effect with activeWindowLocked === false.
 const r1=book.setPoolTokenCap('dsh',200000);
 assert.equal(r1.activeWindowLocked,false);
 assert.equal(r1.effectiveTokens,200000);
 assert.equal(book.view().pools.dsh.remaining.tokens,175000);

 const r2=book.setPoolTokenCap('dsh',50000);
 assert.equal(r2.activeWindowLocked,false);
 assert.equal(r2.effectiveTokens,50000);
 assert.equal(book.view().pools.dsh.remaining.tokens,25000);

 const r3=book.setPoolTokenCap('dsh',500000);
 assert.equal(r3.activeWindowLocked,false);
 assert.equal(r3.effectiveTokens,500000);
 assert.equal(book.view().pools.dsh.remaining.tokens,475000);

 // Replay legacy journal containing old dsh poolLimits {calls:4, tokens:80000, apiCents:0}
 const legacyDir=path.join(temp(t),'legacy-dsh');
 fs.mkdirSync(legacyDir);
 let prev='start',seq=0;
 const put=(type,id,data)=>{
  const event={seq:++seq,prev,at:epoch,type,id,data};
  prev=createHash('sha256').update(JSON.stringify(event)).digest('hex');
  fs.writeFileSync(path.join(legacyDir,String(seq).padStart(9,'0')+'.json'),JSON.stringify({event,digest:prev}));
 };
 const oldLimits={calls:4,tokens:80000,apiCents:0};
 for(let i=0;i<4;i++){
  const k=callId();
  put('reserve',k,{pool:'dsh',tokens:10000,estimate:10000,apiCents:0,pid:12,limits:oldLimits,poolLimits:oldLimits});
  put('submit',k,null);
  put('confirmed',k,{tokens:10000,apiCents:0,manual:false});
 }
 const legacyBook=openLedger({dir:legacyDir,clock:()=>epoch+10,env:{}});
 const lv=legacyBook.view();
 assert.equal(lv.pools.dsh.limits.calls,null);
 assert.equal(lv.pools.dsh.remaining.calls,null);
 assert.equal(lv.pools.dsh.spent.tokens,40000);
 assert.equal(lv.pools.dsh.remaining.tokens,40000);
 assert.equal(lv.pools.dsh.resetSource,'budget');
 const raised=legacyBook.setPoolTokenCap('dsh',250000);
 assert.equal(raised.activeWindowLocked,false);
 assert.equal(raised.effectiveTokens,250000);
 assert.equal(legacyBook.view().pools.dsh.remaining.tokens,210000);
 // New reservation after raising cap must replay without LEDGER_CORRUPT.
 spend(legacyBook,'dsh',120000,120000);
 assert.equal(openLedger({dir:legacyDir,clock:()=>epoch+20,env:{}}).view().pools.dsh.remaining.tokens,90000);
});

test('workbench UI shows learned subscription capacity, API cap & used cost conversion, and instant save across viewports',t=>{
 const base=temp(t);
 const ledger=openLedger({dir:path.join(base,'ledger'),env:{}});
 // Seed 2 codex samples first, and 46,614 spent tokens on dsh.
 ledger.recordQuotaSample({id:callId(),pool:'codex',familyId:'gpt-6.2-sol',tokens:10000,delta5h:2.0,delta7d:0.5});
 ledger.recordQuotaSample({id:callId(),pool:'codex',familyId:'gpt-6.2-sol',tokens:10000,delta5h:2.0,delta7d:0.5});
 spend(ledger,'dsh',50000,46614);

 return withBrowser(t,{
  base,ledger,
  scan:async()=>({
   at:new Date().toISOString(),
   codex:frame(['gpt-6.2-sol','gpt-6-luna'],80),
   agy:{state:'missing',models:[],windows:[]},
   dsh:dshTel,
   ds:{state:'noKey',models:[]}
  }),
  work:async args=>{
   assert(consume(args.grant,args));args.onSubmission(true);
   return okRes;
  }
 },async({page,run,wait})=>{
  // 2 samples -> shows 估算中（2 个样本）
  await wait("!!document.querySelector('[data-pool=codex] .learned-cap')");
  const codex2=await run("document.querySelector('[data-pool=codex] .learned-cap').textContent");
  assert.match(codex2,/估算中（2 个样本）/);

  // Add 3rd sample and refresh UI -> shows 5h ≈ 500K tok · 周 ≈ 2M tok（3 个样本）
  ledger.recordQuotaSample({id:callId(),pool:'codex',familyId:'gpt-6.2-sol',tokens:10000,delta5h:2.0,delta7d:0.5});
  await run('refresh()');
  await wait("document.querySelector('[data-pool=codex] .learned-cap').textContent.includes('500K')");
  const codex3=await run("document.querySelector('[data-pool=codex] .learned-cap').textContent");
  assert.match(codex3,/5h ≈ 500K tok/);
  assert.match(codex3,/周 ≈ 2M tok/);
  assert.match(codex3,/3 个样本/);

  // API pool flyout shows both cap cost (.est-tag) and used cost (.est-used).
  const dshCap=await run("document.querySelector('[data-pool=dsh] .est-tag').textContent");
  const dshUsed=await run("document.querySelector('[data-pool=dsh] .est-used').textContent");
  assert.match(dshCap,/预估/);
  assert.match(dshUsed,/已用 46\.6K tok ≈/);

  // Pool cap dialog shows used/remaining conversion and saves with 即时生效.
  await run("document.querySelector('[data-pool=dsh] .agent-row-top button').click()");
  await wait("$('pool-cap-dialog').open");
  const estText=await run("$('pool-cap-estimate').innerText");
  assert.match(estText,/已用 46,614 tok ≈/);
  assert.match(estText,/剩余 33,386 tok ≈/);
  await run("$('pool-cap-input').value='200000';$('pool-cap-input').dispatchEvent(new Event('input'))");
  await run("$('pool-cap-save').click()");
  await wait("$('pool-cap-status').innerText.includes('200,000')");
  const statusText=await run("$('pool-cap-status').innerText");
  assert.match(statusText,/即时生效/);
  assert.doesNotMatch(statusText,/下窗生效/);
  await run("$('pool-cap-close').click()");

  // Zero horizontal overflow across 360 / 768 / 1280 viewports.
  for(const width of [360,768,1280]){
   await page.send('Emulation.setDeviceMetricsOverride',{width,height:800,deviceScaleFactor:1,mobile:false});
   const overflow=await run('document.documentElement.scrollWidth-innerWidth');
   assert(overflow<=0,'overflow at '+width+': '+overflow);
  }
 });
});
