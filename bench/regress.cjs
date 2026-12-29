'use strict';
// Run each offline entry with its own empty data root. No host credentials.
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {spawnSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const env=require('../probes.cjs').childEnv();
delete env.ROUTELAB_IN_PROBE;
const suites=fs.readdirSync(path.join(root,'test')).filter(f=>/\.(test|e2e)\.cjs$/.test(f)).sort();
const checks=fs.readdirSync(__dirname).filter(f=>/^p[012]-.*\.cjs$/.test(f)).sort();
if(suites.length<6||!checks.length)throw Error('Missing regression suites');
// Bound competing cold browser launches on shared runners. Keep every suite.
const testConcurrency=process.env.GITHUB_ACTIONS==='true'?['--test-concurrency=2']:[];
let failed=0;
console.log('Node',process.version,'version',require('../package.json').version,'tests',suites.length,'p0/p1/p2',checks.length);
for(const args of [['build.cjs','--check'],['bench/check.cjs'],['--test',...testConcurrency,'--test-reporter=spec',...suites.map(f=>'test/'+f)],
 ...checks.map(f=>['bench/'+f]),['bench/replay-compare.cjs'],['bench/measure.cjs']]){
 const home=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-regress-'));
 try{
  console.log('==>',args.join(' '));
  const r=spawnSync(process.execPath,args,{env:{...env,ROUTELAB_HOME:home},cwd:root,stdio:'inherit',windowsHide:true});
  if(r.status!==0){console.error('FAILED',args[0],r.status??r.error?.code);failed++}
 }finally{fs.rmSync(home,{recursive:true,force:true,maxRetries:5})}
}
console.log('Failed suites:',failed);
if(failed)process.exitCode=1;
