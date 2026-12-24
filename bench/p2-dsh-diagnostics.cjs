'use strict';
// Task 2.2 regression tests: DSH missing-usage diagnostics, timeout/empty-output
// diagnostic bundles with secret redaction, unknown_frozen freeze, and zero main-repo pollution.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const W=require('../workers.cjs');
const {openLedger}=require('../ledger.cjs');
const {createRoutingKernel}=require('../routing-kernel.cjs');
const {writeIsolatedCandidate}=require('../workflow-store.cjs');
const key=()=>randomUUID()+':1:1';

function testMissingUsageDiagnosticAndFreeze(base){
 const raw=[
  JSON.stringify({type:'session',sessionId:'s-dsh'}),
  JSON.stringify({type:'status',phase:'step_end',turn:1,step:1}),
  JSON.stringify({type:'status',phase:'step_end',turn:1,step:2,usage:{inputTokens:10,outputTokens:5,totalTokens:15}}),
  JSON.stringify({type:'final',sessionId:'s-dsh',reason:{kind:'completed'},text:'{"content":"draft"}'})
 ].join('\n');
 const decoded=W.decode('dsh',raw);
 assert.equal(decoded.content,'draft');
 assert.equal(decoded.usage,null);
 assert.equal(decoded.diagnostic.reason,'missing_step_usage');
 assert.equal(decoded.diagnostic.steps,2);
 assert.equal(decoded.diagnostic.missingUsageSteps,1);

 const diag=W.buildFailureDiagnostic({
  runId:'run-diag-1',stepId:'step-missing-usage',adapterId:'dsh',poolId:'dsh',
  exitCode:0,timedOut:false,durationMs:1842,error:'missing_usage',
  stdout:raw,stderr:'',usage:decoded.usage,content:decoded.content,
  decoderDiagnostic:decoded.diagnostic
 });
 assert.equal(diag.ledgerState,'unknown_frozen');
 assert.equal(diag.usagePresent,false);
 assert.equal(diag.outputPresent,true);
 const saved=W.writeDiagnosticBundle({base,runId:'run-diag-1',stepId:'step-missing-usage',diagnostic:diag});
 assert(fs.existsSync(saved.path));
 const parsed=JSON.parse(fs.readFileSync(saved.path,'utf8'));
 assert.equal(parsed.decoderDiagnostic.reason,'missing_step_usage');

 const ledger=openLedger({dir:path.join(base,'ledger-dsh'),env:{},
  poolGroups:{dsh:'acct-dsh'},budgetGroups:{'acct-dsh':{maxCalls:4,maxTokens:100000}}});
 const kernel=createRoutingKernel({ledger});
 const callId=key();
 const plan=kernel.advise({role:'proposal',difficulty:'medium',preferredPool:'dsh'},
  {candidates:[{poolId:'dsh',adapterId:'dsh',budgetGroupId:'acct-dsh',model:'deepseek-flash',ability:87}],
   workflowBudget:{calls:4,tokens:100000}});
 assert.equal(kernel.reserve(callId,plan).ok,true);
 kernel.submit(callId);
 const settled=kernel.settle(callId,{state:'confirmed',exitCode:0,content:decoded.content,usage:decoded.usage});
 assert.equal(settled.state,'unknown_frozen');
 assert.equal(ledger.view().budgetGroups['acct-dsh'].frozen,true);
}

function testTimeoutAndEmptyOutputRedaction(base){
 const timeoutDiag=W.buildFailureDiagnostic({
  runId:'run-diag-2',stepId:'step-timeout',adapterId:'dsh',poolId:'dsh',
  exitCode:null,timedOut:true,durationMs:90052,error:'timeout',
  stdout:'{"type":"session","sessionId":"t1"}\n',stderr:'request timed out'
 });
 assert.equal(timeoutDiag.timedOut,true);
 assert.equal(timeoutDiag.exitCode,null);
 assert.equal(timeoutDiag.durationMs,90052);
 const tSaved=W.writeDiagnosticBundle({base,runId:'run-diag-2',stepId:'step-timeout',diagnostic:timeoutDiag});
 assert(fs.existsSync(tSaved.path));

 const emptyDecoded=W.decode('dsh','   \n');
 assert.equal(emptyDecoded.error,'empty_output');
 assert.equal(emptyDecoded.diagnostic.reason,'empty_stdout');
 const emptyDiag=W.buildFailureDiagnostic({
  runId:'run-diag-2',stepId:'step-empty',adapterId:'dsh',poolId:'dsh',
  exitCode:0,timedOut:false,durationMs:321,error:'empty_output',
  stdout:'   ',stderr:'Authorization: Bearer sk-secret1234567890 api_key=mysecretkey12345',
  usage:null,content:null,decoderDiagnostic:emptyDecoded.diagnostic
 });
 assert.equal(emptyDiag.outputPresent,false);
 assert.equal(emptyDiag.usagePresent,false);
 assert(!emptyDiag.stderrSummary.includes('sk-secret1234567890'));
 assert(!emptyDiag.stderrSummary.includes('mysecretkey12345'));
 assert(emptyDiag.stderrSummary.includes('[REDACTED]'));
 const eSaved=W.writeDiagnosticBundle({base,runId:'run-diag-2',stepId:'step-empty',diagnostic:emptyDiag});
 assert(fs.existsSync(eSaved.path));

 // Reject traversal and forbidden keys.
 assert.throws(()=>W.writeDiagnosticBundle({base,runId:'../evil',stepId:'s1',diagnostic:emptyDiag}));
 assert.throws(()=>W.writeDiagnosticBundle({base,runId:'__proto__',stepId:'s1',diagnostic:emptyDiag}));
}

function testMainWorkspaceZeroPollution(base){
 const fakeRepo=path.join(base,'main-repo');
 const stageBase=path.join(base,'staging');
 fs.mkdirSync(fakeRepo,{recursive:true});
 fs.writeFileSync(path.join(fakeRepo,'index.js'),'module.exports = 1;\n');
 const beforeSnap=fs.readdirSync(fakeRepo).map(f=>f+':'+fs.readFileSync(path.join(fakeRepo,f),'utf8'));

 const cand=writeIsolatedCandidate({
  base:stageBase,runId:'run-iso-1',stepId:'impl-1',filename:'candidate.js',content:'module.exports = 2;\n'
 });
 assert(fs.existsSync(cand.path));
 assert(cand.relativePath.startsWith('candidates/run-iso-1/impl-1/'));

 const afterSnap=fs.readdirSync(fakeRepo).map(f=>f+':'+fs.readFileSync(path.join(fakeRepo,f),'utf8'));
 assert.deepEqual(afterSnap,beforeSnap);
}

function main(){
 const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-p2-diag-'));
 try{
  testMissingUsageDiagnosticAndFreeze(base);
  testTimeoutAndEmptyOutputRedaction(base);
  testMainWorkspaceZeroPollution(base);
  console.log('P2-2.2 · DSH missing-usage diagnostics, timeout/empty redaction, unknown_frozen and workspace isolation passed.');
 }finally{
  fs.rmSync(base,{recursive:true,force:true,maxRetries:3});
 }
}
main();
