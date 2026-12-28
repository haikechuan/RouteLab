'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{fixture,task}=require('./support.cjs');
const open={action:'open',request:'整理测试说明'};
async function conflict(h,name,args){
 const r=await h.raw(name,args);assert.equal(r.error.code,-32602);assert.equal(r.error.data.code,'session_mode_conflict');
 assert.match(r.error.data.recoveryHint,/新建/);
}
test('mode survives expiry, dismissal and cancellation, invalid calls never bind',async t=>{
 let now=Date.now();
 const f=await fixture(t,{clock:()=>now});
 assert.equal((await f.ui('state')).hostActivity.lastInitializedAt,null);
 const h=await f.peer(),other=await f.peer(),third=await f.peer();
 assert.equal((await h('status')).session.mode,'unbound');
 assert((await h.raw('plan',{tasks:[]})).result.isError);
 assert.equal((await h('status')).session.mode,'unbound');
 const p=await h('plan',{tasks:[task()]});
 await conflict(h,'workflow',open);
 await f.ui('dismiss',{id:p.planId,nonce:(await f.find(p.planId)).nonce});
 await conflict(h,'workflow',open);
 assert(!(await h('status')).session.allowedTools.includes('routelab_workflow'));
 const w=await other('workflow',open);
 await other('workflow',{action:'cancel',workflowId:w.workflowId,revision:w.revision});
 await conflict(other,'plan',{tasks:[task()]});
 assert.equal((await other('status')).session.mode,'workflow');
 await third('plan',{tasks:[task()]});
 now+=16*60000;
 const state=await f.ui('state');assert.equal(state.list.length,0);assert(!state.session);
 assert.equal(state.hostActivity.activeConnections,3);assert(state.hostActivity.hasReceivedPlan);
 await conflict(third,'workflow',open);
 assert.equal((await (await f.peer())('status')).session.mode,'unbound');
});
test('only pure planning advertises read-only plan tools',async t=>{
 const {session}=require('../mcp.cjs');
 for(const preview of [null,()=>{}]){
  const s=session({live:true,preview});s({id:1,jsonrpc:'2.0',method:'initialize',params:{protocolVersion:'2025-11-25'}});
  const tools=s({id:2,jsonrpc:'2.0',method:'tools/list'}).result.tools;
  assert.equal(tools[0].annotations.readOnlyHint,!preview);
 }
 const f=await fixture(t),h=await f.peer();
 assert.equal((await h.rpc('tools/list')).result.tools[0].annotations.readOnlyHint,false);
});
