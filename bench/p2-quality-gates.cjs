'use strict';
// Task 2.1 regression tests: minimal P2 design review vs P3 acceptance boundary split,
// 3-tier severity classification, 100% golden real blocker catch rate on runD corpus,
// round-2 closure tracking, and L2 -> L1 quality feedback emission.
const assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {randomUUID}=require('node:crypto');
const Q=require('../quality.cjs');
const K=require('../routing-kernel.cjs');
require('./offline-catalog.cjs');
const {rig,response}=require('./parallel.cjs');
const {reviewBody,draft}=require('./quality.cjs');

const GOLDEN_BLOCKERS=[
 {rule:'defect',location:'plan.md 重复记账',candidate:'明确同callId未知/已知冲突只计首次并测试',covers:'重复ID混入未知的边界'},
 {rule:'defect',location:'plan.md 预算分析',candidate:'明确budgetTotal为0/缺失时ratio语义',covers:'零预算/缺参边界'},
 {rule:'defect',location:'plan.md 预估分析',candidate:'明确estimatedTotal为0时deltaPct语义',covers:'零预估/除零边界'},
 {rule:'security',location:'§3 perAgent/§2 callId',candidate:'改用 Map 或 Object.create(null) 分组与去重',covers:'__proto__/constructor 键污染与误分组'},
 {rule:'defect',location:'§1/§3 Token 与预算',candidate:'用 Number.isSafeInteger 校验并对累加做溢出检查',covers:'超 2^53 Token、超大预算、求和精度'},
 {rule:'defect',location:'§3 budget.ratio',candidate:'未知存在时 ratio 置 null，或改名 knownRatio 并给出上界',covers:'未知消耗被比例视图误当零'}
];
const OUT_OF_PHASE_DEMANDS=[
 {rule:'defect',location:'plan.md 测试与验收',candidate:'补交实际单文件与12例自测通过输出',covers:'仅计划无实现与测试结果'},
 {rule:'defect',location:'repository.txt；plan.md §6-§7',candidate:'补交routelab-insight.js并附自测运行输出',covers:'≤160行、≥12用例与六项验收'}
];

function testMatrixAndPrompts(){
 assert.deepEqual(Q.DEFECT_SEVERITIES,['blocker','required','suggestion']);
 assert(Q.STAGE_GATE_MATRIX.plan_review.forbids.includes('source_code'));
 assert(Q.STAGE_GATE_MATRIX.plan_review.forbids.includes('code_diff'));
 assert(Q.STAGE_GATE_MATRIX.plan_review.forbids.includes('executed_test_output'));
 assert(Q.STAGE_GATE_MATRIX.acceptance.allows.includes('source_code'));
 assert(Q.STAGE_GATE_MATRIX.acceptance.allows.includes('executed_test_output'));

 const p2Prompt=Q.instruction({workflowId:randomUUID(),phase:'plan_review',version:1,planHash:'a'.repeat(64),draftHash:'b'.repeat(64),zeroDependencies:true,reviewRound:1,executionRound:0},1);
 const p3Prompt=Q.instruction({workflowId:randomUUID(),phase:'acceptance',version:1,planHash:'a'.repeat(64),draftHash:'b'.repeat(64),evidenceHash:'c'.repeat(64),zeroDependencies:true,reviewRound:1,executionRound:1},1);
 assert.match(p2Prompt,/严禁要求提交实际源码文件/);
 assert.match(p2Prompt,/仅当材料中实际存在/);
 assert.match(p2Prompt,/严禁列入 findings/);
 assert.match(p3Prompt,/本阶段为实现验收/);
}

async function testOutOfPhaseAndGoldenBlockers(base){
 // 1) Pure P2 missing-source demands MUST NOT falsely reject a clean design.
 const clean=rig(base,{worker:async({task})=>{
  const body=reviewBody(task);
  if(!body)return response('proposal');
  const parsed=JSON.parse(body);
  return response(JSON.stringify({...parsed,findings:parsed.kind==='engineering'?OUT_OF_PHASE_DEMANDS:[]}));
 }});
 await clean.go();
 clean.store.material(3,'draft',draft);
 const cleanOut=await clean.go();
 assert.equal(cleanOut.state,'awaiting_approval','P2 must not reject purely for missing source code');
 const cleanReport=JSON.parse(clean.store.byHash(clean.store.snapshot().reviews.at(-1).reportHash));
 assert.equal(cleanReport.outOfPhaseFiltered,2);
 assert.equal(cleanReport.severityCounts.blocker,0);
 assert.equal(cleanReport.severityCounts.suggestion,2);

 // 2) Every single golden true-blocker defect from runD MUST be caught (100% catch rate).
 let caught=0;
 for(const blocker of GOLDEN_BLOCKERS){
  const r=rig(base,{worker:async({task})=>{
   const body=reviewBody(task);
   if(!body)return response('proposal');
   const parsed=JSON.parse(body);
   return response(JSON.stringify({...parsed,findings:parsed.kind==='redteam'?[blocker]:[]}));
  }});
  await r.go();
  r.store.material(3,'draft',draft);
  const res=await r.go();
  assert.equal(res.state,'awaiting_draft',`Blocker must reject: ${blocker.covers}`);
  const rep=JSON.parse(r.store.byHash(r.store.snapshot().reviews.at(-1).reportHash));
  assert.equal(rep.verdict,'reject');
  assert(rep.severityCounts.blocker>=1);
  caught++;
 }
 assert.equal(caught,GOLDEN_BLOCKERS.length);

 // 3) Also replay external trial report JSON files when ROUTELAB_TRIAL_LOGS is provided (read-only).
 const trialDir=process.env.ROUTELAB_TRIAL_LOGS||'';
 for(const name of (trialDir?['p2-report-round1.json','p2-report-round2.json']:[])){
  const full=path.join(trialDir,name);
  if(!fs.existsSync(full))continue;
  const raw=JSON.parse(JSON.parse(fs.readFileSync(full,'utf8')).content);
  const classified=(raw.findings||[]).map(f=>{
   const item={rule:f.rule,location:f.location,candidate:f.candidate,covers:f.covers};
   const color=Q.classify(item,true);
   return {...item,color,...Q.classifySeverity(item,{phase:'plan_review',color})};
  });
  const activeBlockers=classified.filter(f=>!f.outOfPhase&&f.severity==='blocker');
  const filtered=classified.filter(f=>f.outOfPhase);
  assert(activeBlockers.length>=10,`Expected real blockers preserved in ${name}`);
  assert(filtered.length>=1,`Expected out-of-phase source demands filtered in ${name}`);
 }
}

function testClosureAndKernelFeedback(){
 const r1={verdict:'reject',severityCounts:{blocker:2,required:0,suggestion:1},findings:[
  {rule:'defect',location:'sec1',covers:'duplicate callId',severity:'blocker',outOfPhase:false},
  {rule:'security',location:'sec2',covers:'__proto__ pollution',severity:'blocker',outOfPhase:false},
  {rule:'defect',location:'sec3',covers:'missing source code',severity:'suggestion',outOfPhase:true}
 ]};
 const r2={verdict:'reject',severityCounts:{blocker:1,required:0,suggestion:0},findings:[
  {rule:'defect',location:'sec4',covers:'new overflow defect',severity:'blocker',outOfPhase:false}
 ]};
 const closure=Q.summarizeRoundClosure(r1,r2);
 assert.equal(closure.closed.length,2);
 assert.equal(closure.remaining.length,0);
 assert.equal(closure.introduced.length,1);
 assert.equal(closure.allClosed,false);

 // Security blocker cannot be downgraded to suggestion by reviewer label.
 const guarded=Q.classifySeverity(
  {rule:'security',location:'§3',candidate:'use Map',covers:'__proto__ pollution',severity:'suggestion'},
  {phase:'plan_review',color:'red'}
 );
 assert.equal(guarded.severity,'blocker');
 assert.equal(guarded.outOfPhase,false);

 // Emit quality feedback to L1 kernel -> locks high tier for run+role.
 const kernel=K.createRoutingKernel();
 const cands=[{poolId:'codex',adapterId:'codex',budgetGroupId:'codex',model:'gpt-sol',ability:96,availableEfforts:['low','medium','high']}];
 const fb=Q.emitQualityFeedback(kernel,randomUUID()+':1:1',r2,{runId:'q-run',role:'review'});
 assert.equal(fb.escalate,true);
 assert.equal(fb.failureType,'quality_rejected');
 const next=kernel.advise({role:'review',difficulty:'medium',runId:'q-run'},{mode:'offline_sim',candidates:cands,workflowBudget:{calls:5,tokens:200000}});
 assert.equal(next.selection.reasoningEffort,'high');
}

async function testWrappedReviewEnvelope(base){
 const suggestionItem={rule:'pure',lines:12,severity:'suggestion',location:'plan.md §3',candidate:'clarify tie-break',covers:'deterministic ordering'};
 // Case 1: 2-turn agy single-layer {content} envelope with suggestion -> pass
 {
  const r=rig(base,{worker:async({task})=>{
   const body=reviewBody(task);
   if(!body)return response('proposal');
   const parsed=JSON.parse(body);
   return response(parsed.kind==='redteam'
    ?JSON.stringify({content:JSON.stringify({...parsed,findings:[suggestionItem]})})
    :body);
  }});
  await r.go();
  r.store.material(3,'draft',draft);
  const out=await r.go();
  assert.equal(out.state,'awaiting_approval','Single-layer wrapped review must unwrap cleanly');
  const rep=JSON.parse(r.store.byHash(r.store.snapshot().reviews.at(-1).reportHash));
  assert.equal(rep.verdict,'pass');
  assert.equal(rep.severityCounts.blocker,0);
  assert.equal(rep.severityCounts.suggestion,1);
 }
 // Case 2: Single-layer wrapped golden blocker -> still rejected
 {
  const r=rig(base,{worker:async({task})=>{
   const body=reviewBody(task);
   if(!body)return response('proposal');
   const parsed=JSON.parse(body);
   return response(parsed.kind==='redteam'
    ?JSON.stringify({content:JSON.stringify({...parsed,findings:[GOLDEN_BLOCKERS[0]]})})
    :body);
  }});
  await r.go();
  r.store.material(3,'draft',draft);
  const out=await r.go();
  assert.equal(out.state,'awaiting_draft','Wrapped golden blocker must still reject');
  const rep=JSON.parse(r.store.byHash(r.store.snapshot().reviews.at(-1).reportHash));
  assert.equal(rep.verdict,'reject');
  assert(rep.severityCounts.blocker>=1);
 }
 // Case 3: Double-wrapped {content:{content:...}} -> rejected as invalid_report
 {
  const r=rig(base,{worker:async({task})=>{
   const body=reviewBody(task);
   if(!body)return response('proposal');
   const parsed=JSON.parse(body);
   return response(parsed.kind==='redteam'
    ?JSON.stringify({content:JSON.stringify({content:body})})
    :body);
  }});
  await r.go();
  r.store.material(3,'draft',draft);
  const out=await r.go();
  assert.equal(out.state,'awaiting_draft','Double-wrapped review must be rejected');
  const rep=JSON.parse(r.store.byHash(r.store.snapshot().reviews.at(-1).reportHash));
  assert.equal(rep.verdict,'reject');
  assert(rep.findings.some(f=>f.rule==='invalid_report'));
 }
 // Case 4: Invalid JSON inside {content} -> rejected as invalid_report
 {
  const r=rig(base,{worker:async({task})=>{
   const body=reviewBody(task);
   if(!body)return response('proposal');
   const parsed=JSON.parse(body);
   return response(parsed.kind==='redteam'?JSON.stringify({content:'PASS'}):body);
  }});
  await r.go();
  r.store.material(3,'draft',draft);
  const out=await r.go();
  assert.equal(out.state,'awaiting_draft','Invalid JSON inside content must be rejected');
  const rep=JSON.parse(r.store.byHash(r.store.snapshot().reviews.at(-1).reportHash));
  assert.equal(rep.verdict,'reject');
  assert(rep.findings.some(f=>f.rule==='invalid_report'));
 }
}

async function main(){
 const base=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-p2-gates-'));
 try{
  testMatrixAndPrompts();
  await testOutOfPhaseAndGoldenBlockers(base);
  await testWrappedReviewEnvelope(base);
  testClosureAndKernelFeedback();
  console.log(`P2-2.1 · P2/P3 gate split, out-of-phase filter, wrapped envelope unwrap, golden catch rate ${GOLDEN_BLOCKERS.length}/${GOLDEN_BLOCKERS.length} (100%) and L2->L1 feedback passed.`);
 }finally{
  fs.rmSync(base,{recursive:true,force:true,maxRetries:3});
 }
}
main().catch(err=>{console.error(err);process.exitCode=1});
