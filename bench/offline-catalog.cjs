'use strict';
// Only the old synthetic worker suites preload this inventory. Production and
// Wave 1 tests load the actual snapshot builder and never import this file.
const K=require('../routing-kernel.cjs'),A=require('../adapters.cjs');
const build=K.dispatchSnapshot;
const catalogs={
 codex:[['gpt-sol','frontier','high'],['gpt-mini','frontier','medium',25],
  ['gpt-codex','workhorse','medium'],['gpt-pro','frontier','high',25]],
 agy:[['gemini-low','economy','low'],['gemini-medium','workhorse','medium'],
  ['gemini-high','frontier','high',20]],
 ds:['deepseek-flash','deepseek-v4-pro','deepseek-chat','deepseek-reasoner'].map(id=>[id,'frontier','off']),
 custom_agent:[['custom-v1','frontier','medium']],
 qoder:[['qoder-default','frontier','medium']],
 opencode:[['opencode-default','frontier','medium']]
};
K.dispatchSnapshot=opts=>{
 const snap=build(opts);
 snap.mode='offline_sim';
 for(const [poolId,rows] of Object.entries(catalogs)){
  const tel=opts.telemetry?.[poolId];
  if(!opts.enabledPools.has(poolId)||tel?.state!=='ok')continue;
  const a=A.get(poolId),identity=A.identityOf(poolId,opts.ledgerView?.poolGroups);
  const activeFamilies=[];
  function add(id,slot,effort,rate=1){
   if(!tel.models.includes(id))return;
   activeFamilies.push({...identity,familyId:id,slot,rawIds:[id],defaultSlug:id,
    defaultEffort:effort,efforts:[effort],contextWindow:128000,maxOutput:8192,
    costPer1M:{input:rate,output:rate*4,cacheRead:rate/10}});
  }
  for(const [id,slot,effort,rate] of rows){
   // The simple broker double has a single fixed level. The retry double
   // advertises a separately priced high tier if its effort flag is set.
   if(id==='gemini-medium'&&tel.capabilities.effort===undefined)add(id,'frontier',effort);
   else add(id,slot,effort,rate);
  }
  if(poolId==='agy'&&tel.capabilities.effort)add('gemini-medium','frontier','high',20);
  if(activeFamilies.length)snap.pools[poolId]={...identity,enabled:true,activeFamilies,
   quotaMode:a.quotaMode,kind:a.kind,windows:tel.windows??[],remaining:opts.ledgerView?.pools[poolId]?.remaining};
 }
 return snap;
};
