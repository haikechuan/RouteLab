'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {withBrowser}=require('./browser.cjs');
const {inventory,task}=require('./support.cjs');

test('host workbench: no live composer, MCP branches, estimates, disconnect and review',t=>withBrowser(t,{
 mode:'live_human_gated',scan:async()=>inventory(['gpt-6.2-sol','gpt-6-luna'])
},async({service,run,page,wait})=>{
 const visible=()=>run("document.body.innerText");
 const resize=async(width,scale=1)=>{
  await page.send('Emulation.setDeviceMetricsOverride',{width,height:780,deviceScaleFactor:scale,mobile:false});
  assert(await run("document.documentElement.scrollWidth<=innerWidth"));
 };
 assert.match(await visible(),/等待主脑下发任务/);
 assert.match(await visible(),/主脑未连接/);
 assert.doesNotMatch(await visible(),/手动规划|输入需求|拆分任务|离线演示|载入示例/);
 await run("$('open-demo').click()");
 assert(await run("$('open-demo').hidden&&!$('brief')&&!$('plan')&&!$('split')"));
 await run("document.querySelector('.welcome button').click()");
 assert(await run("document.querySelector('.help').open&&document.activeElement.matches('.help summary')"));
 await run("document.querySelector('.help summary').click()");
 const host=await service.peer();
 await run('refresh()');
 assert.match(await visible(),/主脑已连接 · 1/);
 const {planId}=await host('plan',{tasks:[
  task('编写分账模块',{children:[{text:'校验金额与人数'},{text:'计算每人应付金额并分配余数'}]}),
  task('记录分账示例和边界条件',{after:[1]})
 ]});
 await wait("!!document.querySelector('.review-plan')");
 assert.match(await visible(),/主脑计划/);
 assert.equal(await run("document.querySelectorAll('.task-split-btn').length"),1);
 assert.match(await visible(),/2 个分支/);
 const {preview}=await service.find(planId);
 const t1=preview.items[0].estimateBand.expected;
 const pill=await run("document.querySelector('.task .token-pill').innerText");
 assert(pill.includes(t1.toLocaleString('zh-CN')));
 assert(pill.includes(Number((t1*100/preview.limits.stopAfterTokens).toFixed(1))+'%'));
 await resize(360);await resize(180,2);await resize(1280);
 await run("document.querySelector('.task-split-btn').click()");
 await wait("document.querySelectorAll('.task .token-pill').length===3");
 assert.match(await visible(),/校验金额与人数/);
 assert.match(await visible(),/计算每人应付金额并分配余数/);
 host.close();
 await wait("$('connection').innerText.includes('连接已结束')");
 assert(await run("state.list.length===1&&!$('run-queue').disabled"));
 await run("document.querySelector('.review-plan').click()");
 assert(await run("$('review').open&&$('scope').innerText.includes('主脑计划')"));
 await run("$('back').click()");
 assert.equal(service.calls,0);
 assert(!(await service.find(planId)).job);
}));
