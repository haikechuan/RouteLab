'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {withBrowser}=require('./browser.cjs'),{fixture,task,inventory,frame}=require('./support.cjs');
const {openLedger,consume}=require('../ledger.cjs');

test('set_pool_cap persists ledger override, keeps status/state in sync, and rejects invalid callers',async t=>{
 const f=await fixture(t,{
  scan:async()=>({
   ...inventory(),
   dsh:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash','deepseek-v4-pro'],version:'1.0.0'},
   mcode:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['MiniMax-M4'],version:'1.0.0'}
  })
 });
 const capsFile=path.join(f.base,'pool-caps.json');
 assert.equal(fs.existsSync(capsFile),false);

 // /host must reject all new operator actions with 403
 for(const action of ['set_pool_cap','override_task_model','split_task','unsplit_task']){
  const res=await fetch(f.service.origin+'/host',{
   method:'POST',
   headers:{Origin:f.service.origin,Authorization:'Bearer '+f.service.hostToken,'Content-Type':'application/json'},
   body:JSON.stringify({action})
  });
  const body=await res.json();
  assert.equal(res.status,403);
  assert.equal(body.code,'HOST_APPROVAL_FORBIDDEN');
 }

 // Non-ledger pool rejected
 await f.ui('set_pool_cap',{pool:'codex',tokens:200000},400);
 // Out-of-range rejected
 await f.ui('set_pool_cap',{pool:'dsh',tokens:100},400);

 // Valid override persisted and reflected identically in status.pools and state.pools
 const saved=await f.ui('set_pool_cap',{pool:'dsh',tokens:500000});
 assert.equal(saved.ok,true);
 assert.equal(saved.tokens,500000);
 assert.equal(saved.effectiveTokens,500000);
 assert.equal(fs.existsSync(capsFile),true);

 const h=await f.peer();
 await f.ui('scan');
 const st=await f.ui('state');
 const hs=await h('status');
 assert.deepEqual(hs.pools,st.pools);
 assert.equal(st.pools.dsh.localLedger.cap,500000);
 assert.equal(st.poolCapOverrides.dsh,500000);
 assert(Array.isArray(st.pricingCatalog.dsh)&&st.pricingCatalog.dsh.length>=2);

 // Reopening ledger reads persisted cap
 const reopened=openLedger({dir:path.join(f.base,'ledger')});
 assert.equal(reopened.getPoolTokenCaps().dsh,500000);
 assert.equal(reopened.view().pools.dsh.limits.tokens,500000);

 // Reset removes override cleanly
 const reset=await f.ui('set_pool_cap',{pool:'dsh',tokens:null});
 assert.equal(reset.ok,true);
 assert.equal(reset.tokens,null);
 assert.equal((await f.ui('state')).poolCapOverrides.dsh,undefined);
});

test('override_task_model keeps recommendation, rotates nonce, blocks post-start edits, and executes user choice',async t=>{
 const executed=[];
 const f=await fixture(t,{
  scan:async()=>({
   ...inventory(['gpt-6.2-sol','gpt-6-luna'],['gemini-4-neon-high','gemini-helium-high']),
   dsh:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash','deepseek-v4-pro'],version:'1.0.0'}
  }),
  work:async args=>{
   assert(consume(args.grant,args));
   executed.push({pool:args.id,model:args.model});
   args.onSubmission(true);
   return {usage:{input:20,output:10,total:30},content:'ok'};
  }
 });
 const planRes=await f.ui('plan',{tasks:[task('编写工具函数',{level:'常规'})]});
 const planId=planRes.planId;
 const before=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 const origNonce=before.nonce;
 const origRec=before.recommended[1];
 assert(origRec&&origRec.poolId);

 // Override to an explicitly different eligible model (codex / gpt-6-luna or agy / gemini-4-neon-high)
 const targetOverride=origRec.poolId==='codex'?{poolId:'agy',modelId:'gemini-4-neon-high'}:{poolId:'codex',modelId:'gpt-6-luna'};
 const ovRes=await f.ui('override_task_model',{id:planId,nonce:origNonce,task:1,override:targetOverride});
 assert.equal(ovRes.ok,true);
 const after=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 assert.notEqual(after.nonce,origNonce);
 assert.deepEqual(after.recommended[1],origRec);
 assert.deepEqual(after.overrides[1],targetOverride);
 assert.equal(after.preview.items[0].final.assignedPool,targetOverride.poolId);
 assert.equal(after.preview.items[0].routing.model,targetOverride.modelId);

 // Old nonce must fail
 await f.ui('override_task_model',{id:planId,nonce:origNonce,task:1,override:null},400);

 // Restore recommendation works
 await f.ui('override_task_model',{id:planId,nonce:after.nonce,task:1,override:null});
 const restored=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 assert.equal(restored.overrides[1],undefined);
 assert.equal(restored.preview.items[0].final.assignedPool,origRec.poolId);

 // Apply override again and actually confirm execution
 await f.ui('override_task_model',{id:planId,nonce:restored.nonce,task:1,override:targetOverride});
 const ready=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 await f.ui('confirm',{id:planId,nonce:ready.nonce,consent:true});
 for(let i=0;i<100;i++){
  const cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
  if(cur?.job&&cur.job.state!=='running')break;
  await new Promise(r=>setTimeout(r,15));
 }
 assert.equal(executed.length,1);
 assert.equal(executed[0].pool,targetOverride.poolId);
 assert.equal(executed[0].model,targetOverride.modelId);

 // Post-start override must be rejected
 const done=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 await f.ui('override_task_model',{id:planId,nonce:done.nonce,task:1,override:null},400);
});

test('legacy standby models are listed separately and can be picked by explicit override',async t=>{
 const executed=[];
 const f=await fixture(t,{
  scan:async()=>({
   ...inventory(['gpt-6.3-astra','gpt-6.2-sol','gpt-6.2-astra','gpt-6-luna']),
   dsh:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash'],version:'1.0.0',capabilities:{model:true,structured:true}}
  }),
  work:async args=>{
   assert(consume(args.grant,args));
   executed.push({pool:args.id,model:args.model});
   args.onSubmission(true);
   return {usage:{input:20,output:10,total:30},content:'ok'};
  }
 });
 await f.ui('scan');
 const codex=(await f.ui('state')).pools.codex;
 assert.equal(codex.eligible,true);
 // Active families are the default list; legacy ones are surfaced separately.
 assert.deepEqual([...codex.models].sort(),['gpt-6-luna','gpt-6.2-sol','gpt-6.3-astra']);
 assert.equal(codex.modelCount,3);
 assert.deepEqual(codex.standbyModels,['gpt-6.2-astra']);
 const planRes=await f.ui('plan',{tasks:[task('编写工具函数',{level:'常规'})]});
 const planId=planRes.planId;
 let cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 // Never auto-recommended.
 assert.notEqual(cur.preview.items[0].routing.model,'gpt-6.2-astra');
 // Explicit override to the legacy model is honored.
 const ov=await f.ui('override_task_model',{id:planId,nonce:cur.nonce,task:1,override:{poolId:'codex',modelId:'gpt-6.2-astra'}});
 assert.equal(ov.ok,true);
 assert.equal(ov.preview.items[0].final.assignedPool,'codex');
 assert.equal(ov.preview.items[0].routing.model,'gpt-6.2-astra');
 // The full execution path (pre-submit recheck included) accepts the legacy override.
 cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 await f.ui('confirm',{id:planId,nonce:cur.nonce,consent:true});
 for(let i=0;i<100;i++){
  cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
  if(cur?.job&&cur.job.state!=='running')break;
  await new Promise(r=>setTimeout(r,15));
 }
 assert.equal(executed.length,1);
 assert.deepEqual(executed[0],{pool:'codex',model:'gpt-6.2-astra'});
 // Restoring the recommendation on a fresh plan brings back an active family only.
 const plan2=(await f.ui('plan',{tasks:[task('再写一个工具函数',{level:'常规'})]})).planId;
 cur=(await f.ui('state')).list.find(x=>x.preview.planId===plan2);
 await f.ui('override_task_model',{id:plan2,nonce:cur.nonce,task:1,override:{poolId:'codex',modelId:'gpt-6.2-astra'}});
 cur=(await f.ui('state')).list.find(x=>x.preview.planId===plan2);
 const reset=await f.ui('override_task_model',{id:plan2,nonce:cur.nonce,task:1,override:null});
 assert.equal(reset.ok,true);
 assert.notEqual(reset.preview.items[0].routing.model,'gpt-6.2-astra');
});

test('split, unsplit and override reuse the fresh snapshot and only re-probe once it expires',async t=>{
 let now=Date.parse('2026-12-28T20:00:00.000Z'),scans=0;
 const f=await fixture(t,{
  clock:()=>now,
  scan:async()=>{
   scans++;
   return {
    ...inventory(['gpt-6.3-astra','gpt-6.2-sol','gpt-6-luna'],['gemini-4-neon-high']),
    at:new Date(now).toISOString(),
    dsh:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash'],version:'1.0.0',capabilities:{model:true,structured:true}}
   };
  }
 });
 await f.ui('scan');
 const planRes=await f.ui('plan',{tasks:[task('实现核心模块',{level:'复杂',format:'js',children:[
  {text:'编写核心数据结构与导出接口',level:'常规',format:'js'},
  {text:'编写边界参数校验与错误处理',level:'常规',format:'js'}
 ]})]});
 const planId=planRes.planId;
 const beforeEditing=scans;
 let cur=await f.find(planId);

 // Fresh snapshot: split, override and unsplit must not probe the CLIs again.
 const split=await f.ui('split_task',{id:planId,nonce:cur.nonce,task:1});
 assert.equal(split.ok,true);
 assert.equal(scans,beforeEditing);
 cur=await f.find(planId);
 const ov=await f.ui('override_task_model',{id:planId,nonce:cur.nonce,task:1,override:{poolId:'codex',modelId:'gpt-6.2-sol'}});
 assert.equal(ov.ok,true);
 assert.equal(scans,beforeEditing);
 cur=await f.find(planId);
 const un=await f.ui('unsplit_task',{id:planId,nonce:cur.nonce,nodeId:split.splitNodeId});
 assert.equal(un.ok,true);
 assert.equal(scans,beforeEditing);

 // Once the snapshot leaves the freshness window (75s) the next edit reads once, then stays fast.
 now+=80000;
 cur=await f.find(planId);
 const again=await f.ui('split_task',{id:planId,nonce:cur.nonce,task:1});
 assert.equal(again.ok,true);
 assert.equal(scans,beforeEditing+1);
 cur=await f.find(planId);
 const again2=await f.ui('unsplit_task',{id:planId,nonce:cur.nonce,nodeId:again.splitNodeId});
 assert.equal(again2.ok,true);
 assert.equal(scans,beforeEditing+1);
});

test('split_task remaps DAG deps, preserves untouched overrides, enforces privacy & per-branch max-6, and executes',async t=>{
 const executed=[];
 const f=await fixture(t,{
  scan:async()=>({
   ...inventory(['gpt-6.2-sol','gpt-6-luna'],['gemini-4-neon-high','gemini-helium-high']),
   dsh:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash','deepseek-v4-pro'],version:'1.0.0',capabilities:{model:true,structured:true}}
  }),
  work:async args=>{
   assert(consume(args.grant,args));
   executed.push({target:args.task.target,pool:args.id,model:args.model});
   args.onSubmission(true);
   return {usage:{input:20,output:10,total:30},content:'ok'};
  }
 });
 const st0=await f.ui('state');
 const planRes=await f.ui('plan',{tasks:[
  task('实现核心模块',{role:st0.roles[2],level:'复杂',format:'js',children:[
   {text:'编写核心数据结构与导出接口',role:st0.roles[2],level:'常规',format:'js'},
   {text:'编写边界参数校验与错误处理',role:st0.roles[2],level:'常规',format:'js'}
  ]}),
  task('集成测试与验收',{role:st0.roles[5],level:'常规',format:'md',after:[1]}),
  task('本地保密整理',{role:st0.roles[6],level:'简单',format:'md',privacy:'local_only'})
 ]});
 const planId=planRes.planId;
 let cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 // Host-authored preset children are surfaced as expandable counts; tasks without preset have none.
 assert.equal(planRes.items[0].expandable,2);
 assert.equal(planRes.items[1].expandable,undefined);
 assert.equal(cur.taskTree[0].expandable,2);
 assert.equal(cur.taskTree[1].expandable,undefined);

 // Override task 2 before splitting task 1; untouched task 2's override should shift to index 3!
 await f.ui('override_task_model',{id:planId,nonce:cur.nonce,task:2,override:{poolId:'codex',modelId:'gpt-6-luna'}});
 cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 const origNonce=cur.nonce;

 // Privacy downgrade when splitting local_only task 3 must be rejected
 await f.ui('split_task',{id:planId,nonce:origNonce,task:3,subTasks:[
  {text:'保密子项一',role:st0.roles[6],level:'简单',format:'md',privacy:'any'},
  {text:'保密子项二',role:st0.roles[6],level:'简单',format:'md',privacy:'local_only'}
 ]},400);

 // Exceeding the per-branch cap of 6 leaves must be rejected (1 - 1 + 7 = 7)
 await f.ui('split_task',{id:planId,nonce:origNonce,task:1,subTasks:Array.from({length:7},(_,i)=>({
  text:'子项 '+(i+1),role:st0.roles[2],level:'简单',format:'js',privacy:'any'
 }))},400);

 // Valid one-click auto-split (no subTasks passed) on task 1 -> 2 parallel sub-tasks (total becomes 4)
 const autoRes=await f.ui('split_task',{id:planId,nonce:origNonce,task:1});
 assert.equal(autoRes.ok,true);
 assert.equal(autoRes.count,2);
 assert.match(autoRes.splitNodeId,/^n\d+$/);
 cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 assert.notEqual(cur.nonce,origNonce);
 assert.equal(cur.preview.items.length,4);
 assert.equal(cur.taskTree[0].id,autoRes.splitNodeId);
 assert.equal(cur.taskTree[0].parent.text,'实现核心模块');
 assert.equal(cur.taskTree[0].children.length,2);
 // Expanded children are the host-authored preset texts, not template suffixes.
 assert.equal(cur.tasks[0].text,'编写核心数据结构与导出接口');
 assert.equal(cur.tasks[1].text,'编写边界参数校验与错误处理');
 // Preset children default to parallel so every sub-task is immediately runnable & gets a live model recommendation
 assert.deepEqual(cur.preview.items[0].after,[]);
 assert.deepEqual(cur.preview.items[1].after,[]);
 // Former task 2 is now task 3, depends on BOTH [1, 2], and kept its user override!
 assert.deepEqual(cur.preview.items[2].after,[1,2]);
 assert.deepEqual(cur.overrides[3],{poolId:'codex',modelId:'gpt-6-luna'});
 assert.equal(cur.preview.items[2].routing.model,'gpt-6-luna');
 assert(cur.recommended[1]&&cur.recommended[2]);
 assert.equal(cur.overrides[1],undefined);
 assert.equal(cur.overrides[2],undefined);

 // Old nonce must fail
 await f.ui('split_task',{id:planId,nonce:origNonce,task:1},400);
 // Explicit sequential nested split on child 1 (total becomes 5) also works
 const sp=await f.ui('split_task',{id:planId,nonce:cur.nonce,task:1,sequential:true,subTasks:[
  {text:'编写数据结构定义',role:st0.roles[2],level:'简单',format:'js',privacy:'any'},
  {text:'编写算法主函数',role:st0.roles[2],level:'常规',format:'js',privacy:'any'}
 ]});
 assert.equal(sp.ok,true);
 assert.equal(sp.count,2);
 cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 assert.equal(cur.preview.items.length,5);
 assert.deepEqual(cur.preview.items[1].after,[1]);
 assert.equal(cur.taskTree[0].children[0].children.length,2);

 // Unsplit on the TOP split node rolls the ENTIRE subtree back to the exact original 3-task plan!
 const preUnsplitNonce=cur.nonce;
 const unRes=await f.ui('unsplit_task',{id:planId,nonce:preUnsplitNonce,nodeId:autoRes.splitNodeId});
 assert.equal(unRes.ok,true);
 assert.equal(unRes.restoredNodeId,autoRes.splitNodeId);
 assert.equal(unRes.removedCount,3);
 cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 assert.notEqual(cur.nonce,preUnsplitNonce);
 assert.equal(cur.preview.items.length,3);
 assert.equal(cur.tasks[0].text,'实现核心模块');
 assert.equal(cur.taskTree[0].children,undefined);
 assert.deepEqual(cur.preview.items[1].after,[1]);
 assert.deepEqual(cur.overrides[2],{poolId:'codex',modelId:'gpt-6-luna'});
 // Old nonce rejected
 await f.ui('unsplit_task',{id:planId,nonce:preUnsplitNonce,nodeId:autoRes.splitNodeId},400);

 // Re-split before confirming execution -> runs non-local tasks, then post-start split/unsplit fail
 const spAgain=await f.ui('split_task',{id:planId,nonce:cur.nonce,task:1});
 cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
 await f.ui('confirm',{id:planId,nonce:cur.nonce,consent:true});
 for(let i=0;i<100;i++){
  cur=(await f.ui('state')).list.find(x=>x.preview.planId===planId);
  if(cur?.job&&cur.job.state!=='running')break;
  await new Promise(r=>setTimeout(r,15));
 }
 assert(executed.length>=1);
 await f.ui('split_task',{id:planId,nonce:cur.nonce,task:1,subTasks:[
  {text:'甲',role:st0.roles[2],level:'简单',format:'js',privacy:'any'},
  {text:'乙',role:st0.roles[2],level:'简单',format:'js',privacy:'any'}
 ]},400);
 await f.ui('unsplit_task',{id:planId,nonce:cur.nonce,nodeId:spAgain.splitNodeId},400);
});

test('split_task expands only host-authored preset children, nests, rejects tasks without a preset, and restores the preset on unsplit',async t=>{
 const f=await fixture(t,{
  scan:async()=>({
   ...inventory(['gpt-6.2-sol','gpt-6-luna'],['gemini-4-neon-high','gemini-helium-high']),
   dsh:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash','deepseek-v4-pro'],version:'1.0.0',capabilities:{model:true,structured:true}}
  })
 });
 const st0=await f.ui('state');
 const preset=[
  {text:'定义数据结构字段',role:st0.roles[2],level:'简单',format:'js'},
  {text:'实现序列化与导出',role:st0.roles[2],level:'简单',format:'js'}
 ];
 const planRes=await f.ui('plan',{tasks:[
  task('实现核心模块',{role:st0.roles[2],level:'复杂',format:'js',children:[
   {text:'编写核心数据结构与导出接口',role:st0.roles[2],level:'常规',format:'js',children:preset},
   {text:'编写边界参数校验与错误处理',role:st0.roles[2],level:'常规',format:'js'}
  ]}),
  task('集成测试与验收',{role:st0.roles[5],level:'常规',after:[1],format:'md'})
 ]});
 const planId=planRes.planId;
 const find=async()=>f.find(planId);
 let cur=await find();
 assert.equal(planRes.items[0].expandable,2);
 assert.equal(planRes.items[1].expandable,undefined);
 assert.equal(cur.taskTree[0].expandable,2);
 assert.equal(cur.taskTree[1].expandable,undefined);

 // Expanding task 1 uses the preset texts verbatim and keeps the child's own nested preset.
 const first=await f.ui('split_task',{id:planId,nonce:cur.nonce,task:1});
 assert.equal(first.ok,true);
 assert.equal(first.count,2);
 cur=await find();
 assert.equal(cur.preview.items.length,3);
 assert.equal(cur.tasks[0].text,'编写核心数据结构与导出接口');
 assert.equal(cur.tasks[1].text,'编写边界参数校验与错误处理');
 assert.equal(cur.taskTree[0].children[0].expandable,2);
 assert.equal(cur.taskTree[0].children[1].expandable,undefined);
 assert.deepEqual(cur.preview.items[2].after,[1,2]);

 // Nested expansion of child 1 uses its preset children.
 const second=await f.ui('split_task',{id:planId,nonce:cur.nonce,task:1});
 assert.equal(second.ok,true);
 assert.equal(second.count,2);
 cur=await find();
 assert.equal(cur.preview.items.length,4);
 assert.equal(cur.tasks[0].text,'定义数据结构字段');
 assert.equal(cur.tasks[1].text,'实现序列化与导出');
 assert.equal(cur.taskTree[0].children[0].children.length,2);

 // A task with no preset cannot be split automatically (leaf 3 = former preset child 2).
 await f.ui('split_task',{id:planId,nonce:cur.nonce,task:3},400);
 await f.ui('split_task',{id:planId,nonce:cur.nonce,task:4},400);

 // Unsplit the root: text and preset come back, so it can be expanded again.
 const un=await f.ui('unsplit_task',{id:planId,nonce:cur.nonce,nodeId:first.splitNodeId});
 assert.equal(un.ok,true);
 assert.equal(un.removedCount,3);
 cur=await find();
 assert.equal(cur.preview.items.length,2);
 assert.equal(cur.tasks[0].text,'实现核心模块');
 assert.equal(cur.taskTree[0].expandable,2);
 const again=await f.ui('split_task',{id:planId,nonce:cur.nonce,task:1});
 assert.equal(again.ok,true);
 assert.equal(again.count,2);

 // Preset validation: 1 child, 4 children, over-depth, and privacy widening are rejected.
 const badPlan=children=>f.ui('plan',{tasks:[task('边界检查',{children})]},400);
 await badPlan([{text:'只有一个子任务'}]);
 await badPlan([{text:'一'},{text:'二'},{text:'三'},{text:'四'}]);
 let deep=[{text:'末级一'},{text:'末级二'}];
 for(let d=0;d<3;d++)deep=[{text:'第'+(d+1)+'层一',children:deep},{text:'第'+(d+1)+'层二'}];
 await badPlan(deep);
 await f.ui('plan',{tasks:[task('本地保密任务',{privacy:'local_only',children:[
  {text:'保密子项一',privacy:'any'},{text:'保密子项二',privacy:'local_only'}
 ]})]},400);
});


test('workbench sidebar icons, peer agyPartner with Claude Code icon, pool cap dialog, model override UI, and zero overflow',t=>{
 const prevPartner=process.env.ROUTELAB_AGY_PARTNER;
 process.env.ROUTELAB_AGY_PARTNER='1';
 t.after(()=>{if(prevPartner===undefined)delete process.env.ROUTELAB_AGY_PARTNER;else process.env.ROUTELAB_AGY_PARTNER=prevPartner});
 return withBrowser(t,{
  scan:async()=>{
   const agy=frame(['gemini-4-neon-high','gemini-helium-high','claude-sonnet-5-5-medium','claude-opus-5-5-medium'],74);
   const partner=frame(['claude-sonnet-5-5-medium','claude-opus-5-5-medium'],62);
   return {
    at:new Date().toISOString(),
    codex:frame(['gpt-6.2-sol','gpt-6-luna'],81),
    agy:{...agy,groups:['Gemini','Partner'],selectedGroup:'Gemini',groupWindows:partner.windows.map(w=>({...w,group:'Partner'}))},
    dsh:{state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash','deepseek-v4-pro'],version:'1.0.0',capabilities:{model:true,structured:true}},
    mcode:{state:'login',detected:true,cliReady:true,loginState:'unverified',models:[],version:'0.9.4'},
    qoder:{state:'probe_only',detected:true,models:[]},
    ds:{state:'noKey',models:[]}
   };
  }
 },async({page,service,run,wait})=>{
  await wait("document.querySelector('.agent-icon-btn.icon-agyPartner img')?.complete");
  // 1. Slim vertical icon rail: agyPartner is a top-level peer labeled Claude Code with concentric dual rings
  // (outer = 7d weekly, inner = 5h), dsh has single ledger ring, and uncallable adapters are hidden.
  const layout=await run(`(()=>{
   const sidebarW=document.querySelector('.agent-sidebar').getBoundingClientRect().width;
   const cards=[...document.querySelectorAll('#resources > .pool')];
   const tops=cards.map(c=>c.getBoundingClientRect().top);
   const strictlyVertical=tops.every((t,i)=>i===0||t>tops[i-1]);
   const agy=document.querySelector('#resources > [data-pool=agy]');
   const partner=document.querySelector('#resources > [data-pool=agyPartner]');
   const dsh=document.querySelector('#resources > [data-pool=dsh]');
   const nested=agy?.querySelector('[data-pool=agyPartner]');
   const partnerName=partner?.querySelector('.agent-name')?.textContent||'';
   const partnerImg=partner?.querySelector('.agent-icon-btn.icon-agyPartner img');
   const partnerIconOk=Boolean(partnerImg&&partnerImg.complete&&partnerImg.naturalWidth>0&&partnerImg.getAttribute('src')==='/icons/agyPartner.svg');
   const r7d=Number(partner?.querySelector('svg.quota-rings circle[data-ring="7d"]')?.getAttribute('r')||0);
   const r5h=Number(partner?.querySelector('svg.quota-rings circle[data-ring="5h"]')?.getAttribute('r')||0);
   const dshRing=!!dsh?.querySelector('svg.quota-rings circle[data-ring="ledger"]');
   const restFlyout=partner?.querySelector('.quota-flyout');
   const restFlyoutStyle=restFlyout?getComputedStyle(restFlyout):null;
   const restFlyoutW=restFlyout?restFlyout.getBoundingClientRect().width:999;
   const restPopoverDisplay=partner?getComputedStyle(partner.querySelector('.model-popover')).display:'';
   const dshEst=dsh?.querySelector('.est-tag')?.textContent||'';
   const codexModels=[...(document.querySelectorAll('#resources > [data-pool=codex] .popover-list code'))].map(n=>n.textContent);
   const hasQoder=!!document.querySelector('#resources [data-pool=qoder]');
   const hasMcode=!!document.querySelector('#resources [data-pool=mcode]');
   return {sidebarW,strictlyVertical,hasAgy:!!agy,hasPartner:!!partner,nested:!!nested,partnerName,hasPartnerIcon:partnerIconOk,r7d,r5h,dshRing,restFlyoutOpacity:restFlyoutStyle?.opacity,restFlyoutW,restPopoverDisplay,dshEst,codexModels,hasQoder,hasMcode};
  })()`);
  assert(layout.sidebarW<=90,'expected slim vertical rail <=90px, got '+layout.sidebarW);
  assert.equal(layout.strictlyVertical,true);
  assert.equal(layout.hasAgy,true);
  assert.equal(layout.hasPartner,true);
  assert.equal(layout.nested,false);
  assert.equal(layout.partnerName,'Claude Code');
  assert.equal(layout.hasPartnerIcon,true);
  assert(layout.r7d>0&&layout.r5h>0&&layout.r7d>layout.r5h,'expected outer 7d ring > inner 5h ring: '+layout.r7d+' vs '+layout.r5h);
  assert.equal(layout.dshRing,true);
  assert.equal(layout.restFlyoutOpacity,'0');
  assert(layout.restFlyoutW<=2,'expected collapsed resting flyout width <=2, got '+layout.restFlyoutW);
  assert.equal(layout.restPopoverDisplay,'none');
  assert.equal(layout.hasQoder,false);
  assert.equal(layout.hasMcode,false);
  assert.match(layout.dshEst,/预估/);
  assert(layout.codexModels.includes('gpt-6.2-sol'));
  const readyDotBg=await run("getComputedStyle(document.querySelector('[data-pool=codex] .status-dot.ready')).backgroundColor");
  assert.equal(readyDotBg,'rgb(34, 197, 94)');
  const errDotBg=await run("(()=>{const d=document.createElement('span');d.className='status-dot error';document.body.append(d);const c=getComputedStyle(d).backgroundColor;d.remove();return c})()");
  assert.equal(errDotBg,'rgb(239, 68, 68)');

  // 2. Focus/hover expands quota flyout (7d & 5h) while model popover stays closed;
  // clicking the icon opens model popover and hides the quota flyout.
  await run("document.querySelector('[data-pool=agyPartner] .agent-icon-btn').focus()");
  await wait("(()=>{const f=document.querySelector('[data-pool=agyPartner] .quota-flyout');return getComputedStyle(f).opacity==='1'&&f.getBoundingClientRect().width>150})()");
  const hoverState=await run(`(()=>{
   const p=document.querySelector('[data-pool=agyPartner]');
   return {
    flyoutText:p.querySelector('.quota-flyout').innerText,
    popoverDisplay:getComputedStyle(p.querySelector('.model-popover')).display
   };
  })()`);
  assert.match(hoverState.flyoutText,/7d/);
  assert.match(hoverState.flyoutText,/5h/);
  assert.equal(hoverState.popoverDisplay,'none');

  await run("document.querySelector('[data-pool=agyPartner] .agent-icon-btn').click()");
  await wait("getComputedStyle(document.querySelector('[data-pool=agyPartner] .quota-flyout')).opacity==='0'");
  const popVisible=await run("getComputedStyle(document.querySelector('[data-pool=agyPartner] .model-popover')).display");
  assert.equal(popVisible,'block');
  const partnerModels=await run("[...document.querySelectorAll('[data-pool=agyPartner] .popover-list code')].map(n=>n.textContent)");
  assert(partnerModels.includes('claude-sonnet-5-5-medium'));

  // Moving the mouse away from both icon and model popover auto-dismisses it cleanly
  await run("document.querySelector('[data-pool=agyPartner] .agent-icon-wrap').dispatchEvent(new MouseEvent('mouseleave'))");
  await wait("getComputedStyle(document.querySelector('[data-pool=agyPartner] .model-popover')).display==='none'");
  const afterLeaveFlyout=await run("getComputedStyle(document.querySelector('[data-pool=agyPartner] .quota-flyout')).opacity");
  assert.equal(afterLeaveFlyout,'0');

  // 3. Open API pool cap dialog via icon button, enter shorthand '8000k', verify live official-pricing conversion & save 8,000,000
  await run("document.querySelector('[data-pool=dsh] .agent-row-top button').click()");
  await wait("$('pool-cap-dialog').open");
  const dlgText=await run("$('pool-cap-dialog').innerText");
  assert.match(dlgText,/预估值/);
  assert.match(dlgText,/不代表真实金额/);
  await run("$('pool-cap-input').value='8000k';$('pool-cap-input').dispatchEvent(new Event('input'))");
  const est8m=await run("$('pool-cap-estimate').innerText");
  assert.match(est8m,/8,000,000/);
  assert.match(est8m,/\$1\.92/);
  assert.match(est8m,/\$7\.39/);
  await run("$('pool-cap-save').click()");
  await wait("$('pool-cap-status').innerText.includes('8,000,000')");
  assert.equal((await service.ui('state')).poolCapOverrides.dsh,8000000);
  await run("$('pool-cap-close').click()");
  const dshBadge8m=await run("document.querySelector('#resources > [data-pool=dsh] .est-tag').textContent");
  assert.match(dshBadge8m,/8M/);
  assert.match(dshBadge8m,/\$1\.92/);

  // 4. Verify monochrome dark theme, merged topbar inside full-height queue panel, no + 新建计划 button,
  // no split modal, hidden idle budget bar, no queue header icon, and SVG refresh icon.
  const chrome=await run(`({
   hasToggle:!!document.getElementById('toggle-composer'),
   hasSplitDlg:!!document.getElementById('split-task-dialog'),
   hasDetachedTopbar:!!document.querySelector('header.topbar'),
   hasMergedTopbar:!!document.querySelector('.panel-queue .queue-topbar'),
   panelFillsViewport:document.querySelector('.panel-queue').getBoundingClientRect().height>=window.innerHeight-40,
   budgetHidden:Boolean(document.getElementById('budget-bar')?.hidden),
   hasQueueHead:!!document.querySelector('.queue-head'),
   hasScanSvg:!!document.querySelector('#scan svg'),
   scanText:document.getElementById('scan').textContent.trim(),
   colorScheme:getComputedStyle(document.documentElement).colorScheme
  })`);
  assert.equal(chrome.hasToggle,false);
  assert.equal(chrome.hasSplitDlg,false);
  assert.equal(chrome.hasDetachedTopbar,false);
  assert.equal(chrome.hasMergedTopbar,true);
  assert.equal(chrome.panelFillsViewport,true);
  assert.equal(chrome.budgetHidden,true);
  assert.equal(chrome.hasQueueHead,false);
  assert.equal(chrome.hasScanSvg,true);
  assert.equal(chrome.scanText,'');
  assert.equal(chrome.colorScheme,'dark');

  const runDisabledEmpty=await run("document.getElementById('run-queue')?.disabled");
  assert.equal(runDisabledEmpty,true);

  // Create a plan and verify queue model override select shows recommendation and switches model
  await service.ui('plan',{tasks:[task('编写模块',{children:[
   {text:'编写核心函数',children:[{text:'实现主逻辑'},{text:'实现参数校验'}]},
   {text:'编写使用说明'}
  ]})]});
  await run('refresh()');
  await wait("!!document.querySelector('.model-override-select')");
  const topbarActs=await run(`({
   inTopbar:!!document.querySelector('.queue-topbar .head-actions #run-queue'),
   runEnabled:document.getElementById('run-queue')?.disabled===false,
   cardActionsCount:document.querySelectorAll('.plan .actions').length,
   hasRemoveText:document.getElementById('queue').innerText.includes('移除卡片')
  })`);
  assert.equal(topbarActs.inTopbar,true);
  assert.equal(topbarActs.runEnabled,true);
  assert.equal(topbarActs.cardActionsCount,0);
  assert.equal(topbarActs.hasRemoveText,false);

  // Clicking top-right #scan refreshes quotas AND replans pending tasks (rotating nonce)
  const nonceBeforeScan=await run("state.list[0].nonce");
  await run("document.getElementById('scan').click()");
  await wait("state.list[0].nonce!=='"+nonceBeforeScan+"'");

  // Clicking top-right #run-queue opens the confirmation modal cleanly
  await run("document.getElementById('run-queue').click()");
  await wait("$('review').open");
  await run("$('back').click()");

  const recText=await run("document.querySelector('.model-rec-badge').innerText");
  assert.match(recText,/★/);
  await run("(()=>{const s=document.querySelector('.model-override-select');s.value='codex::gpt-6-luna';s.dispatchEvent(new Event('change'))})()");
  await wait("document.querySelector('.task')?.innerText.includes('用户自选')");
  const selectedModel=await run("(async()=>(await api('state')).list[0].preview.items[0].routing.model)()");
  assert.equal(selectedModel,'gpt-6-luna');

  // 5. Clicking + shrinks Task 1 to the left (NO model shown on parent), emerges 2 right-hand sub-tasks
  // connected by SVG Bezier curves + clickable junction node, and clicking the node collapses back cleanly.
  const beforeW=await run("document.querySelector('#queue .task').getBoundingClientRect().width");
  await run("document.querySelector('.task-split-btn').click()");
  await wait("document.querySelectorAll('#queue .task-branch').length===1&&document.querySelectorAll('#queue .branch-children .task').length===2");
  await wait("document.querySelectorAll('#queue svg.branch-connector path.branch-path').length>=3");
  await wait("document.querySelector('.branch-parent').getBoundingClientRect().width < "+beforeW+"*0.55");
  const branchInfo=await run(`(()=>{
   const parent=document.querySelector('.branch-parent');
   const children=document.querySelector('.branch-children');
   const pRect=parent.getBoundingClientRect();
   const cRect=children.getBoundingClientRect();
   return {
    parentW:pRect.width,
    parentRight:pRect.right,
    childrenLeft:cRect.left,
    parentModelBadges:parent.querySelectorAll('.model-rec-badge,.model-override-select').length,
    childSelects:children.querySelectorAll('.model-override-select').length,
    childBadges:children.querySelectorAll('.model-rec-badge').length,
    hasJunctionNode:!!document.querySelector('.branch-junction .branch-node-btn'),
    hasOpenDlg:!!document.querySelector('dialog[open]')
   };
  })()`);
  assert(branchInfo.parentW<beforeW*0.55,'expected parent to shrink: '+branchInfo.parentW+' vs '+beforeW);
  assert(branchInfo.childrenLeft>branchInfo.parentRight,'expected children to the right of parent');
  assert.equal(branchInfo.parentModelBadges,0);
  assert.equal(branchInfo.childSelects,2);
  assert.equal(branchInfo.childBadges,2);
  assert.equal(branchInfo.hasJunctionNode,true);
  assert.equal(branchInfo.hasOpenDlg,false);

  // 6. Responsive overflow check across 360 / 768 / 1280 x zoom 1 / 2 WITH split branch open
  for(const width of [360,768,1280])for(const zoom of [1,2]){
   const viewport=Math.floor(width/zoom);
   await page.send('Emulation.setDeviceMetricsOverride',{width:viewport,height:800,deviceScaleFactor:zoom,mobile:false});
   const overflow=await run("document.documentElement.scrollWidth-innerWidth");
   assert(overflow<=0,'overflow at '+width+'x'+zoom+': '+overflow);
  }

  // 7. Restore desktop viewport, split child 1 to depth 3 -> auto-folds ancestor into .folded-ancestors bar,
  // scroll wheel down -> Overview Map (.plan-overview), scroll wheel up -> back to folded view, then rollback root.
  await page.send('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
  await run("document.querySelector('.branch-children .task .task-split-btn').click()");
  await wait("document.querySelectorAll('#queue .folded-focus-wrap').length===1&&document.querySelectorAll('#queue .folded-ancestors .ancestor-chip').length===1");
  const foldedInfo=await run(`({
   ancestorText:document.querySelector('.folded-ancestors .ancestor-chip').innerText,
   stageParents:document.querySelectorAll('.focused-branch-stage .branch-parent').length,
   stageChildren:document.querySelectorAll('.focused-branch-stage .branch-children .task').length
  })`);
  assert.match(foldedInfo.ancestorText,/编写模块/);
  assert.equal(foldedInfo.stageParents,1);
  assert.equal(foldedInfo.stageChildren,2);

  // Zero overflow check in Folded Depth-3 view
  for(const width of [360,768,1280])for(const zoom of [1,2]){
   const viewport=Math.floor(width/zoom);
   await page.send('Emulation.setDeviceMetricsOverride',{width:viewport,height:800,deviceScaleFactor:zoom,mobile:false});
   const overflow=await run("document.documentElement.scrollWidth-innerWidth");
   assert(overflow<=0,'folded overflow at '+width+'x'+zoom+': '+overflow);
  }

  // Wheel down zooms out into spacious Overview Map showing all 3 levels
  await page.send('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
  await run("document.querySelector('#queue .plan').dispatchEvent(new WheelEvent('wheel',{deltaY:120,bubbles:true,cancelable:true}))");
  await wait("!!document.querySelector('#queue .plan-overview')");
  await wait("document.querySelectorAll('#queue .plan-overview svg.branch-connector path.branch-path').length>=6");
  const ovInfo=await run(`({
   leaves:document.querySelectorAll('#queue .plan-overview .ov-leaf').length,
   branches:document.querySelectorAll('#queue .plan-overview .ov-branch').length
  })`);
  assert.equal(ovInfo.leaves,3);
  assert.equal(ovInfo.branches,2);

  // Zero overflow check in Overview Mode
  for(const width of [360,768,1280])for(const zoom of [1,2]){
   const viewport=Math.floor(width/zoom);
   await page.send('Emulation.setDeviceMetricsOverride',{width:viewport,height:800,deviceScaleFactor:zoom,mobile:false});
   const overflow=await run("document.documentElement.scrollWidth-innerWidth");
   assert(overflow<=0,'overview overflow at '+width+'x'+zoom+': '+overflow);
  }

  // Wait cooldown then wheel up returns to folded depth-3 view
  await page.send('Emulation.setDeviceMetricsOverride',{width:1280,height:800,deviceScaleFactor:1,mobile:false});
  await new Promise(r=>setTimeout(r,360));
  await run("document.querySelector('#queue .plan').dispatchEvent(new WheelEvent('wheel',{deltaY:-120,bubbles:true,cancelable:true}))");
  await wait("!document.querySelector('#queue .plan-overview')&&document.querySelectorAll('#queue .folded-focus-wrap').length===1");

  // Click folded root ancestor chip's (−) button to roll back the entire 3-level subtree to full width
  await run("document.querySelector('.folded-ancestors .ancestor-unsplit-btn').click()");
  await wait("document.querySelectorAll('#queue .task-branch').length===0&&document.querySelectorAll('#queue .task').length===1");
  await wait("document.querySelector('#queue .task').getBoundingClientRect().width >= "+(beforeW-4));
  assert.equal(await run("document.querySelectorAll('#queue .task .model-override-select').length"),1);
  assert.equal(await run("document.querySelectorAll('#queue .task .model-rec-badge').length"),1);
 });
});
