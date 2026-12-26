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
  {mode:'offline_sim',candidates:[{poolId:'dsh',adapterId:'dsh',budgetGroupId:'acct-dsh',model:'deepseek-flash',ability:87}],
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

async function testLiveDiagnosticWiringAnd5DMemory(base){
 // (a) agy.decode structured diagnostics on invalid_result_frame and unexpected_turns_3
 const badFrame=W.decode('agy',JSON.stringify({event:'init'}));
 assert.equal(badFrame.error,'worker_failed');
 assert.equal(badFrame.diagnostic.reason,'invalid_result_frame');
 assert.equal(badFrame.diagnostic.lastEvent,'init');

 const badTurns=W.decode('agy',[
  JSON.stringify({event:'init'}),
  JSON.stringify({event:'result',result:{status:'SUCCESS',num_turns:3,structured_output:{content:'ok'},usage:{input_tokens:5,output_tokens:7,total_tokens:12}}})
 ].join('\n'));
 assert.equal(badTurns.error,'worker_failed');
 assert.equal(badTurns.diagnostic.reason,'unexpected_turns_3');
 assert.equal(badTurns.diagnostic.providerTurns,3);

 // (b) executeBranch + store.saveDiagnostic writes diagnostic bundle and sets rec.diagnosticFile
 require('./offline-catalog.cjs'); // This rig uses legacy, synthetic model names.
 const {rig,response}=require('./parallel.cjs');
 const diagRig=rig(base,{worker:async({task})=>{
  if(task.target.endsWith('.md'))return {...response(null),error:'worker_failed',usage:null,
   diagnostic:W.buildFailureDiagnostic({adapterId:'agy',poolId:'agy',exitCode:0,durationMs:65000,error:'worker_failed',stderr:'synthetic stderr',decoderDiagnostic:badTurns.diagnostic})};
  return response('ok');
 }});
 const failRun=await diagRig.go();
 assert.equal(failRun.state,'reconciliation_required');
 const failedRec=failRun.receipts.find(r=>r.usageStatus==='unknown');
 assert(failedRec,'expected unknown receipt');
 assert(failedRec.diagnosticFile&&failedRec.diagnosticFile.startsWith('diagnostics/'),'expected diagnosticFile relative path');
 const savedDiag=JSON.parse(fs.readFileSync(path.join(base,failedRec.diagnosticFile),'utf8'));
 assert.equal(savedDiag.decoderDiagnostic.reason,'unexpected_turns_3');

 // (c) createWave confirmed run populates ledger.view().memory5d with split ewmaInput/ewmaOutput
 const okBase=path.join(base,'ok-5d');
 fs.mkdirSync(okBase,{recursive:true});
 const okRig=rig(okBase,{worker:async()=>({content:'proposal body',usage:{input:1200,output:3400,cached:0,total:4600,reasoning:null},submitted:true})});
 const okRun=await okRig.go();
 assert.equal(okRun.state,'awaiting_draft');
 const okView=okRig.ledger.view();
 const keys5d=Object.keys(okView.memory5d);
 assert(keys5d.length>0,'expected non-empty memory5d after confirmed wave');
 const firstEntry=okView.memory5d[keys5d[0]];
 assert.equal(firstEntry.ewmaInput,1200);
 assert.equal(firstEntry.ewmaOutput,3400);
}

function testDshCachedUsageAndRetryPatch(){
 const A=require('../adapters.cjs');
 // Warm-cache Anthropic/DeepSeek split where cacheReadTokens > inputTokens
 const warmRaw=[
  JSON.stringify({type:'session',sessionId:'s-warm'}),
  JSON.stringify({type:'status',phase:'step_end',turn:1,step:1,usage:{inputTokens:400,outputTokens:2600,cacheReadTokens:2600,totalTokens:5600}}),
  JSON.stringify({type:'final',sessionId:'s-warm',reason:{kind:'completed'},text:'{"content":"warm ok"}'})
 ].join('\n');
 const warm=W.decode('dsh',warmRaw);
 assert.equal(warm.content,'warm ok');
 assert.deepEqual(warm.usage,{input:3000,output:2600,cached:2600,total:5600,reasoning:null});

 // Synthetic partial-cache split
 const partial=A.dshTokens({inputTokens:2700,outputTokens:22000,cacheReadTokens:300,totalTokens:25000});
 assert.deepEqual(partial,{input:3000,output:22000,cached:300,total:25000,reasoning:null});

 // OpenAI-style compatibility preserved
 const openai=A.dshTokens({inputTokens:120,outputTokens:30,cacheReadTokens:10,totalTokens:150});
 assert.deepEqual(openai,{input:120,output:30,cached:10,total:150,reasoning:null});

 // Forged mismatched split MUST still fail and report invalid_step_usage
 const badRaw=[
  JSON.stringify({type:'status',phase:'step_end',turn:1,step:1,usage:{inputTokens:100,outputTokens:50,cacheReadTokens:120,totalTokens:150}}),
  JSON.stringify({type:'final',sessionId:'s-bad',reason:{kind:'completed'},text:'{"content":"bad"}'})
 ].join('\n');
 const bad=W.decode('dsh',badRaw);
 assert.equal(bad.usage,null);
 assert.equal(bad.diagnostic.reason,'invalid_step_usage');
 assert.equal(bad.diagnostic.invalidUsageSteps,1);
 assert.equal(bad.diagnostic.missingUsageSteps,0);

 // Hidden retry plugin disabled in dshPatch()
 const patch=A.dshPatch({model:'deepseek-flash',effort:'low'});
 assert(patch.includes('- id: llm-retry\n  disabled: true'));
}

function testAgyWarmCacheUsageSplit(){
 const A=require('../adapters.cjs');
 // Synthetic agy 2-turn warm-cache stream where cache_read_tokens > input_tokens
 const warmRaw=[
  JSON.stringify({event:'init',conversation_id:'conv-agy-warm'}),
  JSON.stringify({event:'step_update',step_update:{step_type:'user_input',step_index:0,state:'DONE'}}),
  JSON.stringify({event:'step_update',step_update:{step_type:'user_input',step_index:1,state:'DONE'}}),
  JSON.stringify({event:'finish'}),
  JSON.stringify({event:'result',result:{status:'SUCCESS',num_turns:2,structured_output:{content:'ok'},
   usage:{input_tokens:9000,output_tokens:5000,thinking_tokens:4000,cache_read_tokens:60000,total_tokens:14000}}})
 ].join('\n');
 const decoded=W.decode('agy',warmRaw);
 assert.equal(decoded.error,undefined);
 assert.equal(decoded.content,'ok');
 assert.deepEqual(decoded.usage,{input:69000,output:5000,cached:60000,total:74000,reasoning:4000});
 assert.deepEqual(decoded.stream,{userSteps:2,results:1,providerTurns:2});

 // Cold/inclusive agy usage preserved without double-counting cache
 const cold=A.agyTokens({input_tokens:32000,output_tokens:6000,cache_read_tokens:27000,total_tokens:38000});
 assert.deepEqual(cold,{input:32000,output:6000,cached:27000,total:38000,reasoning:null});

 // Combined-total split (rawTotal === combinedTotal) normalizes cleanly
 const combined=A.agyTokens({input_tokens:9000,output_tokens:5000,cache_read_tokens:60000,total_tokens:74000});
 assert.deepEqual(combined,{input:69000,output:5000,cached:60000,total:74000,reasoning:null});

 // Forged/inconsistent total MUST still fail and report worker_failed with usage: null
 assert.equal(A.agyTokens({input_tokens:9000,output_tokens:5000,cache_read_tokens:60000,total_tokens:9999}),null);
 const badRaw=[
  JSON.stringify({event:'init',conversation_id:'conv-agy-bad'}),
  JSON.stringify({event:'step_update',step_update:{step_type:'user_input',step_index:0,state:'DONE'}}),
  JSON.stringify({event:'step_update',step_update:{step_type:'user_input',step_index:1,state:'DONE'}}),
  JSON.stringify({event:'finish'}),
  JSON.stringify({event:'result',result:{status:'SUCCESS',num_turns:2,structured_output:{content:'bad'},
   usage:{input_tokens:9000,output_tokens:5000,cache_read_tokens:60000,total_tokens:9999}}})
 ].join('\n');
 const bad=W.decode('agy',badRaw);
 assert.equal(bad.error,'worker_failed');
 assert.equal(bad.usage,null);
}

async function main(){
 const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-p2-diag-'));
 try{
  testMissingUsageDiagnosticAndFreeze(base);
  testTimeoutAndEmptyOutputRedaction(base);
  testMainWorkspaceZeroPollution(base);
  await testLiveDiagnosticWiringAnd5DMemory(base);
  testDshCachedUsageAndRetryPatch();
  testAgyWarmCacheUsageSplit();
  console.log('P2-2.2 · DSH/AGY diagnostics wiring, warm-cache usage split, llm-retry guard, 5D memory and workspace isolation passed.');
 }finally{
  fs.rmSync(base,{recursive:true,force:true,maxRetries:3});
 }
}
main().catch(err=>{console.error(err);process.exitCode=1});
