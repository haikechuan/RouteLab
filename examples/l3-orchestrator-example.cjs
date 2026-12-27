'use strict';
// Orchestrator-agnostic L3 reference integration for RouteLab's L1 three-hook contract.
// Demonstrates how any external orchestrator drives advise -> reserve/submit/settle -> recordQualityFeedback
// without hardcoding workflow stage names or touching internal L2 modules. Zero external dependencies.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const {openLedger}=require('../ledger.cjs');
const {createRoutingKernel,assembleIncrementalContext}=require('../routing-kernel.cjs');
const {applyOutputGovernance,classifyOutputFailure}=require('../workers.cjs');

async function runExternalPipeline({kernel,tasks,budgetContext,runWorker,runId='ext-run',maxAttemptsPerTask=2}){
 const results=[];
 let stopped=null;
 let callSeq=0;

 for(let idx=0;idx<tasks.length;idx++){
  const task=tasks[idx];
  let attempt=0;
  let completed=false;
  let retryCeiling=null;
  let retryEffort=null;
  let openDefects=[];
  let lastDiff='';
  let previousFullHistory='';
  let lastContextStats=null;

  while(attempt<maxAttemptsPerTask&&!completed){
   attempt++;
   callSeq++;
   const taskProfile={
    role:task.role,
    difficulty:task.difficulty??'medium',
    criticality:task.criticality??'normal',
    dependencyTokens:task.dependencyTokens??0,
    runId,
    ...(retryEffort?{reasoningEffort:retryEffort}:{}),
    ...(task.preferredPool?{preferredPool:task.preferredPool}:{}),
    meta:{taskId:task.id,attempt}
   };
   const stepView=budgetContext.budgetView?.mode==='explicit_stages'
    ?{
     mode:'explicit_stages',
     remainingMandatoryStages:tasks.slice(idx+1).map(next=>({
      role:next.role,
      difficulty:next.difficulty??'medium',
      criticality:next.criticality??'normal',
      count:1
     }))
    }
    :budgetContext.budgetView;

   const plan=kernel.advise(taskProfile,{...budgetContext,budgetView:stepView});
   if(plan.decision==='HOLD_AND_ESCALATE'){
    stopped={taskId:task.id,reason:plan.reason,decision:plan.decision,stopOptions:plan.stopOptions,budgetBreakdown:plan.budgetBreakdown};
    break;
   }

   const effectiveMaxOutput=retryCeiling??plan.selection.maxOutputTokens;
   const callId=`${randomUUID()}:1:${attempt}`;
   const hold=kernel.reserve(callId,plan);
   if(!hold.ok){
    stopped={taskId:task.id,reason:hold.code,decision:'HOLD_AND_ESCALATE',stopOptions:['wait_quota_reset','switch_budget_group','expand_budget']};
    break;
   }

   let promptText=task.prompt??task.id;
   if(attempt>1&&openDefects.length){
    const inc=assembleIncrementalContext({
     baseRequest:promptText,
     openDefects,
     keyDiff:lastDiff,
     anchors:[task.id],
     previousFullHistory
    });
    promptText=inc.text;
    lastContextStats=inc.stats;
   }

   const governed=applyOutputGovernance(
    plan.selection.adapterId,
    {
     effort:plan.selection.reasoningEffort,
     maxOutputTokens:effectiveMaxOutput,
     outputContract:plan.selection.outputContract
    },
    promptText
   );

   const grant=kernel.submit(callId,{task:{id:task.id,prompt:governed.message}});
   const workerRes=await runWorker({
    task,
    attempt,
    plan,
    governed,
    grant,
    callId,
    callSeq
   });

   const settleState=workerRes.usage?'confirmed':'unknown_frozen';
   const settled=kernel.settle(callId,{
    state:settleState,
    exitCode:workerRes.exitCode??0,
    usage:workerRes.usage??null,
    content:workerRes.content??null,
    usageSource:workerRes.usageSource??'official_receipt'
   });

   if(settled.state==='unknown_frozen'){
    stopped={taskId:task.id,reason:'unknown_frozen',budgetGroupId:plan.selection.budgetGroupId,callId,silentRetry:false};
    results.push({taskId:task.id,attempt,callId,decision:plan.decision,selection:plan.selection,settled,contextStats:lastContextStats});
    break;
   }

   const failureType=workerRes.failureType??classifyOutputFailure({
    raw:workerRes.content??'',
    content:workerRes.content??'',
    usage:workerRes.usage,
    maxOutputTokens:effectiveMaxOutput,
    finishReason:workerRes.finishReason??null,
    schemaValid:workerRes.schemaValid!==false,
    qualityPassed:workerRes.passed!==false
   });
   const passed=workerRes.passed!==false&&failureType==='none';
   const feedback=kernel.recordQualityFeedback(callId,{
    passed,
    failureType,
    blockerCount:workerRes.blockerCount??(passed?0:1),
    runId,
    role:task.role,
    reasoningEffort:plan.selection.reasoningEffort,
    maxOutputTokens:effectiveMaxOutput
   });

   results.push({
    taskId:task.id,
    attempt,
    callId,
    decision:plan.decision,
    selection:plan.selection,
    effectiveMaxOutput,
    governedDelivery:governed.effectiveDelivery,
    settled,
    failureType,
    passed,
    feedback,
    contextStats:lastContextStats
   });

   if(passed){
    completed=true;
    break;
   }
   if(failureType==='output_truncated'){
    retryCeiling=feedback.nextMaxOutputTokens??Math.min(65536,Math.ceil(effectiveMaxOutput*1.35));
    retryEffort=feedback.effortCap??plan.selection.reasoningEffort;
   }else{
    openDefects=workerRes.defects??[{id:'d1',severity:'blocker',status:'open',location:task.id,summary:'quality gate rejected'}];
    lastDiff=workerRes.diff??'+ updated logic';
    previousFullHistory=workerRes.fullHistory??('x'.repeat(3000));
   }
  }
  if(stopped)break;
  if(!completed){
   stopped={taskId:task.id,reason:'max_attempts_reached'};
   break;
  }
 }

 return {completed:!stopped,stopped,results};
}

function makeCandidates(groupId='acct-main'){
 return [{
  poolId:'codex',
  adapterId:'codex',
  budgetGroupId:groupId,
  model:'fixture-model',
  ability:92,
  startupTokens:1200,
  availableEfforts:['low','medium','high'],
  paramCapabilities:{reasoningEffort:'native_param',maxOutputTokens:'prompt_guard'}
 }];
}

async function runDemo(){
 const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-l3-example-'));
 try{
  // Scenario 1: explicit_stages + quality_rejected escalation + incremental rework context
  const l1=openLedger({dir:path.join(tmp,'ledger-1'),env:{},poolGroups:{codex:'acct-main'},budgetGroups:{'acct-main':{maxCalls:8,maxTokens:250000}}});
  const k1=createRoutingKernel({ledger:l1});
  const s1=await runExternalPipeline({
   kernel:k1,
   runId:'demo-s1',
   tasks:[
    {id:'design',role:'proposal',difficulty:'low',criticality:'normal',prompt:'outline module contract'},
    {id:'audit',role:'review',difficulty:'medium',criticality:'normal',prompt:'verify boundary checks'},
    {id:'build',role:'implementation',difficulty:'medium',criticality:'blocking',prompt:'emit implementation'}
   ],
   budgetContext:{mode:'offline_sim',candidates:makeCandidates('acct-main'),workflowBudget:{calls:8,tokens:250000},budgetView:{mode:'explicit_stages'}},
   runWorker:async({task,attempt})=>{
    if(task.id==='audit'&&attempt===1){
     return {
      exitCode:0,
      content:'{"status":"rejected"}',
      usage:{input:1500,output:2200,total:3700},
      passed:false,
      failureType:'quality_rejected',
      blockerCount:1,
      defects:[
       {id:'b1',severity:'blocker',status:'open',location:'bounds',summary:'reject non-safe integers'},
       {id:'s1',severity:'suggestion',status:'open',location:'style',summary:'rename local var'}
      ],
      fullHistory:'h'.repeat(4200)
     };
    }
    return {exitCode:0,content:'{"status":"ok"}',usage:{input:1400,output:1800,total:3200},passed:true,failureType:'none'};
   }
  });
  assert.equal(s1.completed,true);
  const auditAttempts=s1.results.filter(r=>r.taskId==='audit');
  assert.equal(auditAttempts.length,2);
  assert.equal(auditAttempts[1].selection.reasoningEffort,'high');
  assert(auditAttempts[1].contextStats&&auditAttempts[1].contextStats.reductionRatio>0.7);
  assert.equal(s1.results.find(r=>r.taskId==='build').selection.reasoningEffort,'high');

  // Scenario 2: envelope_watermark tight budget -> early HOLD_AND_ESCALATE with 0 spend
  const l2=openLedger({dir:path.join(tmp,'ledger-2'),env:{},poolGroups:{codex:'acct-tight'},budgetGroups:{'acct-tight':{maxCalls:1,maxTokens:12000}}});
  const k2=createRoutingKernel({ledger:l2});
  const s2=await runExternalPipeline({
   kernel:k2,
   runId:'demo-s2',
   tasks:[{id:'work-item',role:'review',difficulty:'medium',criticality:'normal',prompt:'check envelope'}],
   budgetContext:{
    mode:'offline_sim',
    candidates:makeCandidates('acct-tight'),
    workflowBudget:{calls:1,tokens:12000},
    budgetView:{mode:'envelope_watermark',envelope:{calls:1,tokens:12000},watermarkRatio:0.30}
   },
   runWorker:async()=>{throw new Error('worker must not run on HOLD_AND_ESCALATE')}
  });
  assert.equal(s2.completed,false);
  assert.equal(s2.stopped.decision,'HOLD_AND_ESCALATE');
  assert.deepEqual(s2.stopped.stopOptions,['wait_quota_reset','switch_budget_group','expand_budget']);
  assert.equal(s2.results.length,0);

  // Scenario 3: output_truncated widens ceiling (no effort escalation) + exitCode 0 missing usage freezes group
  const l3=openLedger({dir:path.join(tmp,'ledger-3'),env:{},poolGroups:{codex:'acct-freeze'},budgetGroups:{'acct-freeze':{maxCalls:6,maxTokens:250000}}});
  const k3=createRoutingKernel({ledger:l3});
  const s3=await runExternalPipeline({
   kernel:k3,
   runId:'demo-s3',
   tasks:[
    {id:'draft',role:'proposal',difficulty:'low',criticality:'normal',prompt:'draft spec'},
    {id:'verify',role:'review',difficulty:'medium',criticality:'normal',prompt:'verify spec'}
   ],
   budgetContext:{mode:'offline_sim',candidates:makeCandidates('acct-freeze'),workflowBudget:{calls:6,tokens:250000}},
   runWorker:async({task,attempt})=>{
    if(task.id==='draft'&&attempt===1){
     return {exitCode:0,content:'{"summary":"cut off',usage:{input:1200,output:3000,total:4200},passed:false,finishReason:'length'};
    }
    if(task.id==='draft'&&attempt===2){
     return {exitCode:0,content:'{"summary":"complete"}',usage:{input:1200,output:2400,total:3600},passed:true,failureType:'none'};
    }
    return {exitCode:0,content:'{"ok":true}',usage:null,passed:true};
   }
  });
  assert.equal(s3.completed,false);
  const draftAttempts=s3.results.filter(r=>r.taskId==='draft');
  assert.equal(draftAttempts.length,2);
  assert(draftAttempts[1].effectiveMaxOutput>draftAttempts[0].effectiveMaxOutput);
  assert.notEqual(draftAttempts[1].feedback.action,'escalate');
  assert.equal(s3.stopped.reason,'unknown_frozen');
  assert.equal(s3.stopped.silentRetry,false);
  assert.equal(l3.view().budgetGroups['acct-freeze'].frozen,true);

  return {
   scenario1:{completed:s1.completed,auditEscalatedTo:auditAttempts[1].selection.reasoningEffort,contextReduction:auditAttempts[1].contextStats.reductionRatio},
   scenario2:{decision:s2.stopped.decision,callsSpent:s2.results.length,stopOptions:s2.stopped.stopOptions},
   scenario3:{widenedCeilingFrom:draftAttempts[0].effectiveMaxOutput,widenedCeilingTo:draftAttempts[1].effectiveMaxOutput,frozen:l3.view().budgetGroups['acct-freeze'].frozen,silentRetry:s3.stopped.silentRetry}
  };
 }finally{
  fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});
 }
}

if(require.main===module){
 runDemo().then(summary=>{
  console.log('L3 example · 3 deterministic scenarios passed.');
  console.log(JSON.stringify(summary,null,2));
 }).catch(err=>{
  console.error(err);
  process.exitCode=1;
 });
}

module.exports={runExternalPipeline,runDemo};
