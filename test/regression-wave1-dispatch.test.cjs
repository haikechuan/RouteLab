'use strict';
// All scans, worker receipts and mutable registries in this suite are local doubles.
const {test}=require('node:test');
const assert=require('node:assert/strict');
const Q=require('../quality.cjs');

function grade(finding){
 const state={state:'awaiting_verdict',phase:'plan_review',plans:['plan'],draftHash:'draft',
  artifacts:[1,2].map(slot=>({slot,sha256:String(slot),planId:'plan'}))};
 return Q.evaluate(state,key=>{
  if(key==='draft')return JSON.stringify({plan:'write transaction',repository:'fixture',packages:[]});
  const report=Q.reviewSpec(state,Number(key));
  for(const k in report.checks)report.checks[k]='checked fixture '+k;
  if(key==='2')report.findings.push(finding);
  return JSON.stringify(report);
 });
}
test('#03 unsafe_write cannot be downgraded by evidence wording or severity',()=>{
 for(const severity of ['suggestion','required']){
  const report=grade({rule:'unsafe_write',severity,location:'L2',candidate:'rename temp file',covers:'partial write'});
  assert.equal(report.verdict,'reject');
  assert.equal(report.severityCounts.blocker,1);
  assert.equal(report.cards.length,1);
 }
});
test('#03 phase mismatch is separate from actual red cards',()=>{
 const item={rule:'defect',location:'design',candidate:'补交实际单文件',covers:'缺实际源码'};
 const report=grade(item);
 assert.equal(report.verdict,'pass');
 assert.equal(report.outOfPhaseFiltered,1);
 assert.equal(report.cards.length,0);
 assert.equal(grade({...item,rule:'unsafe_write',severity:'suggestion'}).verdict,'reject');
});
