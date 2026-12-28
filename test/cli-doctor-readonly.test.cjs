'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {EventEmitter}=require('node:events'),{spawnSync}=require('node:child_process');
const {fixture,temp}=require('./support.cjs'),{launcher}=require('../local-server.cjs'),D=require('../doctor.cjs');
const invoke=(home,...args)=>spawnSync(process.execPath,['cli.cjs',...args],{windowsHide:true,encoding:'utf8',
 env:{...require('../probes.cjs').childEnv(),ROUTELAB_HOME:home,DEEPSEEK_API_KEY:'FAKE_SECRET_DO_NOT_PRINT'}});
test('missing and empty home, mutually exclusive arguments, no secrets or writes',t=>{
 const root=temp(t),absent=path.join(root,'absent');
 for(const base of [root,absent]){
  const r=invoke(base,'--doctor','--json','--alma','--registry','model-registry.json');
  assert.equal(r.status,0);assert.doesNotMatch(r.stdout+r.stderr,/FAKE_SECRET_DO_NOT_PRINT/);
  const doc=JSON.parse(r.stdout);
  assert.equal(doc.readOnly,true);assert.equal(doc.checks.find(x=>x.name==='node').path,process.execPath);
  assert.equal(doc.checks.find(x=>x.name==='dataDir').path,base);
 }
 assert.match(invoke(root,'--doctor').stdout,/已确认/);
 for(const args of [['--json'],['--doctor','--demo'],['--doctor','--config'],['--doctor','--execute',root],['--doctor','--export-feedback']])assert.equal(invoke(root,...args).status,1);
 for(const flags of [['--live'],['--gateway'],['--execute',root],['--board','--live']]){
  const result=invoke(root,'--config',...flags);
  assert(JSON.parse(result.stdout).mcpServers.routelab);assert.equal(result.stderr,'');
 }
 assert.equal(invoke(root,'--config','--board','--gateway').status,1);
 assert.deepEqual(fs.readdirSync(root),[]);
});
test('socket inspection never initializes a host session',async t=>{
 const f=await fixture(t);
 const before=(await f.ui('state')).hostActivity;
 assert.equal(await D.probeGateway(f.base),'occupied');
 assert.deepEqual((await f.ui('state')).hostActivity,before);
 assert.equal(f.probes,0);assert.equal(f.calls,0);
 const result=await D.inspect({}, {find:()=>process.execPath,resolve:()=>({file:process.execPath,args:[]}),abi:()=>'native_module_mismatch'});
 assert.equal(result.checks.find(x=>x.name==='codex').status,'异常');
});
test('missing/old Node, busy instance, failed open and retry, Ctrl+C, no raw non-TTY',async()=>{
 const cmd=fs.readFileSync('启动RouteLab.cmd','utf8');
 assert.match(cmd,/where node/);assert.match(cmd,/>=24/);assert.match(cmd,/pause/);assert.doesNotMatch(cmd,/taskkill/i);
 assert.match(fs.readFileSync('local-server.cjs','utf8'),/EADDRINUSE/);
 for(const isTTY of [true,false]){
  const modes=[],logs=[],signals=new EventEmitter(),input=Object.assign(new EventEmitter(),{isTTY,setRawMode:v=>modes.push(v),pause(){},resume(){}});
  let opened=0,closed=0;
  const ui=launcher({operatorUrl:'DO_NOT_PRINT',close:()=>closed++},{autoOpen:true,input,signals,platform:'win32',
   open:(_,done)=>done(++opened===1?Error('DO_NOT_PRINT'):null),log:s=>logs.push(s)});
  input.emit('data','O');input.emit('data',String.fromCharCode(3));
  if(!isTTY)signals.emit('SIGINT');
  await ui.stop();assert.equal(closed,1);assert.equal(opened,isTTY?2:1);
  assert.deepEqual(modes,isTTY?[true,false]:[]);assert(!logs.join('').includes('DO_NOT_PRINT'));
 }
});
