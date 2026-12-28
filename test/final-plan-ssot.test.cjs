'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {inventory,fixture,task,temp}=require('./support.cjs'),R=require('../router.js');
const {session}=require('../mcp.cjs'),{marker}=require('../build.cjs');
const tasks=[task('按截图调整页面'),task('整理数据'),task('汇总结果',{after:[1]})];
const project=p=>({summary:p.summary,finals:p.items.map(x=>x.final)});
test('live and execute board mirror the answer, gateway mirrors operator queue',async t=>{
 const dir=temp(t),file=path.join(dir,'board.html'),preview=require('../preview.cjs').create(file);
 const f=await fixture(t),h=await f.peer(),p=await h('plan',{tasks});
 assert.deepEqual(project((await f.find(p.planId)).preview),project(p));
 assert.equal(p.items[0].final.reasonCode,'missing_vision');
 assert.deepEqual(p.items[2].final.blockedBy,[1]);
 assert.deepEqual(p.summary,{total:3,runnableThisRound:1,pausedHard:1,waitingDependency:1});
 for(const controlled of [false,true]){
  const runner=controlled?require('../execution.cjs').executor({dir,ledger:require('../ledger.cjs').openLedger({dir:path.join(dir,'ledger')})}):null;
  const rpc=session({live:true,strict:true,runner,preview,recordPlanStats:false});
  rpc({id:0,jsonrpc:'2.0',method:'initialize',params:{protocolVersion:'2025-11-25'}});
  const answer=rpc({id:1,jsonrpc:'2.0',method:'tools/call',params:{name:'routelab_plan',arguments:{tasks}}},inventory()).result.structuredContent;
  const html=fs.readFileSync(file,'utf8'),data=html.split(marker)[1].split('</script>')[0];
  const snap=JSON.parse(data).ROUTELAB_ALMA;
  assert.equal(snap.planId,answer.planId);
  assert.deepEqual(project(answer),project(p));assert.deepEqual(project(snap.finalPlan),project(p));
  assert.deepEqual(fs.readdirSync(dir),['board.html']);
  const cache=new Map();
  function node(id){
   if(!cache.has(id))cache.set(id,{style:{},addEventListener(){},textContent:id==='routelab-state'?data:''});
   return cache.get(id);
  }
  const deny=()=>assert.fail('read-only board must not re-solve');
  const context={Router:{...R,plan:deny,recommend:deny},RouteLabReasonCatalog:require('../reason-catalog.js'),document:{getElementById:node,querySelector:node,addEventListener(){}}};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../app.js'),'utf8'),context);
  assert.match(node('board-original').innerHTML,/视觉/);assert.match(node('board-original').innerHTML,/1\/3/);
  assert.equal(node('simulator').hidden,true);
 }
 assert.equal(f.calls,0);
});
