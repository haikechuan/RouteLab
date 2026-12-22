'use strict';
const assert=require('node:assert/strict'),{randomUUID}=require('node:crypto');
const {transition,roundOf}=require('../workflow.cjs');
const {hash}=require('../workflow-store.cjs');
const {previewWorkflow}=require('../bridge.cjs');
const {openLedger}=require('../ledger.cjs');
const path=require('node:path'),os=require('node:os'),fs=require('node:fs');
const scope={workflowId:randomUUID(),workflowLimits:{calls:7,tokens:250000}};
const start={type:'create',...scope,requestHash:hash('request')};
let s;
const send=e=>s=transition(s,e);
const artifact=(pool,i)=>({slot:i+1,pool,sha256:hash(pool),file:hash(pool)+'.txt'});
function wave(...pools){
 const planId=randomUUID();
 send({type:'begin',planId,phase:s.phase,inputHash:hash('material')});
 send({type:'finish',planId,artifacts:pools.map(artifact)});
}
function verdict(v){send({type:'verdict',planId:s.plans.at(-1),verdict:v,reportHash:hash(v)})}
function draft(text){send({type:'draft',sha256:hash(text),planHash:hash(text)})}
function proposals(){
 s=null;send(start);
 assert.throws(()=>send({type:'begin',planId:randomUUID(),phase:'implementation',inputHash:hash('x')}));
 wave('codex','agy');
 assert.throws(()=>wave('codex'));
 draft('first');
 wave('codex','agy');
}
proposals();
verdict('reject');draft('second');wave('agy','codex');verdict('reject');
assert.equal(s.state,'round_limit');
assert.throws(()=>draft('third'));
proposals();
verdict('reject');draft('new');wave('codex','agy');verdict('pass');
assert.throws(()=>send({type:'approve',version:1,planHash:hash('first')}));
assert.throws(()=>wave('codex'));
send({type:'approve',version:2,planHash:hash('new')});
const approved=s;
for(const final of ['pass','reject']){
 s=approved;
 for(let n=1;n<=2;n++){
  wave('codex');assert.equal(s.phase,'acceptance');assert.equal(roundOf(s),n);
  assert.equal(s.state,'awaiting_evidence');
  assert.throws(()=>wave('agy'));
  send({type:'evidence',sha256:hash('report'),candidateHash:hash('codex')});
  wave('agy');verdict(n===1?'reject':final);
 }
 assert.deepEqual(s.authors,['codex']);
 if(final==='pass'){send({type:'handoff',evidenceHash:hash('ci')});assert.equal(s.state,'completed')}
 else assert.equal(s.state,'round_limit');
 assert.throws(()=>wave('codex'));
}
s=approved;
assert.throws(()=>send({type:'begin',planId:s.plans[0],phase:s.phase,inputHash:hash('duplicate')}));
send({type:'cancel'});assert.throws(()=>wave('codex'));
const tmp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-flow-estimate-'));
try{
 const dir=path.join(tmp,'isolated'),book=openLedger({dir,env:{}});
 const nodes=['proposals','proposals','plan_review','plan_review','implementation','acceptance'].map((phase,i)=>
  ({phase,pool:i%2?'agy':'codex',estimate:2000,level:'easy',dependencyTokens:i*90}));
 const v=previewWorkflow(book,scope,nodes);
 assert.equal(v.first.calls,6);assert.equal(v.full.calls,10);
 assert(v.firstFits&&!v.fullFits&&v.full.expected>v.first.expected);
 assert(v.first.low<=v.first.expected&&v.first.expected<=v.first.high);
 assert(!fs.existsSync(dir));
}finally{fs.rmSync(tmp,{recursive:true,force:true})}
console.log('Workflow · version-bound review, two rounds per phase, handoff, cancellation and read-only 6/10 call scenarios passed.');
