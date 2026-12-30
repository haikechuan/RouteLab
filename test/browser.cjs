'use strict';
// Local, empty profile, no debugging port, no user browser or model providers.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),cp=require('node:child_process');
const assert=require('node:assert/strict'),{setTimeout:pause}=require('node:timers/promises');
const {fixture}=require('./support.cjs');
function channel(chrome,root){
 const child=cp.spawn(chrome,['--headless=new','--user-data-dir='+path.join(root,'profile'),'--remote-debugging-pipe',
 '--window-size=1280,880','--no-first-run','--no-default-browser-check','--no-proxy-server','--disable-component-update',
 '--disable-sync','--disable-background-networking','--disable-extensions','--disable-default-apps','--disable-breakpad',
 '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1','about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe'],windowsHide:true});
 let serial=0,received='',target;
 const active=new Map();
 const end=new Promise(resolve=>child.once('exit',resolve));
 child.stdio[4].setEncoding('utf8');
 child.stdio[4].on('data',s=>{
  received+=s;
  for(let i;(i=received.indexOf('\0'))!==-1;){
   const packet=received.slice(0,i);received=received.slice(i+1);
   if(!packet)continue;
   const msg=JSON.parse(packet);
   if(msg.id&&active.has(msg.id)){active.get(msg.id)(msg);active.delete(msg.id)}
  }
 });
 function send(method,params={},sessionId=target,timeoutMs=12000){
  const id=++serial;
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>{active.delete(id);reject(Error('Browser timeout '+method))},timeoutMs);
   active.set(id,v=>{clearTimeout(timer);if(v.error)reject(Error(method+' '+v.error.message));else resolve(v.result)});
   child.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
  });
 }
 return {send,async open(url){
  assert(url.startsWith('http://127.0.0.1:'));
  // A fresh profile on a hosted runner can take longer than a page command.
  const ver=(await send('Browser.getVersion',{},undefined,45000)).product;
  const {targetId}=await send('Target.createTarget',{url:'about:blank'});
  target=(await send('Target.attachToTarget',{targetId,flatten:true})).sessionId;
  await send('Page.enable'); await send('Page.navigate',{url});return ver
 },async close(){
  try{await send('Browser.close',{},null)}catch{}
  await Promise.race([end,pause(1200)]);if(child.exitCode===null)child.kill()
 },async eval(expression){
  const r=await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
  if(r.exceptionDetails)throw Error((r.exceptionDetails.exception?.description||'browser script error').split('\n')[0]);
  return r.result.value;
 }};
}

function locate(){
 const candidates=process.platform==='win32'?['PROGRAMFILES','PROGRAMFILES(X86)','LOCALAPPDATA'].flatMap(k=>process.env[k]?
  ['Google/Chrome/Application/chrome.exe','Microsoft/Edge/Application/msedge.exe'].map(rel=>path.join(process.env[k],rel)):[]):
  ['/usr/bin/google-chrome','/usr/bin/chromium','/usr/bin/chromium-browser','/usr/bin/microsoft-edge','/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'];
 return candidates.find(file=>fs.existsSync(file));
}
async function withBrowser(t,options,check,ready){
 const chrome=locate();
 if(!chrome){t.skip('No local Chrome or Edge binary');return}
 const service=await fixture(t,options);
 const temp=fs.realpathSync.native(os.tmpdir());
 const root=fs.mkdtempSync(path.join(temp,'rl-chrome-'));
 const page=channel(chrome,root);
 const wait=async expr=>{
  for(let i=0;i<160;i++){
   try{if(await page.eval(expr))return}catch{}
   await pause(40);
  }
  throw Error('Page did not become ready: '+expr);
 };
 try{
  const version=await page.open(service.service.operatorUrl);
  t.diagnostic(version);
  await wait(ready??"typeof state!=='undefined'&&state?.latest?.at&&!!document.querySelector('#resources .pool')");
  await check({page,service,wait,run:expr=>page.eval(expr)});
 }finally{
  await page.close();
  const actual=fs.realpathSync.native(root);
  assert.equal(path.dirname(actual),temp);
  assert.match(path.basename(actual),/^rl-chrome-[a-zA-Z0-9]{6}$/);
  // Node 24's Windows synchronous walker can reject Chrome-created read-only files.
  await fs.promises.rm(actual,{recursive:true,force:true,maxRetries:12,retryDelay:150});
 }
}
module.exports={withBrowser};
