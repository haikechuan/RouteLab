'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto'),{fork}=require('node:child_process'),{once}=require('node:events');
const {openLedger,consume,PERIOD,home}=require('../ledger.cjs');
const id=()=>randomUUID()+':1:1';
const limits={calls:20,tokens:30000,apiCents:10};
if(process.argv[2]==='race'){
 const book=openLedger({dir:process.argv[3],limits});
 process.on('message',()=>{
  const key=id();
  const state=book.reserve({id:key,pool:'ds',tokens:500,apiCents:2});
  if(state==='reserved'){
   book.submit(key,{id:'ds'});
   book.settle(key,'confirmed',72,2);
  }
  process.send(state,()=>process.disconnect());
 });
 process.send('ready');
}else main().catch(err=>{console.error(err);process.exitCode=1});
function checkHome(){
 const prior=process.env.ROUTELAB_HOME,legacy='D:\\App-Data\\RouteLab';
 const standard=path.join(os.homedir(),'.routelab');
 // Simulate an available D: drive without touching the user's real data.
 let journal=false;
 const probe=require('node:test').mock.method(fs,'existsSync',p=>
  p==='D:\\'||(journal&&p===path.join(legacy,'ledger')));
 try{
  delete process.env.ROUTELAB_HOME;
  assert.equal(home(),standard);
  journal=true;
  assert.equal(home(),process.platform==='win32'?legacy:standard);
  const calls=probe.mock.callCount();
  process.env.ROUTELAB_HOME=path.join(os.homedir(),'custom home');
  assert.equal(home(),process.env.ROUTELAB_HOME);
  assert.equal(probe.mock.callCount(),calls);
  process.env.ROUTELAB_HOME='relative';
  assert.throws(()=>home());
 }finally{
  probe.mock.restore();
  if(prior===undefined)delete process.env.ROUTELAB_HOME;
  else process.env.ROUTELAB_HOME=prior;
 }
}
async function main(){
 checkHome();
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'rl-race-'));
 const children=[];
 try{
  const dir=path.join(root,'pool');
  for(let i=0;i<20;i++){
   const child=fork(__filename,['race',dir],{windowsHide:true,env:require('../probes.cjs').childEnv()});
   children.push({child,ready:once(child,'message'),closed:once(child,'exit')});
  }
  let timer;
  const fail=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('race timeout')),28000);timer.unref()});
  const ready=await Promise.race([Promise.all(children.map(c=>c.ready)),fail]);
  assert(ready.every(([v])=>v==='ready'));
  const runs=children.map(({child})=>{const result=once(child,'message');child.send('start');return result});
  const replies=await Promise.race([Promise.all(runs),fail]);
  assert((await Promise.all(children.map(c=>c.closed))).every(([code])=>code===0));
  clearTimeout(timer);
  assert.equal(replies.filter(([r])=>r==='reserved').length,5);
  assert.equal(replies.filter(([r])=>r==='denied').length,15);
  const race=openLedger({dir,limits}).view();
  assert.deepEqual(race.spent,{calls:5,tokens:360,apiCents:10});
  assert.equal(race.revision,15);
  assert.equal(openLedger({dir,limits:{...limits,apiCents:100}}).view().remaining.apiCents,0);
  let now=1780000000000;
  const book=openLedger({dir:path.join(root,'counter'),limits:{...limits,calls:2,tokens:1100},clock:()=>now});
  const k=id(),a={id:k,pool:'codex',tokens:1000};
  assert.equal(book.reserve(a),'reserved');
  assert.equal(book.reserve(a),'duplicate');
  assert.equal(book.reserve({...a,id:id(),revision:0}),'changed');
  assert.equal(book.reserve({...a,id:id(),tokens:101}),'denied');
  const args={id:'codex',model:'test',task:{}},grant=book.submit(k,args);
  assert(consume(grant,args));assert(!consume(grant,args));assert.throws(()=>book.submit(k,args));
  assert(book.settle(k,'confirmed',60));
  for(let i=0;i<100;i++)assert(!book.settle(k,'confirmed',60));
  assert.throws(()=>book.settle(k,'confirmed',61));
  assert.equal(book.view().remaining.tokens,1040);
  assert.equal(book.view().revision,3);
  const x=id();
  assert.equal(book.reserve({...a,id:x}),'reserved');
  assert.equal(book.reserve({...a,id:id(),tokens:10}),'denied');
  book.submit(x,args);book.settle(x,'confirmed',1300);
  assert.deepEqual(book.view().overrun,['tokens']);
  now+=PERIOD;
  assert.equal(book.view().remaining.tokens,1100);
  assert.equal(book.reserve(a),'duplicate');
  assert.equal(book.reserve({...a,id:id()}),'reserved');
  assert.throws(()=>openLedger({dir,limits:{...limits,extra:'x'}}));
  const file=path.join(dir,'000000015.json'),before=fs.readFileSync(file);
  fs.writeFileSync(file,'{}');assert.throws(()=>openLedger({dir}).view());
  fs.writeFileSync(file,before);fs.unlinkSync(file);assert.throws(()=>openLedger({dir}).view());
  console.log('Ledger · 20 competing processes, 5 accepted, 15 denied, 10/10 cents, 100 duplicates ignored; corrupt/truncated journal blocked.');
 }finally{
  for(const {child} of children)if(child.exitCode===null&&!child.killed)child.kill();
  fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
 }
}
