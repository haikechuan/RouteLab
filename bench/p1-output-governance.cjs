'use strict';
// Task 1.4 regression tests: dual-layer output governance, adapter param capabilities,
// output_truncated vs quality_rejected divergence, incremental context compression, and zero P1-P4 check.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const A=require('../adapters.cjs');
const W=require('../workers.cjs');
const K=require('../routing-kernel.cjs');
const key=()=>randomUUID()+':1:1';

function testExplicitParamsAcrossAllMatrix(){
 const kernel=K.createRoutingKernel();
 const poolList=A.all().filter(a=>a.cli);
 for(const a of poolList){
  for(const role of K.ROLES){
   for(const difficulty of K.DIFFICULTIES){
    const res=kernel.advise(
     {role,difficulty,preferredPool:a.id,runId:'matrix'},
     {mode:'offline_sim',candidates:[{poolId:a.id,adapterId:a.adapterId,budgetGroupId:a.budgetGroupId,model:a.models[0]||(a.id+'-model'),ability:90,specialties:['architecture']}],
      workflowBudget:{calls:10,tokens:500000}}
    );
    const sel=res.selection;
    assert(K.REASONING_EFFORTS.includes(sel.reasoningEffort),`missing effort for ${a.id}/${role}/${difficulty}`);
    assert(Number.isSafeInteger(sel.maxOutputTokens)&&sel.maxOutputTokens>=4096&&sel.maxOutputTokens<=65536);
    assert(sel.maxOutputTokens>=res.budgetBreakdown.currentStepEstimate.outputTokens,
     `ceiling must buffer estimated output for ${a.id}/${role}/${difficulty}`);
    assert(A.PARAM_DELIVERY_MODES.includes(sel.paramDelivery));
    assert(sel.outputContract&&Array.isArray(sel.outputContract.required));
   }
  }
 }
}

function testNativeParamVsPromptGuard(){
 assert.deepEqual(A.paramCapabilitiesOf('codex'),{mode:'native_param',reasoningEffort:'native_param',maxOutputTokens:'prompt_guard'});
 assert.deepEqual(A.paramCapabilitiesOf('agy'),{mode:'native_param',reasoningEffort:'native_param',maxOutputTokens:'prompt_guard'});
 assert.deepEqual(A.paramCapabilitiesOf('dsh'),{mode:'native_param',reasoningEffort:'native_param',maxOutputTokens:'prompt_guard'});
 assert.deepEqual(A.paramCapabilitiesOf('mcode'),{mode:'native_param',reasoningEffort:'native_param',maxOutputTokens:'prompt_guard'});
 assert.deepEqual(A.paramCapabilitiesOf('qoder'),{mode:'prompt_guard',reasoningEffort:'prompt_guard',maxOutputTokens:'prompt_guard'});
 assert.deepEqual(A.paramCapabilitiesOf('opencode'),{mode:'prompt_guard',reasoningEffort:'prompt_guard',maxOutputTokens:'prompt_guard'});
 assert.deepEqual(A.paramCapabilitiesOf('ds'),{mode:'native_param',reasoningEffort:'native_param',maxOutputTokens:'native_param'});

 // dsh supports ['off','low','high'] -> 'medium' maps down cleanly to 'low' without invalid flag.
 const dshGov=W.applyOutputGovernance('dsh',{effort:'medium',maxOutputTokens:16384,outputContract:K.ROLE_OUTPUT_CONTRACTS.review},'base');
 assert.equal(dshGov.nativeEffort,'low');
 assert.equal(dshGov.nativeMaxOutputTokens,null);
 assert.equal(dshGov.effectiveDelivery.reasoningEffort,'native_param');
 assert.equal(dshGov.effectiveDelivery.maxOutputTokens,'prompt_guard');
 assert.match(dshGov.message,/max_output_tokens_budget: 16384/);
 assert.match(dshGov.message,/\[OUTPUT_GOVERNANCE\]/);

 // qoder uses prompt_guard for both parameters.
 const qGov=W.applyOutputGovernance('qoder',{effort:'high',maxOutputTokens:12288},'base');
 assert.equal(qGov.nativeEffort,null);
 assert.equal(qGov.nativeMaxOutputTokens,null);
 assert.match(qGov.message,/reasoning_effort: high/);
 assert.match(qGov.message,/max_output_tokens_budget: 12288/);

 // ds uses native_param for both parameters.
 const dsGov=W.applyOutputGovernance('ds',{effort:'enabled',maxOutputTokens:8192},'base');
 assert.equal(dsGov.nativeEffort,'enabled');
 assert.equal(dsGov.nativeMaxOutputTokens,8192);
 assert.equal(dsGov.message,'base');
}

function testFailureClassificationAndKernelDivergence(){
 assert.equal(W.classifyOutputFailure({finishReason:'length',content:'{"a":1}'}),'output_truncated');
 assert.equal(W.classifyOutputFailure({finishReason:'max_tokens',content:'{"a":1}'}),'output_truncated');
 assert.equal(W.classifyOutputFailure({content:'{"kind":"review","findings":[{"rule":"sec'}),'output_truncated');
 assert.equal(W.classifyOutputFailure({content:'not json',usage:{output:9600},maxOutputTokens:10000,schemaValid:false}),'output_truncated');
 assert.equal(W.classifyOutputFailure({content:'{"wrong":1}',schemaValid:false}),'schema_invalid');
 assert.equal(W.classifyOutputFailure({content:'{"content":"ok"}',schemaValid:true,qualityPassed:false}),'quality_rejected');
 assert.equal(W.classifyOutputFailure({content:'{"content":"ok"}',schemaValid:true,qualityPassed:true}),'none');

 // Kernel response divergence: output_truncated widens ceiling & NEVER escalates reasoningEffort.
 const k1=K.createRoutingKernel();
 const cands=[{poolId:'codex',adapterId:'codex',budgetGroupId:'codex',model:'gpt-sol',ability:96,availableEfforts:['low','medium','high']}];
 const before=k1.advise({role:'review',difficulty:'medium',reasoningEffort:'medium',runId:'div-1'},
  {mode:'offline_sim',candidates:cands,workflowBudget:{calls:6,tokens:300000}});
 const fbTrunc=k1.recordQualityFeedback(key(),{
  passed:false,failureType:'output_truncated',blockerCount:0,
  runId:'div-1',role:'review',reasoningEffort:'medium',maxOutputTokens:before.selection.maxOutputTokens
 });
 assert.equal(fbTrunc.escalate,false);
 assert.equal(fbTrunc.adjustOutputCeiling,true);
 const afterTrunc=k1.advise({role:'review',difficulty:'medium',reasoningEffort:'medium',runId:'div-1'},
  {mode:'offline_sim',candidates:cands,workflowBudget:{calls:6,tokens:300000}});
 assert(afterTrunc.selection.maxOutputTokens>before.selection.maxOutputTokens);
 assert(K.REASONING_EFFORTS.indexOf(afterTrunc.selection.reasoningEffort)<=K.REASONING_EFFORTS.indexOf(before.selection.reasoningEffort));

 // Contrast: quality_rejected escalates and locks reasoningEffort higher.
 const k2=K.createRoutingKernel();
 const fbQual=k2.recordQualityFeedback(key(),{
  passed:false,failureType:'quality_rejected',blockerCount:2,
  runId:'div-2',role:'review',reasoningEffort:'low'
 });
 assert.equal(fbQual.escalate,true);
 const afterQual=k2.advise({role:'review',difficulty:'medium',reasoningEffort:'low',runId:'div-2'},
  {mode:'offline_sim',candidates:cands,workflowBudget:{calls:6,tokens:300000}});
 assert.equal(afterQual.selection.reasoningEffort,'high');
}

function testIncrementalContextCompression(){
 const verboseHistory='PRIOR DRAFT AND CONVERSATION '.repeat(250);
 const defects=[
  {id:'D1',severity:'blocker',status:'open',location:'ledger.cjs:86',summary:'Purify manual_estimate'},
  {id:'D2',severity:'required',status:'open',location:'adapters.cjs:78',summary:'Block __proto__ keys'},
  {id:'D3',severity:'suggestion',status:'open',location:'style.css:1',summary:'Minor wording polish'},
  {id:'D4',severity:'blocker',status:'closed',location:'old.cjs:1',summary:'Already resolved'}
 ];
 const inc=K.assembleIncrementalContext({
  baseRequest:'Fix P0 accounting guards',
  openDefects:defects,
  keyDiff:'+ if (isForbiddenKey(id)) return denied;',
  anchors:['ledger.cjs:86'],
  previousFullHistory:verboseHistory
 });
 assert.equal(inc.packet.openDefects.length,2);
 assert.deepEqual(inc.packet.openDefects.map(d=>d.id),['D1','D2']);
 assert(!inc.text.includes('PRIOR DRAFT'));
 assert(inc.stats.reductionRatio>0.5,`Expected >50% reduction, got ${(inc.stats.reductionRatio*100).toFixed(1)}%`);
 console.log(`P1-1.4 · incremental context reduction: ${(inc.stats.reductionRatio*100).toFixed(1)}% (${inc.stats.baselineTokens} -> ${inc.stats.incrementalTokens} tokens)`);
}

function testNoP1P4InKernel(){
 const src=fs.readFileSync(path.resolve(__dirname,'../routing-kernel.cjs'),'utf8');
 assert.equal(/\bP[1-4]\b/.test(src),false,'routing-kernel.cjs must not contain hardcoded P1-P4');
}

function main(){
 testExplicitParamsAcrossAllMatrix();
 testNativeParamVsPromptGuard();
 testFailureClassificationAndKernelDivergence();
 testIncrementalContextCompression();
 testNoP1P4InKernel();
 console.log('P1-1.4 · dual-layer output governance, param capabilities, failure divergence and incremental context passed.');
}
main();
