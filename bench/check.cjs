'use strict';
const {spawnSync}=require('node:child_process');
const path=require('node:path');
const root=path.resolve(__dirname,'..');
const env=require('../probes.cjs').childEnv();
delete env.ROUTELAB_IN_PROBE;
for(const entry of ['build.cjs --check','test.cjs','bench/routing.cjs','bench/execution.cjs','bench/telemetry.cjs','bench/probes.cjs','bench/transport.cjs','bench/control.cjs','bench/contract.cjs','examples/plan.cjs','bench/frontend.cjs','integration.cjs']){
 const r=spawnSync(process.execPath,entry.split(' '),{env,cwd:root,stdio:'inherit',windowsHide:true});
 if(r.status!==0)throw Error('Failed: '+entry);
}
