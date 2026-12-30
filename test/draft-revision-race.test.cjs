'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {withBrowser}=require('./browser.cjs'),{fixture,task}=require('./support.cjs');
const {targetNames}=require('../reason-catalog.js'),E=require('../execution.cjs');
test('local draft preserves text and server enforces the planning boundary',async t=>{
 const f=await fixture(t);
 for(const n of [500,501,1800]){
  const text='文'.repeat(n);
  const rows=await f.ui('draft',{text});assert.equal(rows[0].text,text);
  await f.ui('demo',{tasks:[task(text)]},n<=500?200:400);
 }
 await f.ui('draft',{text:'文'.repeat(1801)},400);
 for(const n of [6,7]){
  await f.ui('draft',{text:Array(n).fill('编写函数').join('；')},n===6?200:400);
  await f.ui('demo',{tasks:Array.from({length:n},()=>task())},n===6?200:400);
 }
 const p=(await f.ui('draft',{text:'Python 脚本输出 JSON'}))[0];
 assert.deepEqual(p.suggestedFormats,['py','json']);assert.equal(p.format,'md');
 const formats=['py','html','html','web','android','json'];
 assert.deepEqual(targetNames(formats,E.formatBundles),E.manifest(formats.map(format=>({format}))));
});
test('editing invalidates previews, keeps hand changes and rejects a 500 ms late response',t=>withBrowser(t,{},async({run})=>{
 await run("$('open-demo').click();document.getElementById('brief').value='编写 Python 脚本'; requestSplit()");
 assert.equal(await run("tasks()[0].format"),'md');
 assert.equal(await run("document.querySelector('.suggestions button').textContent"),'建议 py');
 await run("document.querySelector('.suggestions button').click()");
 assert.equal(await run('tasks()[0].format'),'py');
 for(const change of ["t.value+='甲'","s[0].selectedIndex=(s[0].selectedIndex+1)%s[0].length","s[1].value='简单'","s[2].value='txt'","p.checked=!p.checked","dep.value='2'"]){
  await run("runPlan(true)");assert.equal(await run('previewStale'),false);
  const field=change.startsWith('t.')?'t':change.startsWith('s[')?change.slice(0,4):change.startsWith('p.')?'p':'dep';
  await run("(()=>{const n=$('draft').firstChild,t=n.querySelector('textarea'),s=n.querySelectorAll('select'),p=n.querySelector('input[type=checkbox]'),dep=n.querySelector('.fields input');"+change+";"+field+".dispatchEvent(new Event('input',{bubbles:true}))})()");
  assert.equal(await run('previewStale'),true);
 }
 await run("document.querySelector('.fields input').value=''; editDraft()");
 const manual=await run('tasks()');
 await run("$('brief').value+=' '; $('brief').dispatchEvent(new Event('input')); window.confirm=()=>false;requestSplit()");
 assert.deepEqual(await run('tasks()'),manual);assert(await run('briefDirty'));
 await run("$('keep').click()");assert.deepEqual(await run('tasks()'),manual);
 await run("window.originalApi=api;api=async(a,x)=>{const r=await originalApi(a,x);if(a==='demo')await new Promise(done=>setTimeout(done,500));return r};window.late=runPlan(true);void 0");
 await run("document.querySelector('#draft textarea').value='新草稿';editDraft();window.late");
 assert(await run("previewStale&&!$('trial').textContent.includes('模拟分工')"));
 for(const n of [500,501]){
  await run("document.querySelector('#draft textarea').value='a'.repeat("+n+");editDraft()");
  assert.equal(await run("tasks()[0].text.length"),n);assert.equal(await run("$('plan').disabled"),n>500);
 }
 await run("$('brief').value='新需求';window.confirm=()=>true;requestSplit()");
 assert.equal(await run('tasks()[0].text'),'新需求');
}));
