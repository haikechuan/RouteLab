'use strict';
const {executor,manifest}=require('../execution.cjs'),{openLedger,consume}=require('../ledger.cjs');
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {approve}=require('../approve.cjs');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'rl-files-'));
const ledger=openLedger({dir:path.join(dir,'ledger'),limits:{calls:16,tokens:500000,apiCents:0},env:{ROUTELAB_POOL_CALLS:'16'}});
async function run(format,files){
 const parts=[{role:1,text:'files',level:'easy',after:[],format}];
 const id=randomUUID();
 const runner=executor({dir,ledger,limits:{maxCalls:1},scan:async()=>({at:new Date().toISOString(),
  codex:{state:'ok',models:['gpt-sol'],windows:[300,10080].map(minutes=>({minutes,remaining:98,reset:null}))},
  agy:{state:'missing',models:[],windows:[]},ds:{state:'noKey',models:[]}}),
  work:async args=>{
   assert(consume(args.grant,args));
   assert.equal(args.task.files.length,3);
   return {content:JSON.stringify(files),usage:{total:100}};
  }});
 approve(dir,id);runner.begin(id,{parts});await runner.wait();
 const job=runner.status(id),root=path.join(dir,id);
 if(job.state==='completed'){
  assert.deepEqual(job.receipts[0].artifacts.map(a=>a.file),manifest(parts)[0]);
  assert.equal(job.receipts[0].verification.functional,'not_run');
  for(const name of manifest(parts)[0])assert.equal(fs.readFileSync(path.join(root,name),'utf8'),files[path.basename(name)]);
 }else assert.deepEqual(fs.readdirSync(root),[]);
 return job.state;
}
async function main(){
 const web={'index.html':'<main>OK</main>','app.js':'const good=1;','style.css':'body{}'};
 assert.equal(await run('web',web),'completed');
 assert.equal(await run('android',{'MainActivity.kt':'class MainActivity','activity_main.xml':'<View/>','AndroidManifest.xml':'<manifest/>'}),'completed');
 for(const extra of [{'../escape':'bad'},{'app.js':'const = ;'},{'index.html':'invalid'},{'style.css':null},{'app.js':undefined},{'app.js':'x'.repeat(66000)}]){
  assert.equal(await run('web',{...web,...extra}),'invalid_output');
 }
 assert(!fs.existsSync(path.join(dir,'escape')));
 assert.throws(()=>manifest([{format:'../evil'}]));
 console.log('Artifacts · fixed web/Android sets, strict manifest, basic validation, no partial publication on invalid output.');
}
main().finally(()=>fs.rmSync(dir,{recursive:true,force:true}));
