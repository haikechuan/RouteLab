'use strict';
// Offline test for examples/l3-orchestrator-example.cjs.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {runDemo}=require('../examples/l3-orchestrator-example.cjs');

async function main(){
 const src=fs.readFileSync(path.join(__dirname,'..','examples','l3-orchestrator-example.cjs'),'utf8');
 assert(!/\bP[1-4]\b|plan_review|awaiting_draft|awaiting_approval/.test(src),
  'L3 example must stay orchestrator-agnostic without hardcoded L2 stage names');

 const out=await runDemo();
 assert.equal(out.scenario1.completed,true);
 assert.equal(out.scenario1.auditEscalatedTo,'high');
 assert(out.scenario1.contextReduction>0.7);
 assert.equal(out.scenario2.decision,'HOLD_AND_ESCALATE');
 assert.equal(out.scenario2.callsSpent,0);
 assert(out.scenario3.widenedCeilingTo>out.scenario3.widenedCeilingFrom);
 assert.equal(out.scenario3.frozen,true);
 assert.equal(out.scenario3.silentRetry,false);
 console.log('P2-L3 · orchestrator-agnostic L3 reference example passed.');
}
main().catch(err=>{console.error(err);process.exitCode=1});
