'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {withBrowser}=require('./browser.cjs');
const {inventory,task}=require('./support.cjs');
const {consume}=require('../ledger.cjs');
const {spawnSync}=require('node:child_process');
const initial="typeof state!=='undefined'&&!!state?.latest?.at";
const fakeDsh={state:'ok',detected:true,cliReady:true,loginState:'operator_confirmed',models:['deepseek-flash','deepseek-v4-pro'],quotaMode:'ledger',capabilities:{model:true,structured:true}};
async function key(page,name,code){
 for(const type of ['keyDown','keyUp'])await page.send('Input.dispatchKeyEvent',{type,key:name,code:name,windowsVirtualKeyCode:code,...(name==="Enter"&&type==="keyDown"?{text:"\r"}:{})});
}
test('CLI explains conflicting and missing gateway options',()=>{
 const invalid=(...args)=>{
  const r=spawnSync(process.execPath,[require.resolve('../cli.cjs'),...args],{encoding:'utf8',windowsHide:true});
  assert.equal(r.status,1);return r.stderr;
 };
 assert.match(invalid('--gateway'),/--config --gateway/);
 assert.match(invalid('--config','--board','--gateway'),/--board 与 --gateway.*--board --live/);
});

test('first visit without login: keyboard, example, dependencies and offline preview',t=>withBrowser(t,{
 scan:async()=>({...inventory([]),dsh:{state:'login',detected:true,cliReady:true,models:[],loginState:'unverified'}})
},async({page,service,run,wait})=>{
 assert.match(await run("document.body.innerText"),/登录状态未确认/);
 assert.equal(await run("document.querySelectorAll('.pool').length"),0);
 for(const [width,scale] of [[360,1],[180,2],[768,1],[1280,1]]){
  await page.send('Emulation.setDeviceMetricsOverride',{width,height:770,deviceScaleFactor:scale,mobile:false});
  assert(await run("document.documentElement.scrollWidth<=innerWidth && document.querySelector('#open-demo').offsetWidth>0"));
  if(width===360)assert(await run("document.querySelector('#open-demo').getBoundingClientRect().bottom<=innerHeight"));
 }
 for(let i=0;i<12&&!await run("document.activeElement.matches('#open-demo')");i++)await key(page,'Tab',9);
 assert.equal(await run('document.activeElement.innerText'),'离线演示');
 await key(page,'Enter',13);
 await wait("document.activeElement===$('brief')");
 await run("$('sample').click()");
 await wait("$('new-plan-drawer').open && $('draft').children.length===2");
 const dep=n=>run("(()=>{const f=document.querySelector('#draft .fields input');f.value='"+n+"';f.dispatchEvent(new Event('input',{bubbles:true}))})()");
 for(const n of ['1','7','2,2','2']){
  await dep(n);assert(await run("$('demo').disabled&&$('plan').disabled&&document.querySelector('#draft .fields input').getAttribute('aria-invalid')==='true'"));
 }
 assert.match(await run("$('draft-status').innerText"),/循环依赖/);
 await dep('');
 await run("$('demo').click()");await wait("$('trial').innerText.includes('模拟分工')");
 assert.equal(service.calls,0);
 assert.equal((await service.ui('state')).list.length,0);
},initial));

test('token cap rejects ambiguous formats and saves only the validated integer',t=>withBrowser(t,{
 scan:async()=>({...inventory(),dsh:fakeDsh})
},async({run,page,wait,service})=>{
 await run("$('resource-summary').click();document.querySelector('#resource-details button').click()");
 await wait("$('pool-cap-dialog').open");
 const type=raw=>run("$('pool-cap-input').value="+JSON.stringify(raw)+";$('pool-cap-input').dispatchEvent(new Event('input'));$('pool-cap-save').disabled");
 for(const raw of ['1,5M','1 5k','1__000','3.0001K','1000.9','999','1001M','-5000',''])assert(await type(raw),raw);
 assert.equal((await service.ui('state')).poolCapOverrides?.dsh,undefined);
 for(const raw of ['1,000','1 000','1_000','8000k','8M','1.5M'])assert.equal(await type(raw),false,raw);
 await run("$('pool-cap-save').click()");await wait("$('pool-cap-status').innerText.includes('1,500,000')");
 assert.equal((await service.ui('state')).poolCapOverrides.dsh,1500000);
 await type('3M');assert.equal(await run("$('pool-cap-status').innerText"),'');
 await key(page,'Escape',27);await wait("!$('pool-cap-dialog').open");
 assert.equal(service.calls,0);
}));

test('review expires on replan, disconnect and TTL, multi-plan never chooses silently',t=>{
 let offset=0;
 return withBrowser(t,{clock:()=>Date.now()+offset},async({run,service,wait,page})=>{
  const host=await service.peer();
  const {planId:id}=await host('plan',{tasks:[task('生成清单')]});
  const {nonce}=await service.find(id);
  await run('refresh()');await run("$('run-queue').click()");
  assert(await run("$('review').open&&!$('send').disabled"));
  await service.ui('replan',{id,nonce});await run('refresh()');
  assert(await run("$('send').disabled&&$('review-status').innerText.includes('已更新')"));
  await service.ui('confirm',{id,nonce,consent:true},400);
  await key(page,'Escape',27);await wait("!$('review').open");
  await run("$('run-queue').click();window.originalFetch=fetch;window.fetch=()=>Promise.reject(Error('offline'));refresh().catch(lost)");
  assert(await run("$('send').disabled&&$('run-queue').disabled"));
  await run("window.fetch=window.originalFetch;refresh()");
  assert(await run("$('send').disabled&&!$('run-queue').disabled"));
  await run("$('back').click()");
  await host('plan',{tasks:[task('整理笔记')]});await run('refresh()');await run("$('run-queue').click()");
  assert(await run("!$('review').open&&document.activeElement.matches('.review-plan')"));
  await run("document.activeElement.click()");
  offset=16*60000;await run('refresh()');
  assert(await run("!state.list.length&&$('review').open&&$('send').disabled"));
  assert.equal(service.calls,0);
 });
});

test('manual draft to replay, rollback a failed choice, dismiss and retry without double scheduling',t=>withBrowser(t,{
 scan:async()=>inventory(['gpt-6.2-sol','gpt-6-luna'])
},async({run,wait,service})=>{
 await run("$('open-demo').click()");
 assert(await run("document.activeElement===$('brief')"));
 await run("$('brief').value='编写一段使用说明';$('brief').dispatchEvent(new Event('input'));$('split').click()");
 await wait("!$('plan').disabled");
 await run("$('plan').click()");await wait("!!document.querySelector('.model-override-select')");
 await run("(()=>{const s=document.querySelector('.model-override-select');s.add(new Option('bad','codex::bad model'));s.value='codex::bad model';s.dispatchEvent(new Event('change'))})()");
 await wait("$('notice').innerText.includes('模型选择未确认')");
 assert.equal(await run("document.querySelector('.model-override-select').value"),'__auto__');
 await run("window.confirm=()=>false;document.querySelector('.dismiss-plan').click()");
 assert.equal((await service.ui('state')).list.length,1);
 await run("window.confirm=()=>true;document.querySelector('.dismiss-plan').click()");
 await wait("state.list.length===0");
 assert.equal(service.calls,0);
 await run("$('open-demo').click();$('plan').click()");
 await wait("!!document.querySelector('.review-plan')");
 await run("document.querySelector('.review-plan').click();$('back').click()");
 assert.equal(service.calls,0);
 await run("$('run-queue').click();$('send').click();$('send').click()");
 await wait("state.list[0]?.job?.state==='completed'");
 assert.equal(service.calls,1);
 assert.match(await run("$('queue').innerText"),/执行回执.*30 tok/);
 assert.equal((await service.ui('state')).budget.spent.tokens,30);
}));

test('replay metered fallback: global continue opens a second review, back and stop spend nothing',t=>{
 let calls=0;
 return withBrowser(t,{
  scan:async()=>calls?{...inventory(),dsh:{...fakeDsh,models:['deepseek-flash']}}:inventory(),
  work:async args=>{
   assert(consume(args.grant,args));calls++;args.onSubmission(true);
   return {error:'quota_exhausted',usage:{input:21,output:9,total:30}};
  }
 },async({run,wait,service})=>{
  const p=await service.ui('plan',{tasks:[task('整理数据 1',{level:'简单'})]});
  await run("refresh()");await run("$('run-queue').click();$('send').click()");
  await wait("state.list[0]?.job?.lifecycleState==='awaiting_grant'");
  assert.equal((await service.find(p.planId)).job.decision.grant.kind,'fallback_to_ledger_agent');
  assert.equal(calls,1);
  await run("$('run-queue').click()");
  assert(await run("$('review').open&&$('scope').innerText.includes('追加授权')"));
  assert.match(await run("$('scope').innerText"),/本次申请.*DeepSeek Harness[\s\S]*原计划.*Codex/);
  await run("$('back').click()");
  assert.equal((await service.find(p.planId)).job.lifecycleState,'awaiting_grant');
  await run("[...document.querySelectorAll('.plan button')].find(b=>b.innerText.includes('停止后续派单')).click()");
  await wait("state.list[0]?.job?.state==='cancelled'");
  assert.equal(calls,1);
 });
});
