'use strict';
// v0.9.2 verification: agyPartner independent budget group wiring,
// declarative model-profiles.json loading, and online ability calibration shrinkage.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const A=require('../adapters.cjs');
const R=require('../router.js');
const T=require('../telemetry.cjs');
const E=require('../execution.cjs');
const {openLedger}=require('../ledger.cjs');
const {createRoutingKernel,loadModelProfile}=require('../routing-kernel.cjs');
const key=()=>randomUUID()+':1:1';

function testAgyPartnerIdentityAndIsolation(base){
 const entry=A.get('agyPartner');
 assert(entry,'agyPartner adapter must be registered');
 assert.equal(entry.adapterId,'agy');
 assert.equal(entry.poolId,'agyPartner');
 assert.equal(entry.budgetGroupId,'agy_partner');
 assert.equal(entry.freshContext,true);
 assert.equal(entry.cli,'agy');
 assert.equal(entry.quotaMode,'live');
 assert.equal(entry.optInEnv,'ROUTELAB_AGY_PARTNER');

 const ident=A.identityOf('agyPartner');
 assert.deepEqual(ident,{adapterId:'agy',poolId:'agyPartner',budgetGroupId:'agy_partner'});
 assert.equal(A.collaborationKind(['agy','agyPartner']),'heterogeneous_multi_group');

 // Invocation & decode delegate directly to agy
 const inv=entry.invocation('claude-sonnet-5-5-medium','hello','medium');
 assert(inv.args.includes('--model')&&inv.args.includes('claude-sonnet-5-5-medium'));
 assert(inv.args.includes('--effort')&&inv.args.includes('medium'));

 // Freezing agy budget group MUST NOT freeze agyPartner budget group
 const ledger=openLedger({
  dir:path.join(base,'ledger-partner'),
  env:{},
  poolGroups:{agy:'agy',agyPartner:'agy_partner'},
  budgetGroups:{
   agy:{maxCalls:4,maxTokens:100000},
   agy_partner:{maxCalls:4,maxTokens:100000}
  }
 });
 const kernel=createRoutingKernel({ledger});
 const c1=key();
 const p1=kernel.advise({role:'proposal',difficulty:'medium',preferredPool:'agy'},
  {mode:'offline_sim',candidates:[
   {poolId:'agy',adapterId:'agy',budgetGroupId:'agy',model:'gemini-4-neon-medium',ability:93},
   {poolId:'agyPartner',adapterId:'agy',budgetGroupId:'agy_partner',model:'claude-sonnet-5-5-medium',ability:94}
  ],workflowBudget:{calls:4,tokens:200000}});
 assert.equal(kernel.reserve(c1,p1).ok,true);
 kernel.submit(c1);
 assert.equal(kernel.settle(c1,{state:'confirmed',exitCode:0,usage:null,content:'x'}).state,'unknown_frozen');
 const view=ledger.view();
 assert.equal(view.budgetGroups.agy.frozen,true);
 assert.equal(view.budgetGroups.agy_partner.frozen,false);

 // Next advise MUST transparently reroute to agyPartner
 const p2=kernel.advise({role:'proposal',difficulty:'medium'},
  {mode:'offline_sim',candidates:[
   {poolId:'agy',adapterId:'agy',budgetGroupId:'agy',model:'gemini-4-neon-medium',ability:93},
   {poolId:'agyPartner',adapterId:'agy',budgetGroupId:'agy_partner',model:'claude-sonnet-5-5-medium',ability:94}
  ],workflowBudget:{calls:4,tokens:200000}});
 assert.equal(p2.decision,'ALLOW');
 assert.equal(p2.selection.poolId,'agyPartner');
 assert.equal(p2.selection.budgetGroupId,'agy_partner');
}

function testWaveOptionsWithOptInFlag(base){
 const prev=process.env.ROUTELAB_AGY_PARTNER;
 const future=new Date(Date.now()+3600000).toISOString();
 const telemetry={
  at:new Date().toISOString(),
  codex:{state:'blocked',models:[],windows:[]},
  agy:{
   state:'ok',plan:'personal-window',selectedGroup:'Gemini Models',
   groups:['Gemini Models','Claude and GPT models'],
   models:['gemini-4-neon-medium','claude-sonnet-5-5-medium'],
   windows:[{group:'Gemini Models',minutes:300,remaining:60,reset:future},{group:'Gemini Models',minutes:10080,remaining:60,reset:future}],
   groupWindows:[
    {group:'Gemini Models',minutes:300,remaining:60,reset:future},
    {group:'Gemini Models',minutes:10080,remaining:60,reset:future},
    {group:'Claude and GPT models',minutes:300,remaining:100,reset:future},
    {group:'Claude and GPT models',minutes:10080,remaining:38,reset:future}
   ],
   capabilities:{model:true,effort:true,structured:true}
  },
  ds:{state:'noKey',models:[]}
 };
 const ledger=openLedger({dir:path.join(base,'ledger-wave'),env:{},limits:{calls:8,tokens:300000,apiCents:0}});
 const branches=[
  {text:'独立提出方案',role:'architecture',level:'normal',format:'md',materials:[]},
  {text:'独立提出方案',role:'architecture',level:'normal',format:'md',materials:[]}
 ];
 try{
  // Disabled by default -> only agy eligible
  delete process.env.ROUTELAB_AGY_PARTNER;
  const offOpts=E.waveOptions({ledger,limits:E.policy({maxCalls:8,stopAfterTokens:300000}),telemetry,branches,shared:ledger.view()});
  assert(offOpts[0].every(x=>x.pool!=='agyPartner'));
  assert.equal(E.resetsOf(telemetry).agyPartner,undefined);

  // Enabled -> both agy and agyPartner eligible and selected together
  process.env.ROUTELAB_AGY_PARTNER='1';
  const resets=E.resetsOf(telemetry);
  assert.equal(resets.agyPartner,future);
  const onOpts=E.waveOptions({ledger,limits:E.policy({maxCalls:8,stopAfterTokens:300000}),telemetry,branches,shared:ledger.view({resets})});
  assert(onOpts[0].some(x=>x.pool==='agy'));
  assert(onOpts[0].some(x=>x.pool==='agyPartner'&&x.budgetGroupId==='agy_partner'&&x.route.model==='claude-sonnet-5-5-medium'));
  const wave=R.selectWave(onOpts,{calls:8,tokens:300000,authors:[],review:false,acceptance:false,minimum:80,
   budgetGroups:ledger.view({resets}).budgetGroups,poolGroups:ledger.view({resets}).poolGroups});
  assert(wave&&wave.length===2);
  assert.deepEqual(new Set(wave.map(x=>x.pool)),new Set(['agy','agyPartner']));
 }finally{
  if(prev===undefined)delete process.env.ROUTELAB_AGY_PARTNER;else process.env.ROUTELAB_AGY_PARTNER=prev;
 }
}

function testDeclarativeModelProfileAndCalibration(base){
 const profile=loadModelProfile();
 assert(profile&&profile.version==='1.0');
 const applied=R.applyModelProfile(profile);
 assert.deepEqual(applied.abilities.agyPartner,[94,93,94,94,93,93,91]);
 assert(applied.economyRules.some(r=>r.role==='docs'&&r.poolId==='dsh'&&r.bonus===32));

 // Verify dynamic override without modifying code (e.g. swap codex <-> agy tier pattern / bonus)
 R.applyModelProfile({
  tierPatterns:{default:['\\b(mini|zephyr)\\b','\\b(core|mid)\\b','\\b(ultra|titan)\\b']},
  economyRules:[{role:'docs',poolId:'agyPartner',bonus:28}]
 });
 const s=R.init();
 s.pools.agyPartner={...s.pools.agy,models:['claude-ultra']};
 s.telemetry={agy:{models:['claude-ultra'],capabilities:{model:true,effort:true}}};
 const rec=R.recommend(s,{id:'agyPartner',level:'hard'},{automatic:true});
 assert.equal(rec.model,'claude-ultra');
 // Restore shipped baseline profile
 R.applyModelProfile(profile);

 // Verify forbidden keys rejected in profile
 assert.throws(()=>R.applyModelProfile(JSON.parse('{"abilities":{"__proto__":[1,2,3,4,5,6,7]}}')));

 // Verify online ability calibration shrinkage via recordQualityFeedback
 const ledger=openLedger({dir:path.join(base,'ledger-cal'),env:{},limits:{calls:10,tokens:300000,apiCents:0}});
 const kernel=createRoutingKernel({ledger});
 assert.equal(kernel.effectiveAbility('agy','claude-sonnet-5-5-medium','review',90),90);
 for(let i=0;i<4;i++){
  const cid=key();
  const plan=kernel.advise({role:'review',difficulty:'medium',preferredPool:'agyPartner'},
   {mode:'offline_sim',candidates:[{poolId:'agyPartner',adapterId:'agy',budgetGroupId:'agy_partner',model:'claude-sonnet-5-5-medium',ability:90}],
    workflowBudget:{calls:10,tokens:300000}});
  assert.equal(kernel.reserve(cid,plan).ok,true);
  kernel.submit(cid);
  kernel.settle(cid,{state:'confirmed',tokens:5000,inputTokens:3000,outputTokens:2000});
  kernel.recordQualityFeedback(cid,{passed:false,failureType:'quality_rejected',blockerCount:1});
 }
 // w = min(0.45, 4/(4+4)) = 0.45 -> round(0.55*90 + 0.45*0) = 50
 assert.equal(kernel.effectiveAbility('agy','claude-sonnet-5-5-medium','review',90),50);
 // Different model stays completely isolated at prior
 assert.equal(kernel.effectiveAbility('agy','gemini-4-neon-medium','review',90),90);
 assert.equal(kernel.abilityStats()['agy|claude-sonnet-5-5-medium|review'].total,4);
}

const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-p2-partner-'));
try{
 testAgyPartnerIdentityAndIsolation(base);
 testWaveOptionsWithOptInFlag(base);
 testDeclarativeModelProfileAndCalibration(base);
 console.log('v0.9.2 · agyPartner 独立预算组、声明式模型定位画像与在线能力校准通过。');
}finally{
 fs.rmSync(base,{recursive:true,force:true,maxRetries:3});
}
