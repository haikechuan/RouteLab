'use strict';
const {spawnSync}=require('node:child_process');
const path=require('node:path'),assert=require('node:assert/strict'),fs=require('node:fs');
const {version}=require('../package.json');
const root=path.resolve(__dirname,'..');
// Stable versions ship their own measured results and engineering notes.
if(!version.includes('-')){
 const data=require('./results.json');
 assert.equal(data.version,version,'Refresh the benchmark with node bench/measure.cjs --write');
 assert(data.results.length>0&&data.results.every(row=>['static','marginal','dag'].every(k=>Number.isFinite(row[k])&&row[k]>0)));
 for(const file of ['验证报告.md','CHANGELOG.md','NEXT.md']){
  const lines=fs.readFileSync(path.join(root,file),'utf8').split(/\r?\n/);
  assert(lines.some(line=>line.startsWith('#')&&line.split(/\s+/).includes('v'+version)),file+' missing v'+version);
 }
}
const env=require('../probes.cjs').childEnv();
delete env.ROUTELAB_IN_PROBE;
// Explicitly scope the synthetic inventory to suites using legacy model names.
const synthetic=new Set(['roles','adapters','fuse','scope','parallel','isolation','quality','workflow-control',
 'execution','control','replay','local','artifacts'].map(name=>'bench/'+name+'.cjs'));
for(const entry of ['build.cjs --check','test.cjs','bench/routing.cjs','bench/roles.cjs','bench/adapters.cjs','bench/fuse.cjs','bench/scope.cjs','bench/windows.cjs','bench/workflow.cjs','bench/workflow-store.cjs','bench/workflow-ledger.cjs','bench/parallel.cjs','bench/isolation.cjs','bench/quality.cjs','bench/workflow-control.cjs','bench/budgets.cjs','bench/workers.cjs','bench/execution.cjs','bench/telemetry.cjs','bench/probes.cjs','bench/transport.cjs','bench/control.cjs','bench/contract.cjs','bench/ledger.cjs','bench/recovery.cjs','bench/replay.cjs','bench/local.cjs','bench/artifacts.cjs','examples/plan.cjs','bench/frontend.cjs','integration.cjs']){
 const tmp=fs.mkdtempSync(path.join(fs.realpathSync(require('node:os').tmpdir()),'rl-check-'));
 try{
  const args=entry.split(' ');
  if(synthetic.has(entry))args.unshift('--require',path.join(__dirname,'offline-catalog.cjs'));
  const r=spawnSync(process.execPath,args,{
   env:{...env,ROUTELAB_HOME:tmp},cwd:root,stdio:'inherit',windowsHide:true});
  if(r.status!==0)throw Error('Failed: '+entry);
 }finally{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3})}
}
