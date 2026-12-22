'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {rig,response,frame}=require('./parallel.cjs');
const {criteria,validatePacket,classify}=require('../quality.cjs');
const {hash}=require('../workflow-store.cjs');
const draft={plan:'Add the widget',repository:'Existing data and layout layers',packages:[]};
const finding={rule:'unsafe_write',location:'section 2',candidate:'existing helper',covers:'partial writes'};
const pkg={id:'example@1.0.0',checks:Object.fromEntries(criteria.map(key=>
 [key,{status:'supported',source:'https://example.invalid/'+key,evidence:'synthetic '+key}]))};
function reviewBody(task,overrides={}){
 const match=task.request.match(/结构为 (\{.*?\})。/);
 if(!match)return null;
 const spec=JSON.parse(match[1]);
 for(const key in spec.checks)spec.checks[key]='verified fixture for '+key;
 return JSON.stringify({...spec,...overrides});
}
function submitEvidence(r,job,status='passed'){
 const packet={candidateHash:job.artifacts[0].sha256,diff:'+const widget = 1;',dependencies:'No changes',
  tests:{status,summary:'synthetic tests'},packages:[]};
 return r.store.material(r.store.snapshot().revision,'evidence',packet);
}
async function test(base){
 for(const rule of ['security','auth','crypto','sql_concat','complex_parser','timezone','float_money',
  'retry_without_backoff','unsafe_write','irreversible_migration','ignored_reuse','defect'])
  assert.equal(classify({...finding,rule},true),'red');
 for(const [rule,lines,expected] of [['pure',25,'green'],['pure',26,'ordinary'],['general',50,'ordinary'],
  ['core',120,'green'],['general',51,'yellow_open']])assert.equal(classify({...finding,rule,lines},false),expected);
 const yellow={...finding,rule:'general',lines:51};
 assert.equal(classify(yellow,true),'green');
 assert.equal(classify({...yellow,tradeoff:{alternative:'lib',maintenance:'owned',reason:'strict limits'}},false),'yellow');
 assert.throws(()=>validatePacket('draft',{...draft,packages:[{id:'fake@latest',checks:{}}]}));
 assert.throws(()=>validatePacket('sources',{packages:[{id:pkg.id,checks:{existence:{status:'supported',source:'file:///secret'}}}]}));
 async function design({packages=[],overrides={},invalid=false,zeroDependencies=false}={}){
  const r=rig(base,{zeroDependencies,worker:async({task})=>response(invalid?'PASS':reviewBody(task,overrides)??'proposal')});
  await r.go();
  r.store.material(3,'draft',{...draft,packages});
  const status=await r.go();
  return {...r,status};
 }
 for(const key of criteria){
  const incomplete=structuredClone(pkg);
  delete incomplete.checks[key];
  const r=await design({packages:[incomplete]});
  assert.equal(r.status.state,'awaiting_sources');
  await assert.rejects(r.preview());
  const rev=r.store.snapshot().revision;
  assert.throws(()=>r.store.material(rev,'sources',{packages:[]}));
  const supplied=r.store.material(rev,'sources',{packages:[{id:pkg.id,checks:{[key]:pkg.checks[key]}}]});
  assert.equal(supplied.state,'awaiting_verification');
  assert.throws(()=>r.store.append(supplied.revision,{type:'attest',reportHash:hash('old')}));
  const approved=r.store.append(supplied.revision,{type:'attest',reportHash:supplied.reviews.at(-1).reportHash});
  assert.equal(approved.state,'awaiting_approval');
 }
 const failed=structuredClone(pkg);
 failed.checks.license.status='failed';
 for(const args of [{invalid:true},{packages:[failed]},{packages:[pkg],zeroDependencies:true},
   {overrides:{subject:hash('wrong')}},{overrides:{findings:[yellow]}},{overrides:{verdict:'pass'}}]){
  const r=await design(args);
  assert.equal(r.status.state,'awaiting_draft');
 }
 const r=await design({overrides:{findings:[finding]}});
 assert.equal(r.status.state,'awaiting_draft');
 const card=JSON.parse(r.store.byHash(r.store.snapshot().reviews.at(-1).reportHash)).cards[0];
 assert.deepEqual(Object.keys(card),['location','candidate','inspection','covers','verification']);
 assert.equal(card.verification,'failed');
 const revised=r.store.material(r.store.snapshot().revision,'draft',{...draft,plan:'Revised'});
 assert.equal(revised.reviewRound,2);
 assert.equal((await r.go()).state,'round_limit');
 await assert.rejects(r.preview());
 const c=rig(base,{env:{ROUTELAB_POOL_CALLS:'12'},worker:async({task})=>
  response(reviewBody(task)??(task.target.endsWith('.js')?'const widget = 1;':'proposal'))});
 await c.go();
 c.store.material(3,'draft',draft);
 await c.go();
 const state=c.store.snapshot();
 c.store.append(state.revision,{type:'approve',version:1,planHash:state.planHash});
 for(let round=1;round<=2;round++){
  const code=await c.go();
  assert.equal(code.state,'awaiting_evidence');
  await assert.rejects(c.preview());
  assert.throws(()=>submitEvidence(c,{artifacts:[{sha256:hash('incorrect')}]}));
  submitEvidence(c,code,'failed');
  const result=await c.go();
  assert.equal(result.state,round===1?'ready':'round_limit');
  const audit=c.seen.at(-1).task.dependencies;
  assert(audit.some(x=>x.file==='changes.diff'));
  assert(!audit.some(x=>x.file==='corrections.json'));
  if(round===2)assert(c.seen.at(-2).task.dependencies.some(x=>x.file==='corrections.json'&&x.content.includes('failed_tests')));
 }
 console.log('Quality · independent reports, red/yellow/green, five sources, missing evidence, bound diffs and two-round feedback passed.');
}
if(require.main===module){
 const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'rl-quality-'));
 test(dir).catch(e=>{console.error(e);process.exitCode=1}).finally(()=>fs.rmSync(dir,{recursive:true,force:true,maxRetries:3}));
}
module.exports={reviewBody,submitEvidence,draft,pkg};
