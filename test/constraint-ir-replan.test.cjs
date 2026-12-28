'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const R=require('../router.js'),{session}=require('../mcp.cjs'),{inventory,temp,task}=require('./support.cjs');
const {marker}=require('../build.cjs');
function client(preview){
 const rpc=session({live:true,preview,recordPlanStats:false});
 rpc({id:0,jsonrpc:'2.0',method:'initialize',params:{protocolVersion:'2025-11-25'}});
 return (name,args,t=inventory())=>rpc({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'routelab_'+name,arguments:args}},t).result;
}
test('redacted constraints survive replan, new inventory, restart and missing IR',t=>{
 const file=path.join(temp(t),'preview.html'),preview=require('../preview.cjs').create(file);
 const c=client(preview);
 const tasks=[task('截图 WHITE_TEXT',{why:'WHITE_WHY'}),task('数据库迁移'),task('整理数据',{privacy:'local_only'}),task('复核',{after:[3]})];
 const p=c('plan',{tasks,question:'WHITE_QUESTION'}).structuredContent,ref={planId:p.planId};
 assert.equal(p.items[0].final.reasonCode,'missing_vision');assert.equal(p.items[2].final.reasonCode,'requires_local');
 assert.deepEqual(p.items[3].final.blockedBy,[3]);
 assert.deepEqual(c('replan',ref).structuredContent.items,p.items);
 const html=fs.readFileSync(file,'utf8');
 assert.doesNotMatch(html,/WHITE_TEXT|WHITE_WHY|WHITE_QUESTION|"grant":|operatorApprovalToken/);
 const restored=preview.restore().data.parts;
 assert.equal(restored[1].constraintIR.allowCascade,false);assert.equal(restored[0].text,'');
 assert.deepEqual(client(preview)('replan',ref).structuredContent.items,p.items);
 assert.equal(c('replan',ref,inventory(['gpt-6.1-terra'])).structuredContent.items[0].final.assignedModel,'gpt-6.1-terra');
 const raw=html.split(marker)[1].split('</script>')[0],v=JSON.parse(raw);delete v.ROUTELAB_ALMA.constraintsIR;
 fs.writeFileSync(file,html.replace(raw,JSON.stringify(v)));
 const err=client(preview)('replan',ref);assert.equal(err.isError,true);assert.equal(err.structuredContent.code,'stale_plan_missing_constraints');
});
test('internal metadata is classified once, MCP rejects privileged fields',()=>{
 for(const extra of [{requiresAudio:true},{contextTokens:400001},{requiresVideo:true},{requiredSpecialties:['json_strict']}]){
  const raw={role:2,level:'easy',text:'截图与权限',...extra},ir=R.extractTaskConstraintIR(raw);
  assert.deepEqual(R.classifyTaskRisk({text:'',constraintIR:ir}),R.classifyTaskRisk(raw));
  assert(client()('plan',{tasks:[task('样例',extra)]}).isError);
 }
 const c=client(),p=c('plan',{tasks:[task('1+1',{level:'简单'})]}).structuredContent;
 assert.equal(p.items[0].tokens,500);
 assert.deepEqual(c('replan',{planId:p.planId}).structuredContent.items,p.items);
});
