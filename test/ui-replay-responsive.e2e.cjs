'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {withBrowser}=require('./browser.cjs'),{task,inventory}=require('./support.cjs');
for(const mode of ['replay_benchmark','live_human_gated']){
 test('isolated '+mode+' header, dialogs, queue and viewport',t=>withBrowser(t,{mode,scan:async()=>({...inventory(),
  mcode:{state:'login',loginState:'unverified',cliReady:true,models:[],version:'0.9.2'},
  qoder:{state:'probe_only',detected:true,models:[]}})},async({page,service,run})=>{
  const replay=mode==='replay_benchmark',warning='离线回放 · 合成数据';
  assert.equal(await run("$('runtime').innerText.includes('"+warning+"')"),replay);
  assert(await run("document.querySelector('[data-pool=mcode]').innerText.includes('尚未确认登录')"));
  assert(await run("document.querySelector('[data-pool=qoder]')!==null"));
  const h=await service.peer();
  if(replay){
   const a=await service.run(h,[task(),task('截图对比')]);
   await run('refresh()');
   const card=await run("$('queue').innerText");
   assert.match(card,/移除卡片/);assert.doesNotMatch(card,/停止后续派单/);
   assert(await run("[...document.querySelectorAll('#queue .message')].every(n=>n.innerText.trim())"));
   await service.ui('dismiss',{id:a.preview.planId,nonce:a.nonce});
  }
  await h('plan',{tasks:[task(),task(),task(),task(),task('等待',{after:[6]}),task('隐私',{privacy:'local_only'})]});
  await run("refresh().then(()=>{editor(state.list[0].preview.items.map((x,i)=>({...state.list[0].tasks[i],level:x.level,role:x.role,format:i?'md':'android',after:x.after})));approval(state.list[0])})");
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
  assert.equal(service.calls,replay?1:0);
  await run("lost(new Error('offline'))");assert(await run("$('connection').classList.contains('offline')"));
 }));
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
