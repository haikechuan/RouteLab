'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {withBrowser}=require('./browser.cjs'),{task,inventory}=require('./support.cjs');
for(const mode of ['replay_benchmark','live_human_gated']){
 test('isolated '+mode+' header, dialogs, queue and viewport',t=>{
  let offset=0;
  return withBrowser(t,{mode,clock:()=>Date.now()+offset,scan:async()=>({...inventory(),
  mcode:{state:'login',loginState:'unverified',cliReady:true,models:[],version:'0.9.2'},
  qoder:{state:'probe_only',detected:true,models:[]}})},async({page,service,run})=>{
  const replay=mode==='replay_benchmark',warning='离线回放 · 合成数据';
  assert.equal(await run("$('runtime').innerText.includes('"+warning+"')"),replay);
  assert.equal(await run("document.querySelector('[data-pool=mcode]')===null"),true);
  assert.equal(await run("document.querySelector('[data-pool=qoder]')===null"),true);
  const h=await service.peer();
  if(replay){
   const a=await service.run(h,[task(),task('截图对比')]);
   await run('refresh()');
   const card=await run("$('queue').innerText");
   assert.doesNotMatch(card,/移除卡片/);assert.doesNotMatch(card,/停止后续派单/);
   assert(await run("[...document.querySelectorAll('#queue .message')].every(n=>n.innerText.trim())"));
   await service.ui('dismiss',{id:a.preview.planId,nonce:a.nonce});
  }
  await h('plan',{tasks:[task(),task(),task(),task(),task('等待',{after:[6]}),task('隐私',{privacy:'local_only'})]});
  await run("refresh()");
  if(replay)await run("$('open-demo').click();editor(state.list[0].preview.items.map((x,i)=>({...state.list[0].tasks[i],level:x.level,role:x.role,format:i?'md':'android',after:x.after})))");
  await run("approval(state.list[0])");
  assert.match(await run("$('scope').innerText"),/预计可完成.*6/);
  assert(!await run("document.querySelector('#scope button')!==null"));
  for(const dialog of ['review','flow-review','feedback-dialog']){
   await run("document.querySelector('dialog[open]')?.close();$('"+dialog+"').showModal()");
   if(dialog!=='feedback-dialog')assert.equal(await run("$('"+dialog+"').innerText.includes('"+warning+"')"),replay);
   for(const width of [360,768,1280])for(const zoom of [1,2]){
    const viewport=Math.floor(width/zoom);
    await page.send('Emulation.setDeviceMetricsOverride',{width:viewport,height:800,deviceScaleFactor:zoom,mobile:false});
    const overflow=await run("(()=>{const d=document.querySelector('dialog[open]');return [document.documentElement.scrollWidth-innerWidth,d.scrollWidth-d.clientWidth,...[...document.querySelectorAll('.fields,.fb-controls')].map(el=>el.scrollWidth-el.clientWidth)]})()");
    assert(overflow.every(n=>n<=0),[mode,dialog,width,zoom,overflow].join(' '));
   }
  }
  const sample=await run("state.pools.codex.vendorQuota.sampledAt");
  offset=95000;
  await run("refresh()");
  assert.equal(await run("state.pools.codex.vendorQuota.sampledAt"),sample);
  assert.equal(await run("state.pools.codex.eligible"),false);
  const card=await run("document.querySelector('[data-pool=codex]').innerText");
  assert.match(card,/读数已过期/);assert.match(card,/重新探测/);
  const staleDotBg=await run("getComputedStyle(document.querySelector('[data-pool=codex] .status-dot.stale')).backgroundColor");
  assert.equal(staleDotBg,'rgb(234, 179, 8)');
  const shared={workflow:{remaining:{calls:1,tokens:1}},global:{remaining:{calls:0,tokens:1000000}}};
  const lookahead=require('../workflow.cjs').lookaheadWorkflowBudget({},shared);
  const view=require('../bridge.cjs').workflowView({state:'ready',phase:'proposals',workflowId:'test',artifacts:[],reviews:[]},
   shared.workflow,{preview:{state:'budget_stop',reason:'insufficient_workflow_budget',routingReason:'insufficient_workflow_budget',lookahead}});
  const report=await run("(()=>{const saved=state.workflows;try{state.workflows=["+JSON.stringify(view)+"];renderFlows();return {text:$('flows').innerText,buttons:$('flows').querySelectorAll('button').length}}finally{state.workflows=saved;renderFlows()}})()");
  assert.equal(report.buttons,0);
  assert.equal(report.text.match(/工作流层/g)?.length,1);assert.equal(report.text.match(/跨计划全局层/g)?.length,1);
  assert.doesNotMatch(report.text,/insufficient_workflow_budget|扩充预算|部分阶段/);
  assert.equal(service.calls,replay?1:0);
  await run("lost(new Error('offline'))");assert(await run("$('connection').classList.contains('offline')"));
  });
 });
}

test('CSP board toggles What-If and restores the immutable final plan',t=>withBrowser(t,{},async({page,service,run,wait})=>{
 const fs=require('node:fs'),path=require('node:path'),{pathToFileURL}=require('node:url');
 const file=path.join(service.base,'board.html'),preview=require('../preview.cjs').create(file);
 const rpc=require('../mcp.cjs').session({live:true,preview,recordPlanStats:false});
 rpc({jsonrpc:'2.0',method:'initialize',id:0,params:{protocolVersion:'2025-11-25'}});
 const {planId}=rpc({jsonrpc:'2.0',method:'tools/call',id:1,params:{name:'routelab_plan',arguments:{tasks:[task('按截图写说明')]}}},inventory()).result.structuredContent;
 const open=async()=>page.send('Page.navigate',{url:pathToFileURL(file).href});
 await open();await wait("document.querySelector('#board-original')?.innerText.includes('"+planId+"')");
 const first=await run("$('board-original').innerText");
 assert.match(first,/视觉/);
 await run("$('board-toggle').click()");await wait("simulatorStarted&&!$('simulator').hidden&&current?.rows?.length===1");
 assert.match(await run("$('board-note').innerText"),/仅模拟试算/);
 await run("$('board-toggle').click()");assert.equal(await run("$('board-original').innerText"),first);
 const {marker}=require('../build.cjs'),html=fs.readFileSync(file,'utf8');
 const data=html.split(marker)[1].split('</script>')[0],boot=JSON.parse(data);
 delete boot.ROUTELAB_ALMA.finalPlan;
 fs.writeFileSync(file,html.replace(data,JSON.stringify(boot)));
 await open();await wait("document.querySelector('#board-note')?.innerText.includes('旧格式快照')");
 assert.equal(await run("$('simulator').hidden"),false);
}));
